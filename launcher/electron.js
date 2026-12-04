'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { EXE } = require('./versions');

const exec = promisify(execFile);
const PROBE_TIMEOUT = 18000;
const windows = process.env.SystemRoot || 'C:\\Windows';
const system = path.join(windows, 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function launch(slot, mark, trial) {
  const temp = path.join(slot.root, 'temp');
  const home = path.join(slot.root, 'home');
  for (const dir of [temp, home]) fs.mkdirSync(dir, { recursive: true });
  const env = trial ? { SystemRoot: windows, WINDIR: windows, PATH: system } : { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:electron_run_as_node|portable_executable_(?:dir|file|app_filename)|node_options)$/i.test(key)) delete env[key];
  }
  Object.assign(env, { WORKBENCH_DATA_DIR: slot.dataDir, WORKBENCH_CONTROL_DIR: slot.controlDir, USERPROFILE: home, TEMP: temp, TMP: temp });
  if (trial) Object.assign(env, { APPDATA: home, LOCALAPPDATA: home });
  else Object.assign(env, { WORKBENCH_LAUNCHER_ROOT: path.dirname(path.dirname(slot.root)), WORKBENCH_LAUNCHER_SLOT: slot.slot });
  const args = [`--user-data-dir=${slot.userData}`];
  if (trial) args.push('--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0');
  const child = spawn(path.join(slot.appDir, EXE), args, { cwd: slot.appDir, env, windowsHide: true, stdio: 'ignore' });
  const run = { child, ended: false };
  run.done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, signal) => { run.ended = true; resolve({ exitCode, signal }); });
  });
  run.done.catch(() => { run.ended = true; });
  try { if (child.pid) mark(child.pid); }
  catch (err) { child.kill(); throw err; }
  return run;
}

function deadline(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
}

function cdp(url) {
  const ws = new WebSocket(url);
  return deadline(new Promise((resolve, reject) => {
    ws.addEventListener('error', () => reject(new Error('候选界面的本机探测连接失败')), { once: true });
    ws.addEventListener('open', () => resolve(ws), { once: true });
  }), 2000, '候选界面连接超时').catch((err) => { ws.close(); throw err; });
}

function evaluate(ws, expression, id) {
  let receive, closed;
  return deadline(new Promise((resolve, reject) => {
    receive = ({ data }) => {
      let packet;
      try { packet = JSON.parse(data); } catch { return; }
      if (packet.id !== id) return;
      if (packet.error || packet.result?.exceptionDetails) reject(new Error('候选页面执行探测失败'));
      else resolve(packet.result?.result?.value);
    };
    closed = () => reject(new Error('候选界面已关闭'));
    ws.addEventListener('message', receive);
    ws.addEventListener('close', closed, { once: true });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  }), 2200, '候选界面探测超时').finally(() => {
    ws.removeEventListener('message', receive);
    ws.removeEventListener('close', closed);
  });
}

async function target(slot) {
  let address;
  try { address = fs.readFileSync(path.join(slot.userData, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]; }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (!/^\d{1,5}$/.test(address) || Number(address) < 1 || Number(address) > 65535) return null;
  const host = `127.0.0.1:${address}`;
  const response = await fetch(`http://${host}/json/list`, { signal: AbortSignal.timeout(750) });
  const expected = pathToFileURL(path.join(slot.appDir, 'resources', 'app.asar', 'renderer', 'index.html')).href;
  const page = (await response.json()).find((item) => item.type === 'page' && item.url === expected && /^[a-f0-9]{32}$/i.test(item.id));
  return page ? `ws://${host}/devtools/page/${page.id}` : null;
}

async function inspectPage() {
  if (!document.querySelector('#engineeringJobs form') || !document.querySelector('#settingsBtn svg') || !window.workbench) return { ui: false };
  const rpc = async (name, payload) => {
    const envelope = await window.workbench.invoke('rpc', name, payload || {});
    return envelope?.ok && envelope.data?.success ? envelope.data.data : null;
  };
  const registry = await rpc('registry.list');
  const dataDir = await rpc('system.dataDir');
  const tasks = await rpc('engineering.list');
  const rpcReady = registry?.modules?.some((module) => module.metadata?.id === 'agent') && tasks?.supported === true;
  if (!rpcReady) return { ui: true, rpc: false };
  const observed = { ui: true, rpc: true, dataDir: dataDir?.currentDir, locked: dataDir?.locked === true };
  const definitions = await rpc('agent.tools');
  if (!definitions?.tools?.some((tool) => tool.name === 'audit')) return { ...observed, tool: 'missing' };
  const result = await rpc('universe.call', { tool: 'audit', args: { action: 'verify' }, actor: 'agent' });
  const tool = result?.ok === true && result.integrity === 'intact' ? 'audit.verify' : 'failed';
  return { ...observed, tool };
}

async function stop(run) {
  if (run.ended || !run.child.pid) return;
  await exec(path.join(system, 'taskkill.exe'), ['/PID', String(run.child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
    .catch((err) => { if (!run.ended) throw err; });
  await deadline(run.done, 5000, '无法确认候选进程已经退出').catch((err) => { if (!run.ended) throw err; });
}

async function trial(slot, mark) {
  const run = launch(slot, mark, true);
  const end = Date.now() + PROBE_TIMEOUT;
  let ws;
  let sequence = 0;
  let reason = '候选主界面未就绪';
  try {
    while (Date.now() < end) {
      if (run.ended) {
        const result = await run.done;
        throw new Error(`候选在通过健康检查前退出（${result.exitCode ?? result.signal}）`);
      }
      let result;
      try {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          const endpoint = await target(slot);
          if (endpoint) ws = await cdp(endpoint);
        }
        if (ws?.readyState === WebSocket.OPEN) result = await evaluate(ws, `(${inspectPage.toString()})()`, ++sequence);
      } catch { /* Chromium can replace the context during the initial navigation. */ }
      if (result?.ui) {
        if (!result.rpc) reason = '核心 RPC 未通过';
        else {
          if (!result.locked || typeof result.dataDir !== 'string' || path.relative(slot.dataDir, result.dataDir) !== '') {
            throw new Error('候选没有使用指定的数据副本');
          }
          if (result.tool !== 'audit.verify') throw new Error('Agent 审计校验工具 audit.verify 未通过');
          await evaluate(ws, `window.workbench.invoke('window.control', 'close')`, ++sequence).catch(() => {});
          const stopped = await deadline(run.done, 6000, '候选通过检查后未能正常关闭');
          if (stopped.exitCode !== 0) throw new Error(`候选关闭时退出码为 ${stopped.exitCode ?? stopped.signal}`);
          return { ui: true, rpc: true, tool: 'audit.verify', exitCode: 0 };
        }
      }
      await delay(90);
    }
    throw new Error(reason);
  } finally {
    ws?.close();
    await stop(run);
  }
}

async function start(slot, mark) {
  const run = launch(slot, mark, false);
  const result = await run.done;
  if (result.exitCode !== 0) throw new Error(`当前工作台退出异常（${result.exitCode ?? result.signal}）`);
  return { state: 'closed', version: slot.version, exitCode: result.exitCode };
}

async function running(slot, lease) {
  // Resolve a prior lease by its actual executable path, including a launch that
  // was interrupted between starting the process and recording its PID.
  const script = "Get-CimInstance Win32_Process -Filter \"Name='LOCAL BENCH.exe'\" -ErrorAction Stop | ForEach-Object { if ($_.ExecutablePath) { $_.ExecutablePath } elseif ($_.ProcessId -eq " +
    (Number.isSafeInteger(lease.pid) && lease.pid > 0 ? lease.pid : 0) + ") { throw 'The previous app process path is unavailable' } }";
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' + script], { windowsHide: true, timeout: 6500, encoding: 'utf8' });
  const targetExe = path.join(slot.appDir, EXE);
  return stdout.split(/\r?\n/).some((name) => name && path.relative(targetExe, name) === '');
}

module.exports = { trial, start, running };
