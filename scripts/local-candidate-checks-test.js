'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WBCore: W } = require('../core/modules');
const { EngineeringJobs } = require('../core/engineering-jobs');
const { EngineeringWorkspaces } = require('../core/engineering-workspaces');

const scope = { workspaceId: 'default', userId: 'local-user' };

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'my-ip-local-check-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = path.join(dir, 'project');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'main.js'), 'const value = 1;\n');
  return { dir, source, workspaces: new EngineeringWorkspaces({ root: path.join(dir, 'snapshots') }) };
}

test('candidate export binds bytes and hash to the exact requested revision', (t) => {
  const { workspaces, source } = fixture(t);
  const id = randomUUID();
  const original = workspaces.capture(id, source);
  const file = workspaces.read(id, { path: 'main.js' });
  const changed = workspaces.patch(id, { revision: original.revision, changes: [{ path: 'main.js', expectedSha256: file.sha256, text: 'const value = 2;\n' }] });
  assert.throws(() => workspaces.candidate(id, original.revision), { code: 'CONFLICT' });
  const candidate = workspaces.candidate(id, changed.revision);
  assert.equal(candidate.revision, changed.revision);
  assert.notEqual(candidate.candidateId, original.baselineId);
  assert.equal(candidate.files[0].bytes.toString(), 'const value = 2;\n');
  assert.equal(fs.readFileSync(path.join(source, 'main.js'), 'utf8'), 'const value = 1;\n');
});

test('local check reports persist and cannot certify a newer candidate revision', async (t) => {
  const { workspaces, source } = fixture(t);
  const adapter = new W.Storage.MemoryAdapter();
  let checked;
  const localChecks = {
    async run(candidate) {
      checked = candidate;
      return { backend: 'windows-appcontainer', state: 'passed', checked: 1, issues: [] };
    },
  };
  const jobs = new EngineeringJobs({ adapter, workspaces, localChecks });
  const task = jobs.create({ folder: source, goal: 'local check', acceptance: 'record revision' }, scope);
  const first = await jobs.check(task.id, task.workspace.revision, scope);
  assert.equal(first.candidateId, checked.candidateId);
  assert.equal(first.state, 'passed');
  assert.equal(first.stale, false);
  const file = workspaces.read(task.id, { path: 'main.js' });
  workspaces.patch(task.id, { revision: file.revision, changes: [{ path: 'main.js', expectedSha256: file.sha256, text: 'const value = 3;\n' }] });
  const reopened = new EngineeringJobs({ adapter, workspaces, localChecks });
  assert.equal(reopened.checkResult(task.id, scope).stale, true);
  assert.throws(() => reopened.checkResult(task.id, { ...scope, userId: 'other' }), { code: 'NOT_FOUND' });
});

test('a cancelled local check cannot publish a passing report', async (t) => {
  const { workspaces, source } = fixture(t);
  const localChecks = { run(_candidate, { signal }) {
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ state: 'passed', checked: 1, issues: [] }), { once: true }));
  } };
  const jobs = new EngineeringJobs({ adapter: new W.Storage.MemoryAdapter(), workspaces, localChecks });
  const task = jobs.create({ folder: source, goal: 'local check', acceptance: 'cancel execution' }, scope);
  const result = jobs.check(task.id, task.workspace.revision, scope);
  assert.equal(jobs.checkResult(task.id, scope).state, 'running');
  assert.deepEqual(jobs.cancelCheck(task.id, scope), { requested: true });
  assert.equal((await result).state, 'cancelled');
  assert.equal(jobs.checkResult(task.id, scope).state, 'cancelled');
});

test('syntax diagnostics retain totals within the native byte budget', (t) => {
  const { dir, source } = fixture(t);
  const names = Array.from({ length: 32 }, (_, i) => `case-${i}.js`);
  for (const name of names) fs.writeFileSync(path.join(source, name), `const ${'变量'.repeat(245)} = ;\n`);
  const driver = path.join(dir, 'check-js.cjs');
  fs.copyFileSync(path.join(__dirname, '../core/native/check-js.cjs'), driver);
  fs.writeFileSync(path.join(dir, 'check-files.json'), JSON.stringify(names));
  const result = spawnSync(process.execPath, [driver], { cwd: source, env: { ...process.env, TEMP: dir, TMP: dir }, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.failed, names.length);
  assert.ok(report.issues.length > 0 && report.issues.length < report.failed);
  assert.ok(Buffer.byteLength(result.stdout) < 32768);
});

test('the real Windows runner parses candidate code and reports syntax errors', { skip: process.platform !== 'win32', timeout: 85000 }, async (t) => {
  const { LocalCandidateChecks } = require('../core/local-candidate-checks');
  const { dir, workspaces, source } = fixture(t);
  fs.writeFileSync(path.join(source, 'main.js'), 'throw new Error("candidate code must not execute");\n');
  fs.writeFileSync(path.join(source, 'module.mjs'), 'export const valid = 1;\n');
  const id = randomUUID();
  const baseline = workspaces.capture(id, source);
  const runRoot = path.join(dir, 'host-control'.padEnd(64, 'a'), 'engineering'.padEnd(64, 'b'), 'runs');
  const runner = new LocalCandidateChecks({ root: runRoot });
  const passing = await runner.run(workspaces.candidate(id, baseline.revision), { sourceDir: source });
  assert.deepEqual([passing.backend, passing.state, passing.checked], ['windows-appcontainer', 'passed', 2]);
  const file = workspaces.read(id, { path: 'module.mjs' });
  const broken = workspaces.patch(id, { revision: file.revision, changes: [{ path: 'module.mjs', expectedSha256: file.sha256, text: 'export const invalid = ;\n' }] });
  const failing = await runner.run(workspaces.candidate(id, broken.revision), { sourceDir: source });
  assert.equal(failing.state, 'failed');
  assert.equal(failing.checked, 2);
  assert.equal(failing.issues[0].path, 'module.mjs');
  assert.match(failing.issues[0].message, /SyntaxError/);
  assert.equal(fs.readFileSync(path.join(source, 'module.mjs'), 'utf8'), 'export const valid = 1;\n');
  assert.deepEqual(fs.readdirSync(runRoot), []);
});
