'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const LOG_BYTES = 8000;
const LOG_BUDGET = 9000;
const INSTALL_TIMEOUT_MS = 25_000;
const BUILD_TIMEOUT_MS = 35_000;

function stageProject(project) {
  const candidate = process.cwd();
  const { files, script = 'build', installOnly = false } = JSON.parse(fs.readFileSync(path.join(__dirname, 'build-files.json'), 'utf8'));
  if (!Array.isArray(files) || !files.includes('package.json') || !files.includes('package-lock.json') ||
      typeof installOnly !== 'boolean' || (!installOnly &&
      (typeof script !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/.test(script)))) throw new Error('Invalid build manifest');
  for (const name of files) {
    if (typeof name !== 'string' || !name || name.includes(':') || path.isAbsolute(name) ||
        name.split(/[\\/]/).some((part) => !part || part === '..' || part === '.' || /^(?:\.npmrc|node_modules|npm-shrinkwrap\.json)$/i.test(part))) {
      throw new Error('Invalid build file');
    }
    const source = path.join(candidate, name);
    const destination = path.join(project, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }
  if (installOnly) return null;
  const metadata = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
  const scripts = metadata?.scripts;
  if (!scripts || !Object.hasOwn(scripts, script) || typeof scripts[script] !== 'string' || !scripts[script].trim()) {
    throw new Error('Missing build script');
  }
  return script;
}

function copyCache(source, destination) {
  fs.mkdirSync(destination);
  // Native validation allowed only directories and single-link SHA-512 cache content blobs.
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyCache(from, to);
    else fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

function boundedLog(log, stage) {
  const size = fs.fstatSync(log).size;
  const buffer = Buffer.alloc(Math.min(size, LOG_BYTES));
  const read = fs.readSync(log, buffer, 0, buffer.length, size - buffer.length);
  let text = buffer.toString('utf8', 0, read).replaceAll(stage, '<构建目录>')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  if (size > read) text = '[仅保留日志末尾]\n' + text;
  while (Buffer.byteLength(JSON.stringify(text)) > LOG_BUDGET) text = text.slice(Math.ceil(text.length / 4));
  return text;
}

function invoke(phase, args, config, { project, scratch, env }, report, timeout) {
  const npm = path.join(__dirname, 'npm', 'bin', 'npm-cli.js');
  const log = fs.openSync(path.join(scratch, `${phase}.log`), 'wx+');
  try {
    // libuv cannot create its usual child-process pipes inside this AppContainer.
    const result = spawnSync(process.execPath, [npm, ...config, ...args], {
      cwd: project, env, stdio: [0, log, log], windowsHide: true, timeout,
    });
    const text = boundedLog(log, path.dirname(scratch));
    if (text) report.logs.push({ phase, text });
    if (result.error) {
      report.detail = result.error.code === 'ETIMEDOUT' ? `npm ${phase} 执行超时` : `npm ${phase} 执行失败`;
      return null;
    }
    return Number.isInteger(result.status) ? result.status : null;
  } finally { fs.closeSync(log); }
}

function run(report) {
  const scratch = process.env.MY_IP_SANDBOX_SCRATCH;
  const windows = process.env.SystemRoot;
  if (process.platform !== 'win32' || !scratch || !windows) throw new Error('Expected Windows sandbox');
  const system = path.join(windows, 'System32');
  const shell = path.join(system, 'cmd.exe');
  const project = path.join(scratch, 'project');
  const cache = path.join(scratch, 'cache');
  const user = path.join(scratch, 'empty-user.npmrc');
  const global = path.join(scratch, 'empty-global.npmrc');
  fs.mkdirSync(project);
  const script = stageProject(project);
  copyCache(path.join(__dirname, 'cache'), cache);
  fs.writeFileSync(user, '', { flag: 'wx' });
  fs.writeFileSync(global, '', { flag: 'wx' });

  const env = {
    SystemRoot: windows, WINDIR: windows, COMSPEC: shell,
    PATH: [__dirname, system].join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD',
    LOCALAPPDATA: process.env.LOCALAPPDATA, NODE_OPTIONS: process.env.NODE_OPTIONS,
    TEMP: scratch, TMP: scratch, USERPROFILE: scratch,
  };
  const config = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--logs-max=0',
    `--cache=${cache}`, `--userconfig=${user}`, `--globalconfig=${global}`, `--script-shell=${shell}`];
  const directories = { project, scratch, env };
  report.installExitCode = invoke('install', ['ci', '--include=dev', '--bin-links'], config, directories, report, INSTALL_TIMEOUT_MS);
  if (report.installExitCode !== 0 || script === null) return report.installExitCode === 0;
  report.buildExitCode = invoke('build', ['run', script], config, directories, report, BUILD_TIMEOUT_MS);
  return report.buildExitCode === 0;
}

const report = { installExitCode: null, buildExitCode: null, logs: [] };
let passed = false;
try { passed = run(report); }
catch { report.detail = '无法准备或完成隔离 npm 构建'; }
process.stdout.write(JSON.stringify(report));
process.exitCode = passed ? 0 : 1;
