'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const nativeDir = path.join(__dirname, '..', 'core', 'native');
const ready = '{"type":"ready"}';
const input = (id, method, route, body) => JSON.stringify({ type: 'request', id, request: { method, path: route, body } });
const split = (stdout) => stdout.trimEnd().split(/\r?\n/);

function fixture(t, entry, exportName, source) {
  const root = fs.realpathSync.native(os.tmpdir());
  const stage = fs.mkdtempSync(path.join(root, 'my-ip-http-driver-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(stage)), root);
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const [workDir, runtimeDir, scratchDir] = ['candidate', 'runtime', 'scratch'].map((name) => {
    const dir = path.join(stage, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const driver = path.join(runtimeDir, 'http-js.cjs');
  fs.copyFileSync(path.join(nativeDir, 'http-js.cjs'), driver);
  fs.writeFileSync(path.join(runtimeDir, 'http-files.json'), JSON.stringify({ entry, exportName }));
  const candidate = path.join(workDir, entry);
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  fs.writeFileSync(candidate, source);
  return { workDir, runtimeDir, scratchDir, driver, run(lines) {
    return spawnSync(process.execPath, [driver], { cwd: workDir, input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 10000 });
  } };
}

test('HTTP driver parses real requests and chunked responses and preserves handler state', (t) => {
  const { run } = fixture(t, 'src/处理.cjs', 'route', `
    const assert = require('node:assert/strict');
    const { IncomingMessage, ServerResponse } = require('node:http');
    let calls = 0;
    const name = 'route';
    module.exports = { [name]: async (req, res) => {
      assert.ok(req instanceof IncomingMessage);
      assert.ok(res instanceof ServerResponse);
      assert.equal(req.httpVersion, '1.1');
      console.log('ordinary candidate log');
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      if (body) assert.equal(req.headers['content-type'], 'application/json');
      res.statusCode = 201;
      res.write(req.method + ' ' + req.url + ' ');
      res.end(++calls + ' ' + body);
    } };
  `);
  const result = run([input('one', 'POST', '/something?key=abc%20def', { hello: '测试' }), input('two', 'GET', '/next')]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /ordinary candidate log/);
  assert.deepEqual(split(result.stdout), [ready, ...[
    ['one', 'POST /something?key=abc%20def 1 {"hello":"测试"}'], ['two', 'GET /next 2 '],
  ].map(([id, body]) => JSON.stringify({ type: 'response', id, value: { status: 201, body } }))]);
});

test('HTTP driver rejects oversized and invalid UTF-8 bodies', (t) => {
  const { run } = fixture(t, 'entry.mjs', 'default', `
    export default (req, res) => {
      res.end(req.url === '/big' ? 'x'.repeat(2049) : Buffer.from([0xff]));
    };
  `);
  for (const url of ['/big', '/binary']) {
    const result = run([input('first', 'GET', url)]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout.trim(), ready);
  }
});

test('HTTP driver withholds readiness when the named export is missing', (t) => {
  const { run } = fixture(t, 'entry.mjs', 'handle', 'export const handle = 123;');
  const result = run([input('first', 'GET', '/')]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
});

test('Windows LPAC runs HTTP without opening a network listener', { skip: process.platform !== 'win32', timeout: 35000 }, async (t) => {
  const { workDir, runtimeDir, scratchDir, driver } = fixture(t, 'server.cjs', 'default', `
    module.exports = (req, res) => { res.statusCode = 202; res.end('fixture ' + req.url); };
  `);
  const executable = path.join(runtimeDir, 'node.exe');
  fs.copyFileSync(process.execPath, executable);
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const worker = spawn(powershell, ['-NoProfile', '-NonInteractive', '-File', path.join(nativeDir, 'windows-sandbox.ps1')], { windowsHide: true });
  let stdout = '';
  let stderr = '';
  worker.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  worker.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    const watchdog = setTimeout(() => worker.kill(), 20000);
    worker.once('error', reject);
    worker.once('close', (code) => { clearTimeout(watchdog); resolve(code); });
  });
  worker.stdin.on('error', () => {});
  worker.stdin.end(JSON.stringify({ executable, args: ['--no-addons', '--no-global-search-paths', driver], workDir, runtimeDir, scratchDir,
    timeoutMs: 7000, startupInputs: [input('one', 'GET', '/http')] }));
  assert.equal(await done, 0, stderr);
  const result = JSON.parse(stdout);
  assert.equal(result.startupExchanged, true, result.stderr);
  assert.deepEqual(split(result.stdout), [ready, JSON.stringify({ type: 'response', id: 'one', value: { status: 202, body: 'fixture /http' } })]);
});
