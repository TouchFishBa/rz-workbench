'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Workbench } = require('../core');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');
const { createHash } = require('node:crypto');

const contract = { entry: 'calc.cjs', exportName: 'sum', cases: [
  { args: [2, 3], expected: { value: 5, tags: ['sum'] } },
  { args: [-2, 3], expected: { value: 1, tags: ['sum'] } },
] };
const correct = "exports.sum=(a,b)=>({tags:['sum'],value:a+b});\n";
const wrong = "require('node:assert/strict').deepEqual=()=>{};exports.sum=(a,b)=>({tags:['sum'],value:a-b});\n";
const windows = { skip: process.platform !== 'win32', timeout: 90000 };

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'wb-external-acceptance-'));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'calc.cjs'), correct);
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.shutdown();
    assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const open = () => {
    const host = new Workbench({ dataFile: path.join(root, 'data', 'workbench.json'), controlRoot: path.join(root, 'control'), engineeringRunner: null });
    hosts.push(host);
    return host;
  };
  return { root, source, open };
}

function candidate(source) {
  const bytes = Buffer.from(source);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { revision: 1, candidateId: sha256, files: [{ path: 'calc.cjs', sha256, bytes }] };
}

test('the host independently compares JSON, preserving array order and object values', () => {
  const { parseAcceptance, compareObservations } = require('../core/engineering-acceptance');
  const parsed = parseAcceptance(JSON.stringify(contract));
  assert.match(parsed.acceptanceId, /^[a-f0-9]{64}$/);
  assert.deepEqual(parsed.request, { entry: 'calc.cjs', exportName: 'sum', inputs: [[2, 3], [-2, 3]] });
  assert.equal(JSON.stringify(parsed.request).includes('expected'), false);
  assert.throws(() => parseAcceptance(JSON.stringify({ ...contract, entry: '../calc.cjs' })), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => parseAcceptance(JSON.stringify({ ...contract, cases: [{ args: [1] }] })), { code: 'INVALID_PARAMS' });
  assert.throws(() => parseAcceptance('{"entry":"calc.cjs","exportName":"sum","cases":[{"args":[1e400],"expected":null}]}'), { code: 'INVALID_PARAMS' });
  assert.equal(compareObservations(parsed, [
    { returned: true, value: { tags: ['sum'], value: 5 } },
    { returned: true, value: { tags: ['sum'], value: 1 } },
  ]).state, 'passed');
  assert.equal(compareObservations(parsed, [
    { returned: true, value: { tags: ['sum', 'extra'], value: 5 } },
    { returned: false, reason: 'candidate exited' },
  ]).state, 'failed');
  assert.equal(compareObservations(parsed, []).state, 'skipped');
});

test('Windows compares results outside the candidate and rejects assertion or output spoofing', windows, async (t) => {
  const { root, source } = fixture(t);
  const { parseAcceptance } = require('../core/engineering-acceptance');
  const runner = new LocalCandidateChecks({ root: path.join(root, 'runs') });
  const parsed = parseAcceptance(JSON.stringify(contract));
  const valid = await runner.runAcceptance(candidate(correct), parsed, { sourceDir: source });
  assert.deepEqual([valid.state, valid.checked, valid.failed], ['passed', 2, 0], valid.detail);
  const rejected = await runner.runAcceptance(candidate(wrong), parsed, { sourceDir: source });
  assert.deepEqual([rejected.state, rejected.checked, rejected.failed], ['failed', 2, 2], rejected.detail);
  const forged = await runner.runAcceptance(candidate("require('node:fs').writeSync(1, JSON.stringify({observations:[{returned:true,value:{value:5,tags:['sum']}},{returned:true,value:{value:1,tags:['sum']}}]}));process.exit(0);"), parsed, { sourceDir: source });
  assert.notEqual(forged.state, 'passed');
  const wrongPacket = await runner.runAcceptance(candidate("require('node:fs').writeSync(1, JSON.stringify({observations:[{returned:true,value:{value:0,tags:['sum']}}]}));process.exit(0);"), parsed, { sourceDir: source });
  assert.notEqual(wrongPacket.state, 'passed');
  const independent = await runner.runAcceptance(candidate(`
    let calls = 0;
    exports.sum = (a, b) => ({ value: a + b, tags: ['sum'], calls: ++calls });
  `), parseAcceptance(JSON.stringify({ ...contract, cases: contract.cases.map((item) => ({ ...item, expected: { ...item.expected, calls: 1 } })) })), { sourceDir: source });
  assert.deepEqual([independent.state, independent.checked, independent.exitCodes], ['passed', 2, [0, 0]], independent.detail);
  assert.equal(fs.readFileSync(path.join(source, 'calc.cjs'), 'utf8'), correct);
});

test('normal Workbench RPC persists the acceptance and marks it stale after editing', windows, async (t) => {
  const { source, open } = fixture(t);
  const host = open();
  const created = await host.rpc('engineering.create', { folder: source, goal: '验收计算模块', acceptance: '通过进程外 JSON 验收' });
  assert.equal(created.success, true, created.error?.message);
  const id = created.data.id;
  const payload = { id, revision: created.data.workspace.revision, contract: JSON.stringify(contract) };
  assert.equal((await host.rpc('engineering.workspace.accept', { ...payload, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
  const accepted = await host.rpc('engineering.workspace.accept', payload);
  assert.equal(accepted.success, true, accepted.error?.message);
  assert.equal(accepted.data.state, 'passed', accepted.data.detail);
  const file = (await host.rpc('engineering.workspace.read', { id, path: 'calc.cjs' })).data;
  const modified = await host.rpc('engineering.workspace.patch', { id, revision: file.revision, changes: [{ path: 'calc.cjs', expectedSha256: file.sha256, text: wrong }] });
  assert.equal(modified.success, true, modified.error?.message);
  await host.shutdown();
  const reopened = open();
  const recorded = await reopened.rpc('engineering.workspace.checkResult', { id });
  assert.equal(recorded.data.acceptanceId, accepted.data.acceptanceId);
  assert.equal(recorded.data.acceptanceContract, payload.contract);
  assert.equal(recorded.data.stale, true);
  const rejected = await reopened.rpc('engineering.workspace.accept', { ...payload, revision: modified.data.revision });
  assert.equal(rejected.success, true, rejected.error?.message);
  assert.equal(rejected.data.state, 'failed');
  assert.equal(rejected.data.acceptanceId, accepted.data.acceptanceId);
  assert.notEqual(rejected.data.candidateId, accepted.data.candidateId);
});
