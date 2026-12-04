'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');

const windows = { skip: process.platform !== 'win32', timeout: 90_000 };
const digest = (value) => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'my-ip-project-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const sourceDir = path.join(dir, 'source');
  const runRoot = path.join(dir, 'runs');
  fs.mkdirSync(sourceDir);
  return { sourceDir, runRoot, runner: new LocalCandidateChecks({ root: runRoot }) };
}

function candidate(contents, testFiles) {
  const files = Object.entries(contents).map(([name, text]) => ({ path: name, bytes: Buffer.from(text), sha256: digest(text) }));
  return { revision: 1, candidateId: digest(JSON.stringify(files.map((file) => file.sha256))), files, testFiles, testSetId: digest(testFiles.join('\n')) };
}

const jsTest = `
  const assert = require('node:assert/strict');
  const { test } = require('node:test');
  test('candidate returns two', () => assert.equal(require('./main.cjs'), 2));
`;

test('Windows LPAC tests candidate bytes with pinned CJS and ESM tests', windows, async (t) => {
  const { sourceDir, runRoot, runner } = fixture(t);
  const sourceFile = path.join(sourceDir, 'main.cjs');
  fs.writeFileSync(sourceFile, 'module.exports = 1;');
  fs.writeFileSync(path.join(sourceDir, 'first.test.cjs'), jsTest);
  const files = {
    'main.cjs': 'module.exports = 2;',
    'first.test.cjs': jsTest,
    '测试/second.test.mjs': `
      import assert from 'node:assert/strict';
      import { describe, it } from 'node:test';
      import value from '../main.cjs';
      console.log('ordinary test output '.repeat(8000));
      describe('ESM case', () => it('imports the same candidate', () => assert.equal(value, 2)));
    `,
  };
  const selected = ['first.test.cjs', '测试/second.test.mjs'];
  const report = await runner.runTests(candidate(files, selected), { sourceDir });
  assert.deepEqual([report.backend, report.state, report.checked, report.failed], ['windows-appcontainer', 'passed', 2, 0], report.detail);

  files['main.cjs'] = 'module.exports = 3;';
  const failure = await runner.runTests(candidate(files, selected), { sourceDir });
  assert.deepEqual([failure.state, failure.checked, failure.failed, failure.repairable], ['failed', 2, 2, true], failure.detail);
  assert.deepEqual(failure.issues.map((issue) => issue.path), selected);
  assert.match(failure.issues[0].message, /candidate returns two/);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), 'module.exports = 1;');
  assert.equal(fs.readFileSync(path.join(sourceDir, 'first.test.cjs'), 'utf8'), jsTest);
  assert.deepEqual(fs.readdirSync(runRoot), []);
});

test('Windows LPAC rejects early exit and a selected file with no executed tests', windows, async (t) => {
  const { sourceDir, runner } = fixture(t);
  const name = 'pinned.test.cjs';
  const good = { 'main.cjs': 'module.exports = 2;', 'good.test.cjs': jsTest };
  for (const text of [
    `console.log(JSON.stringify({ checked: 1, failed: 0, issues: [] })); process.exit(0);`,
    `require('node:fs').writeSync(1, '{"checked":1,"failed":0,"issues":[]}'); process.exit(0);`,
    'module.exports = true;',
    `require('node:test').skip('skip-only', () => {});`,
    `require('./missing.cjs');`,
    `require('node:test').test('needs process.chdir', () => process.chdir(process.cwd()));`,
  ]) {
    const report = await runner.runTests(candidate({ ...good, [name]: text }, ['good.test.cjs', name]), { sourceDir });
    assert.equal(report.state, 'failed', text);
    assert.equal(report.repairable, false, text);
    assert.ok(report.detail, text);
  }
});

test('an implementation cannot bypass the pinned test by replacing a built-in assertion', windows, async (t) => {
  const { sourceDir, runner } = fixture(t);
  const pinned = jsTest.replace("test('candidate returns two', () => assert.equal(require('./main.cjs'), 2));",
    "const value = require('./main.cjs'); test('candidate returns two', () => assert.equal(value, 2));");
  const files = { 'main.cjs': "require('node:assert/strict').equal = () => {}; module.exports = 1;", 'pinned.test.cjs': pinned };
  const report = await runner.runTests(candidate(files, ['pinned.test.cjs']), { sourceDir });
  assert.equal(report.state, 'failed');
  assert.equal(report.failed, 1);
});

test('Windows LPAC network denial is a failed check without a repair suggestion', windows, async (t) => {
  const { sourceDir, runner } = fixture(t);
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  await new Promise((resolve, reject) => net.connect({ host: '127.0.0.1', port }, resolve).once('error', reject));
  const report = await runner.runTests(candidate({ 'net.test.cjs': `
    const { test } = require('node:test');
    const net = require('node:net');
    test('reaches a host socket', () => new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: ${port} });
      socket.on('connect', () => { socket.destroy(); resolve(); });
      socket.on('error', reject);
    }));
  ` }, ['net.test.cjs']), { sourceDir });
  assert.equal(report.state, 'failed');
  assert.equal(report.repairable, false);
  assert.match(report.issues[0].message, /EACCES|EPERM|ECONNREFUSED/);
});

test('cancelling an active Windows LPAC test removes its staging directory', windows, async (t) => {
  const { sourceDir, runRoot, runner } = fixture(t);
  const controller = new AbortController();
  const current = runner.runTests(candidate({ 'wait.test.cjs': `
    const { test } = require('node:test');
    const { writeFileSync } = require('node:fs');
    const path = require('node:path');
    test('waits until cancelled', async () => {
      writeFileSync(path.join(process.env.MY_IP_SANDBOX_SCRATCH, 'test-started'), 'started');
      await new Promise(() => setInterval(() => {}, 100));
    });
  ` }, ['wait.test.cjs']), { sourceDir, signal: controller.signal });
  try {
    let started = false;
    for (let attempt = 0; attempt < 160 && !started; attempt++) {
      started = fs.readdirSync(runRoot).some((dir) => fs.existsSync(path.join(runRoot, dir, 'scratch', 'test-started')));
      if (!started) await sleep(50);
    }
    assert.ok(started, 'The selected test never started.');
  } finally {
    controller.abort();
    const report = await current;
    assert.deepEqual([report.state, report.checked, report.repairable], ['cancelled', 0, false]);
    assert.deepEqual(fs.readdirSync(runRoot), []);
  }
});
