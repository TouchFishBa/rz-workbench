'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');
const { Workbench } = require('../core');

test('HTTP probes compare status and body in the host without forwarding expectations', () => {
  const { parseWebCheck, httpStartup } = require('../core/engineering-web-checks');
  const definition = parseWebCheck('http', JSON.stringify({
    entry: 'server.cjs',
    cases: [{ method: 'POST', path: '/items?q=1', body: { item: 1 }, expected: { status: 201, body: 'private expectation' } }],
  }));
  const startup = httpStartup(definition);
  assert.deepEqual(startup.cases[0].request, { method: 'POST', path: '/items?q=1', body: { item: 1 } });
  assert.equal(JSON.stringify(startup.cases[0].request).includes('private expectation'), false);
  assert.match(definition.webCheckId, /^[a-f0-9]{64}$/);
  for (const path of ['https://example.invalid', '//example.invalid/path', '/a\r\nHost:x', '/a#fragment', '/a\\b']) {
    assert.throws(() => parseWebCheck('http', JSON.stringify({ entry: 'server.cjs', cases: [{ method: 'GET', path, expected: { status: 200, body: '' } }] })), { code: 'INVALID_PARAMS' });
  }
  assert.throws(() => parseWebCheck('http', JSON.stringify({ entry: 'server.cjs', cases: [
    { method: 'GET', path: '/', expected: { status: 200, body: '\0'.repeat(1000) } },
  ] })), { code: 'INVALID_PARAMS' });
  for (const [method, status] of [['HEAD', 200], ['GET', 204], ['GET', 304]]) {
    assert.throws(() => parseWebCheck('http', JSON.stringify({ entry: 'server.cjs', cases: [
      { method, path: '/', expected: { status, body: 'unexpected' } },
    ] })), { code: 'INVALID_PARAMS' });
  }
});

test('browser expectations stay in the host and observations must match every step', async () => {
  const { parseWebCheck } = require('../core/engineering-web-checks');
  const definition = parseWebCheck('browser', JSON.stringify({
    entry: 'public/index.html',
    steps: [
      { action: 'text', selector: 'h1', expected: 'private title' },
      { action: 'fill', selector: '#input', value: 'new value' },
      { action: 'value', selector: '#input', expected: 'new value' },
    ],
  }));
  let observations = [{ ok: true, value: 'private title' }, { ok: true }, { ok: true, value: 'new value' }];
  const runner = new LocalCandidateChecks({ browserProbe: async (candidate, input) => {
    assert.equal(candidate.revision, 3);
    assert.equal(input.entry, 'public/index.html');
    assert.equal(input.steps[1].value, 'new value');
    assert.equal(JSON.stringify(input).includes('expected'), false);
    assert.equal(JSON.stringify(input).includes('private title'), false);
    return { backend: 'electron-chromium', observations };
  } });
  const candidate = { revision: 3, files: [{ path: 'public/index.html', bytes: Buffer.from('<h1>Example</h1>') }] };
  assert.deepEqual((await runner.runBrowser(candidate, definition)).state, 'passed');
  observations = [{ ok: true, value: 'wrong' }, { ok: false, detail: 'not found' }, { ok: true, value: 'new value' }];
  assert.equal((await runner.runBrowser(candidate, definition)).failed, 2);
  observations = [{ ok: true, value: 'private title' }];
  assert.equal((await runner.runBrowser(candidate, definition)).state, 'failed');
  assert.equal((await new LocalCandidateChecks({}).runBrowser(candidate, definition)).state, 'skipped');
});

const windows = { skip: process.platform !== 'win32', timeout: 45000 };

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'wb-web-probes-'));
  t.after(() => {
    const actual = fs.realpathSync.native(dir);
    assert.equal(path.dirname(actual), parent);
    assert.match(path.basename(actual), /^wb-web-probes-/);
    fs.rmSync(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}

test('the real Windows runner exercises sequential HTTP requests and reclaims timeout', windows, async (t) => {
  const dir = fixture(t);
  const { parseWebCheck } = require('../core/engineering-web-checks');
  const runner = new LocalCandidateChecks({ root: path.join(dir, 'runs') });
  const candidate = (source) => ({ revision: 1, files: [{
    path: 'server.cjs', bytes: Buffer.from(source), sha256: createHash('sha256').update(source).digest('hex'),
  }] });
  const definition = parseWebCheck('http', JSON.stringify({ entry: 'server.cjs', cases: [
    { method: 'POST', path: '/counter', body: { increment: 2 }, expected: { status: 201, body: '2' } },
    { method: 'GET', path: '/counter', expected: { status: 200, body: '2' } },
  ] }));
  const correct = `let count = 0;
    module.exports = async (req, res) => {
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        count += JSON.parse(Buffer.concat(chunks)).increment;
        res.statusCode = 201;
      }
      res.end(String(count));
    };`;
  const passed = await runner.runHttp(candidate(correct), definition);
  assert.deepEqual([passed.backend, passed.state, passed.checked, passed.exitCode], ['windows-appcontainer', 'passed', 2, 0], passed.detail || JSON.stringify(passed.issues));
  const wrong = await runner.runHttp(candidate(correct.replace('count +=', 'count -=')), definition);
  assert.deepEqual([wrong.state, wrong.failed], ['failed', 2], wrong.detail);
  assert.match(wrong.issues[0].message, /POST \/counter.*期望/);
  assert.match(wrong.issues[1].message, /GET \/counter.*期望/);
  const timeout = await runner.runHttp(candidate('module.exports = () => {};'), definition);
  assert.equal(timeout.state, 'failed');
  assert.match(timeout.detail, /超时/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'runs')), []);
});

test('browser results through Workbench are scoped to the task, persisted, and become stale on edits', windows, async (t) => {
  const dir = fixture(t);
  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'index.html'), '<h1>首页</h1>');
  const options = { dataFile: path.join(dir, 'data', 'workbench.json'), controlRoot: path.join(dir, 'control'),
    engineeringRunner: null, browserProbe: async () => ({ backend: 'electron-chromium', observations: [{ ok: true, value: '首页' }] }) };
  const contract = JSON.stringify({ entry: 'index.html', steps: [{ action: 'text', selector: 'h1', expected: '首页' }] });
  let host = new Workbench(options);
  try {
    const task = await host.rpc('engineering.create', { folder: source, goal: '验收页面', acceptance: '确认标题' });
    assert.equal(task.success, true, task.error?.message);
    const { id, workspace } = task.data;
    const request = { id, revision: workspace.revision, contract };
    assert.equal((await host.rpc('engineering.workspace.browser', { ...request, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
    const result = await host.rpc('engineering.workspace.browser', request);
    assert.equal(result.success, true, result.error?.message);
    assert.equal(result.data.state, 'passed');
    const file = (await host.rpc('engineering.workspace.read', { id, path: 'index.html' })).data;
    assert.equal((await host.rpc('engineering.workspace.patch', { id, revision: file.revision, changes: [
      { path: 'index.html', expectedSha256: file.sha256, text: '<h1>新版</h1>' },
    ] })).success, true);
    await host.shutdown();
    host = new Workbench(options);
    const stored = (await host.rpc('engineering.workspace.checkResult', { id })).data;
    assert.equal(stored.webCheckId, result.data.webCheckId);
    assert.equal(stored.webContract, contract);
    assert.equal(stored.stale, true);
    assert.equal(fs.readFileSync(path.join(source, 'index.html'), 'utf8'), '<h1>首页</h1>');
  } finally { await host.shutdown(); }
});
