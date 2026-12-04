'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { WBCore: W } = require('../core/modules');
const { EngineeringJobs } = require('../core/engineering-jobs');
const { EngineeringWorkspaces } = require('../core/engineering-workspaces');

const scope = { workspaceId: 'default', userId: 'local-user' };
const testSource = "const { test } = require('node:test'); test('sum', () => {});\n";

function fixture(t, runTests) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'my-ip-repair-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = path.join(dir, 'project');
  fs.mkdirSync(path.join(source, 'test'), { recursive: true });
  fs.mkdirSync(path.join(source, 'fixtures'));
  fs.writeFileSync(path.join(source, 'math.js'), 'module.exports = () => 1;\n');
  fs.writeFileSync(path.join(source, 'test', 'math.test.js'), testSource);
  fs.writeFileSync(path.join(source, 'test', 'fixture.json'), '{"expected":2}\n');
  fs.writeFileSync(path.join(source, 'fixtures', 'expected.json'), '{"expected":2}\n');
  const adapter = new W.Storage.MemoryAdapter();
  const workspaces = new EngineeringWorkspaces({ root: path.join(dir, 'snapshots') });
  const localChecks = { runTests };
  const jobs = new EngineeringJobs({ adapter, workspaces, localChecks });
  const task = jobs.create({ folder: source, goal: '修复求和', acceptance: '原有测试通过' }, scope);
  return { source, workspaces, jobs, task, adapter, localChecks };
}

test('test materialization pins baseline tests and fixtures while preserving the candidate identifier', (t) => {
  const { task, workspaces } = fixture(t);
  const file = workspaces.read(task.id, { path: 'test/math.test.js' });
  const outsideFixture = workspaces.read(task.id, { path: 'fixtures/expected.json' });
  const revised = workspaces.patch(task.id, { revision: file.revision, changes: [
    { path: 'test/math.test.js', expectedSha256: file.sha256, text: 'process.exit(0);\n' },
    { path: 'test/added.js', expectedSha256: null, text: 'throw Error("untrusted fixture");' },
    { path: 'fixtures/expected.json', expectedSha256: outsideFixture.sha256, text: '{"expected":1}\n' },
  ] });
  const prepared = workspaces.testCandidate(task.id, revised.revision);
  assert.deepEqual(prepared.testFiles, ['test/math.test.js']);
  assert.equal(prepared.files.find((entry) => entry.path === 'test/math.test.js').bytes.toString(), testSource);
  assert.equal(prepared.files.find((entry) => entry.path === 'test/fixture.json').bytes.toString(), '{"expected":2}\n');
  assert.equal(prepared.files.find((entry) => entry.path === 'fixtures/expected.json').bytes.toString(), '{"expected":2}\n');
  assert.equal(prepared.files.some((entry) => entry.path === 'test/added.js'), false);
  assert.equal(prepared.candidateId, workspaces.candidate(task.id, revised.revision).candidateId);
});

test('repair gets genuine failure evidence, protects the baseline tests and rechecks the new candidate', async (t) => {
  const runs = [];
  const context = fixture(t, async (candidate) => {
    runs.push(candidate);
    assert.equal(candidate.files.find((file) => file.path === 'test/math.test.js').bytes.toString(), testSource);
    const good = candidate.files.find((file) => file.path === 'math.js').bytes.toString().includes('=> 2');
    return { state: good ? 'passed' : 'failed', checked: 1, failed: good ? 0 : 1, repairable: !good,
      issues: good ? [] : [{ path: 'test/math.test.js', message: 'Expected 2 but received 1' }] };
  });
  const { jobs, task, workspaces, adapter, localChecks, source } = context;
  const operations = [
    ['list_files', {}],
    ['apply_patch', { changes: [{ path: 'test/math.test.js', text: 'process.exit(0);' }] }],
    ['read_file', { path: 'math.js' }],
    ['apply_patch', { changes: [{ path: 'math.js', text: 'module.exports = () => 2;\n' }] }],
  ];
  let round = 0;
  const model = { isConfigured: () => true, async chat({ messages }) {
    assert.match(messages[0].content, /Expected 2 but received 1/);
    if (round === 2) assert.match(messages.at(-1).content, /PERMISSION_DENIED/);
    const step = operations[round++];
    return step ? { ok: true, toolCalls: [{ id: String(round), name: step[0], arguments: step[1] }] }
      : { ok: true, text: '已修复', toolCalls: [] };
  } };
  const result = await jobs.testAndRepair(task.id, task.workspace.revision, scope, model);
  assert.equal(result.state, 'passed');
  assert.deepEqual(result.attempts.map((attempt) => [attempt.revision, attempt.state]), [[1, 'failed'], [2, 'passed']]);
  assert.equal(runs[0].testSetId, runs[1].testSetId);
  assert.notEqual(runs[0].candidateId, runs[1].candidateId);
  assert.equal(fs.readFileSync(path.join(source, 'math.js'), 'utf8'), 'module.exports = () => 1;\n');
  const reopened = new EngineeringJobs({ adapter, workspaces, localChecks });
  assert.equal(reopened.checkResult(task.id, scope).state, 'passed');
});

test('concurrent candidate edits stop repair of a stale failure', async (t) => {
  let context;
  context = fixture(t, async () => {
    const { workspaces, task } = context;
    const file = workspaces.read(task.id, { path: 'math.js' });
    workspaces.patch(task.id, { revision: file.revision, changes: [{ path: 'math.js', expectedSha256: file.sha256, text: 'concurrent edit' }] });
    return { state: 'failed', checked: 1, failed: 1, repairable: true, issues: [{ path: 'test/math.test.js', message: 'failure' }] };
  });
  const { jobs, task } = context;
  const report = await jobs.testAndRepair(task.id, task.workspace.revision, scope, { chat() { throw Error('must not repair a different candidate'); } });
  assert.equal(report.state, 'failed');
  assert.equal(report.stale, true);
  assert.match(report.detail, /候选修订已变化/);
});

test('HTTP repair gives the model fresh host verdicts, even when it stops after an unverified patch', async (t) => {
  const { jobs, task, workspaces } = fixture(t);
  const contract = JSON.stringify({ entry: 'math.js', cases: [
    { method: 'GET', path: '/total', expected: { status: 200, body: '2' } },
  ] });
  const runs = [];
  jobs.localChecks.runHttp = async (candidate, definition) => {
    assert.equal(definition.cases[0].expected.body, '2');
    runs.push(candidate.revision);
    const file = candidate.files.find(({ path }) => path === 'math.js');
    const ok = file.bytes.toString().includes('=> 2');
    return { state: ok ? 'passed' : 'failed', checked: 1, failed: ok ? 0 : 1,
      issues: ok ? [] : [{ path: 'math.js', message: 'GET /total still returns the wrong result' }] };
  };
  const call = (name, args) => ({ ok: true, toolCalls: [{ id: String(round), name, arguments: args }] });
  let round = 0;
  const model = { isConfigured: () => true, async chat({ tools, messages }) {
    assert.ok(tools.some(({ name }) => name === 'verify_candidate'));
    switch (++round) {
      case 1: return call('read_file', { path: 'math.js' });
      case 2: return call('apply_patch', { changes: [{ path: 'math.js', text: 'module.exports = () => 3;\n' }] });
      case 3: return { ok: true, toolCalls: [], text: '' };
      case 4:
        assert.match(messages.at(-1).content, /GET \/total still returns/);
        return call('read_file', { path: 'math.js' });
      case 5: return call('apply_patch', { changes: [{ path: 'math.js', text: 'module.exports = () => 2;\n' }] });
      case 6: return call('verify_candidate', {});
      default: assert.fail('passed host verification should finish without another edit');
    }
  } };
  const result = await jobs.webCheck(task.id, task.workspace.revision, scope, 'http', contract, model);
  assert.equal(result.state, 'passed');
  assert.deepEqual(runs, [1, 2, 3]);
  assert.deepEqual(result.attempts.map(attempt => [attempt.revision, attempt.state]), [[1, 'failed'], [2, 'failed'], [3, 'passed']]);
  assert.equal(result.candidateId, workspaces.candidate(task.id, 3).candidateId);
});

test('exhausted output retries retain accepted edits and the last real test result', async (t) => {
  const runs = [];
  const { jobs, task, workspaces } = fixture(t, async (candidate) => {
    runs.push(candidate.revision);
    return { state: 'failed', checked: 1, failed: 1, repairable: true,
      issues: [{ path: 'test/math.test.js', message: 'expected 2' }] };
  });
  const update = (text) => [{ id: 'write', name: 'apply_patch', arguments: { changes: [{ path: 'math.js', text }] } }];
  let calls = 0;
  const model = { isConfigured: () => true, async chat({ maxTokens }) {
    if (++calls === 1) return { ok: true, toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'math.js' } }] };
    if (calls === 2) return { ok: true, toolCalls: update('module.exports = () => 3;\n') };
    return { ok: true, finishReason: 'length', truncated: true, outputTokenLimit: maxTokens || 1024, toolCalls: update('incomplete') };
  } };
  const result = await jobs.testAndRepair(task.id, task.workspace.revision, scope, model);
  assert.deepEqual(runs, [1, 2]);
  assert.equal(calls, 5);
  assert.deepEqual([result.state, result.revision, result.checked, result.failed, result.truncated, result.truncationRetries],
    ['failed', 2, 1, 1, true, 2]);
  assert.equal(workspaces.read(task.id, { path: 'math.js' }).content, 'module.exports = () => 3;\n');
  assert.match(jobs.checkResult(task.id, scope).detail, /截断/);
});
