'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');
const { Workbench } = require('../core');

const contract = { entry: 'service.cjs', cases: [
  { request: { amount: 5 }, expected: { total: 5 } },
  { request: { amount: 2 }, expected: { total: 7 } },
] };
const correct = `
  const readline=require('node:readline');
  const input=readline.createInterface({input:process.stdin, crlfDelay:Infinity});
  let total=0;
  input.on('line', (line)=>{
    const {type,id,request}=JSON.parse(line);
    if(type!=='request' || request.amount==null || Object.keys(JSON.parse(line)).length!==3) process.exit(8);
    total += request.amount;
    console.log(JSON.stringify({type:'response',id,value:{total}}));
  });
  console.log(JSON.stringify({type:'ready'}));
`;
const wrong = correct.replace('total += request.amount', 'total -= request.amount');
const windows = { skip: process.platform !== 'win32', timeout: 120000 };

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'wb-startup-'));
  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'service.cjs'), correct);
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.shutdown();
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const open = () => {
    const host = new Workbench({ dataFile: path.join(dir, 'data', 'workbench.json'), controlRoot: path.join(dir, 'control'), engineeringRunner: null });
    hosts.push(host);
    return host;
  };
  return { source, open, runner: new LocalCandidateChecks({ root: path.join(dir, 'runs') }) };
}

function candidate(source) {
  const bytes = Buffer.from(source);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { revision: 1, candidateId: sha256, files: [{ path: 'service.cjs', sha256, bytes }] };
}

test('startup verifier binds cases, keeps expected values on the host, and rejects malformed results', () => {
  const { parseStartup, startupInputs, assessStartup } = require('../core/engineering-startup');
  const definition = parseStartup(JSON.stringify(contract));
  assert.match(definition.startupId, /^[a-f0-9]{64}$/);
  const inputs = startupInputs(definition);
  const packets = inputs.map(JSON.parse);
  assert.deepEqual(packets.map((item) => item.request), [{ amount: 5 }, { amount: 2 }]);
  assert.notEqual(packets[0].id, packets[1].id);
  assert.notEqual(packets[0].id, JSON.parse(startupInputs(definition)[0]).id);
  assert.equal(inputs.join('\n').includes('expected'), false);
  const responses = (total, extra = '') => ['{"type":"ready"}', ...packets.map((item, index) =>
    JSON.stringify({ type: 'response', id: item.id, value: { total: total[index] } })), extra].join('\n');
  assert.equal(assessStartup(definition, inputs, { startupExchanged: true, stdout: responses([5, 7]), exitCode: 0 }).state, 'passed');
  assert.deepEqual(assessStartup(definition, inputs, { startupExchanged: true, stdout: responses([5, 6]), exitCode: 0 }).failed, 1);
  for (const result of [
    { startupExchanged: false, stdout: responses([5, 7]), exitCode: 0 },
    { startupExchanged: true, stdout: responses([5, 7], 'extra'), exitCode: 0 },
    { startupExchanged: true, stdout: responses([5, 7]).replace(packets[0].id, 'wrong'), exitCode: 0 },
    { startupExchanged: true, stdout: responses([5, 7]), exitCode: 1 },
  ]) assert.equal(assessStartup(definition, inputs, result).state, 'failed');
  assert.throws(() => parseStartup(JSON.stringify({ ...contract, entry: '../service.cjs' })), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => parseStartup(JSON.stringify({ ...contract, cases: [] })), { code: 'INVALID_PARAMS' });
});

test('Windows startup checks execute a stateful candidate, detect wrong output and reject early exit and timeout', windows, async (t) => {
  const { source, runner } = fixture(t);
  const { parseStartup } = require('../core/engineering-startup');
  const parsed = parseStartup(JSON.stringify(contract));
  const passed = await runner.runStartup(candidate(correct), parsed, { sourceDir: source });
  assert.deepEqual([passed.state, passed.checked, passed.failed, passed.exitCode], ['passed', 2, 0, 0], passed.detail || JSON.stringify(passed.issues));
  const failed = await runner.runStartup(candidate(wrong), parsed, { sourceDir: source });
  assert.deepEqual([failed.state, failed.checked, failed.failed], ['failed', 2, 2], failed.detail);
  const early = await runner.runStartup(candidate('process.exit(0);'), parsed, { sourceDir: source });
  assert.equal(early.state, 'failed');
  assert.match(early.detail, /就绪/);
  const timeout = await runner.runStartup(candidate('setInterval(()=>{},1000);'), parsed, { sourceDir: source });
  assert.equal(timeout.state, 'failed');
  assert.match(timeout.detail, /超时/);
  assert.equal(fs.readFileSync(path.join(source, 'service.cjs'), 'utf8'), correct);
});

test('startup cancellation recovers the candidate process and leaves the source intact', windows, async (t) => {
  const { source, runner } = fixture(t);
  const { parseStartup } = require('../core/engineering-startup');
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 2200);
  try {
    const report = await runner.runStartup(candidate("console.log('{\"type\":\"ready\"}');process.stdin.resume();setInterval(()=>{},1000);"),
      parseStartup(JSON.stringify(contract)), { sourceDir: source, signal: abort.signal });
    assert.equal(report.state, 'cancelled');
    assert.equal(fs.readFileSync(path.join(source, 'service.cjs'), 'utf8'), correct);
    assert.deepEqual(fs.readdirSync(runner.root), []);
  } finally { clearTimeout(deadline); }
});

test('startup Workbench RPC persists the exact revision result and marks it stale after a patch', windows, async (t) => {
  const { source, open } = fixture(t);
  const host = open();
  const task = await host.rpc('engineering.create', { folder: source, goal: '启动服务', acceptance: '验证两次调用累计状态' });
  assert.equal(task.success, true, task.error?.message);
  const { id, workspace } = task.data;
  const input = { id, revision: workspace.revision, contract: JSON.stringify(contract) };
  assert.equal((await host.rpc('engineering.workspace.startup', { ...input, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
  const started = await host.rpc('engineering.workspace.startup', input);
  assert.equal(started.success, true, started.error?.message);
  assert.equal(started.data.state, 'passed', started.data.detail);
  const file = (await host.rpc('engineering.workspace.read', { id, path: 'service.cjs' })).data;
  const patched = await host.rpc('engineering.workspace.patch', { id, revision: file.revision, changes: [{ path: 'service.cjs', expectedSha256: file.sha256, text: wrong }] });
  assert.equal(patched.success, true, patched.error?.message);
  await host.shutdown();
  const reopened = open();
  const persisted = (await reopened.rpc('engineering.workspace.checkResult', { id })).data;
  assert.equal(persisted.startupId, started.data.startupId);
  assert.equal(persisted.stale, true);
  const failed = await reopened.rpc('engineering.workspace.startup', { ...input, revision: patched.data.revision });
  assert.equal(failed.data.state, 'failed');
  assert.notEqual(failed.data.candidateId, started.data.candidateId);
  assert.equal(failed.data.startupId, started.data.startupId);
});
