'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const windows = { skip: process.platform !== 'win32', timeout: 45_000 };
const ready = '{"type":"ready"}';
const requestLine = (id, request) => JSON.stringify({ type: 'request', id, request });
const responseLine = (id, value) => JSON.stringify({ type: 'response', id, value });

function fixture(t) {
  const root = fs.realpathSync.native(os.tmpdir());
  const stage = fs.mkdtempSync(path.join(root, 'my-ip-startup-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(stage)), root);
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const [workDir, runtimeDir] = ['candidate', 'runtime'].map((name) => {
    const dir = path.join(stage, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const executable = path.join(runtimeDir, 'node.exe');
  fs.copyFileSync(process.execPath, executable);
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const launcher = path.join(__dirname, '..', 'core', 'native', 'windows-sandbox.ps1');
  return function start(source, startupInputs, timeoutMs = 5000) {
    const scratchDir = fs.mkdtempSync(path.join(stage, 'scratch-'));
    const entry = path.join(workDir, `${path.basename(scratchDir)}.cjs`);
    const cancelFile = path.join(stage, `${path.basename(scratchDir)}.cancel`);
    fs.writeFileSync(entry, source);
    const worker = spawn(powershell, ['-NoProfile', '-NonInteractive', '-File', launcher], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    worker.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    worker.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const result = new Promise((resolve, reject) => {
      const watchdog = setTimeout(() => worker.kill(), timeoutMs + 12000);
      worker.on('error', reject);
      worker.on('close', (code) => {
        clearTimeout(watchdog);
        try {
          assert.equal(code, 0, stderr);
          const result = JSON.parse(stdout);
          assert.equal(result.backend, 'windows-appcontainer');
          resolve(result);
        } catch (error) { reject(error); }
      });
    });
    worker.stdin.on('error', () => {});
    worker.stdin.end(JSON.stringify({ executable, args: ['--no-addons', entry], workDir, runtimeDir, scratchDir, cancelFile, timeoutMs, startupInputs }));
    return { result, scratchDir, cancel: () => fs.writeFileSync(cancelFile, '', { flag: 'wx' }) };
  };
}

test('Windows LPAC waits for exact readiness, sends one request at a time, and closes stdin after the final response', windows, async (t) => {
  const start = fixture(t);
  const { result } = start(`
    const readline = require('node:readline');
    let ready = false;
    let busy = false;
    let count = 0;
    const reader = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    setTimeout(() => {
      ready = true;
      process.stdout.write('{"type":');
      setTimeout(() => process.stdout.write('"ready"}\\r\\n'), 30);
    }, 100);
    reader.on('line', (line) => {
      if (!ready || busy) process.exit(9);
      busy = true;
      const { id, request: value } = JSON.parse(line);
      setTimeout(() => {
        busy = false;
        count++;
        process.stdout.write(JSON.stringify({ type: 'response', id, value }) + '\\n');
      }, 70);
    });
    reader.on('close', () => { if (busy || count !== 2) process.exitCode = 7; });
  `, [requestLine('first', '测试'), requestLine('second', 5)]);
  const report = await result;
  assert.equal(report.exitCode, 0);
  assert.equal(report.timedOut, false);
  assert.equal(report.startupExchanged, true);
  assert.deepEqual(report.stdout.trimEnd().split(/\r?\n/), [ready, responseLine('first', '测试'), responseLine('second', 5)]);
});

test('a malformed first response never unlocks the second request', windows, async (t) => {
  const start = fixture(t);
  const run = start(`
    const fs = require('node:fs');
    const path = require('node:path');
    const reader = require('node:readline').createInterface({ input: process.stdin });
    console.log(${JSON.stringify(ready)});
    let seen = 0;
    reader.on('line', () => {
      if (++seen === 1) console.log('{"type":"response","id":"first","value":01}');
      else fs.writeFileSync(path.join(process.env.MY_IP_SANDBOX_SCRATCH, 'second-input'), 'bad');
    });
  `, [requestLine('first', true), requestLine('second', true)]);
  const report = await run.result;
  assert.equal(report.startupReady, true);
  assert.equal(report.startupExchanged, false);
  assert.equal(report.timedOut, false);
  assert.equal(fs.existsSync(path.join(run.scratchDir, 'second-input')), false);
});

test('Windows LPAC rejects missing, malformed and excessive startup stdout', windows, async (t) => {
  const start = fixture(t);
  const input = [requestLine('first', true)];
  const scenarios = [
    `process.exit(0);`,
    `console.log('{"type": "ready"}'); setInterval(() => {}, 100);`,
    `process.stdout.write('a'.repeat(5000)); setInterval(() => {}, 100);`,
    `console.log(${JSON.stringify(ready)}); process.stdin.once('data', () => { console.log('{"type":"response","id":"first","value":01}'); });`,
    `console.log(${JSON.stringify(ready)}); process.stdin.once('data', () => { console.log(${JSON.stringify(responseLine('first', true))}); console.log('extra'); });`,
    `console.log(${JSON.stringify(ready)}); process.stdin.once('data', () => { console.log(${JSON.stringify(responseLine('first', true))}); process.exitCode = 2; });`,
  ];
  for (const scenario of scenarios) {
    const report = await start(scenario, input).result;
    assert.equal(report.startupExchanged, false, scenario);
    assert.equal(report.timedOut, false, scenario);
  }
});

test('Windows LPAC timeout and cancellation unblock startup pipes', windows, async (t) => {
  const start = fixture(t);
  const source = `
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.env.MY_IP_SANDBOX_SCRATCH, 'started'), 'yes');
    console.log(${JSON.stringify(ready)});
    setInterval(() => {}, 100);
  `;
  const timed = await start(source, [requestLine('first', 'a'.repeat(4000))], 1000).result;
  assert.equal(timed.timedOut, true);
  assert.equal(timed.startupExchanged, false);

  const active = start(source, [requestLine('first', true)], 10000);
  for (let i = 0; i < 150 && !fs.existsSync(path.join(active.scratchDir, 'started')); i++) await sleep(40);
  assert.ok(fs.existsSync(path.join(active.scratchDir, 'started')));
  active.cancel();
  const cancelled = await active.result;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.timedOut, false);
  assert.equal(cancelled.startupExchanged, false);
});
