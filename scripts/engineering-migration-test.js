'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const contract = { entry: 'migrate.cjs', legacyEntry: 'legacy.cjs', legacy: { name: '示例' }, expected: { person: { name: '示例' } } };
const backend = 'windows-appcontainer';
const ok = { backend, state: 'passed', checked: 1, failed: 0, issues: [] };
const observed = (dialogue) => ({ ...ok, migrationData: structuredClone(dialogue.cases[0].expected.data) });

test('migration contracts bind two safe entries and bounded finite fixture values', () => {
  const { parseMigration } = require('../core/engineering-migration');
  const parsed = parseMigration(JSON.stringify(contract));
  assert.deepEqual(parsed, { ...contract, migrationId: parsed.migrationId });
  assert.match(parsed.migrationId, /^[a-f0-9]{64}$/);
  assert.equal(parseMigration(JSON.stringify(contract, null, 2)).migrationId, parsed.migrationId);
  assert.notEqual(parseMigration(JSON.stringify({ ...contract, expected: null })).migrationId, parsed.migrationId);
  for (const entry of ['../escape.cjs', 'C:/outside.mjs', 'legacy~1.cjs']) {
    assert.throws(() => parseMigration(JSON.stringify({ ...contract, legacyEntry: entry })), { code: 'PATH_ESCAPE_DENIED' });
  }
  for (const value of [{ ...contract, legacyEntry: undefined }, { ...contract, entry: 'data.json' },
    { ...contract, legacy: 'x'.repeat(3100) }, { ...contract, legacyPath: 'real.db' }]) {
    assert.throws(() => parseMigration(JSON.stringify(value)), { code: 'INVALID_PARAMS' });
  }
  assert.throws(() => parseMigration('{"entry":"migrate.cjs","legacyEntry":"legacy.cjs","legacy":1e400,"expected":null}'), { code: 'INVALID_PARAMS' });
});

test('a maximum-size sample leaves room for complete startup request and response envelopes', async () => {
  const { parseMigration, runMigration } = require('../core/engineering-migration');
  const { startupInputs } = require('../core/engineering-startup');
  const sample = '数'.repeat(1023) + 'x';
  assert.equal(Buffer.byteLength(JSON.stringify(sample)), 3072);
  const definition = parseMigration(JSON.stringify({ ...contract, legacy: sample, expected: sample }));
  const result = await runMigration(definition, async (dialogue) => {
    const [request] = startupInputs(dialogue);
    const { id } = JSON.parse(request);
    const response = JSON.stringify({ type: 'response', id, value: dialogue.cases[0].expected });
    assert.ok(Buffer.byteLength(request) <= 4096);
    assert.ok(Buffer.byteLength(response) <= 4096);
    return observed(dialogue);
  });
  assert.equal(result.state, 'passed');
  assert.throws(() => parseMigration(JSON.stringify({ ...contract, legacy: sample + 'x' })), { code: 'INVALID_PARAMS' });
});

test('the host holds expectations, and the old reader opens captured rollback data', async () => {
  const { parseMigration, runMigration } = require('../core/engineering-migration');
  const definition = parseMigration(JSON.stringify(contract));
  const calls = [];
  const result = await runMigration(definition, async (dialogue, options) => {
    calls.push({ ...structuredClone(dialogue), options });
    dialogue.cases[0].request.data.name = 'changed';
    return observed(dialogue);
  });
  assert.deepEqual(calls.map(({ entry, cases }) => ({ entry, request: cases[0].request })), [
    { entry: contract.entry, request: { operation: 'migrate', data: contract.legacy } },
    { entry: contract.entry, request: { operation: 'migrate', data: contract.legacy, failAfterWrite: true } },
    { entry: contract.legacyEntry, request: { operation: 'load', data: contract.legacy } },
  ]);
  assert.deepEqual(calls.map(({ cases }) => cases[0].expected), [
    { status: 'migrated', data: contract.expected }, { status: 'failed', data: contract.legacy }, { status: 'loaded', data: contract.legacy },
  ]);
  assert.deepEqual(calls.map(({ options }) => options?.captureMigrationData === true), [true, true, false]);
  assert.deepEqual([result.backend, result.state, result.checked, result.failed], [backend, 'passed', 3, 0]);
  assert.ok(result.migrationChecks.every((item) => item.state === 'passed'));
  assert.deepEqual(definition.legacy, contract.legacy);
});

test('migration keeps failures per step and never loads an unverified restoration', async () => {
  const { parseMigration, runMigration } = require('../core/engineering-migration');
  const definition = parseMigration(JSON.stringify(contract));
  const outcomes = [{ ...ok, migrationData: definition.expected },
    { ...ok, state: 'failed', checked: 0, detail: '候选启动或行为探测超时，进程已回收' }];
  const report = await runMigration(definition, async () => outcomes.shift());
  assert.equal(report.state, 'failed');
  assert.deepEqual(report.migrationChecks.map((item) => item.state), ['passed', 'failed', 'skipped']);
  assert.match(report.migrationChecks[1].detail, /超时/);

  let observedSteps = 0;
  const fake = await runMigration(definition, async (dialogue) => {
    observedSteps++;
    return dialogue.cases[0].request.failAfterWrite ? { ...ok, migrationData: { name: 'changed' } } : observed(dialogue);
  });
  assert.deepEqual(fake.migrationChecks.map((item) => item.state), ['passed', 'failed', 'skipped']);
  assert.equal(observedSteps, 2);

  const controller = new AbortController();
  let called = 0;
  const cancelled = await runMigration(definition, async () => { called++; controller.abort(); return ok; }, { signal: controller.signal });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(called, 1);
  assert.equal(cancelled.migrationChecks.some((item) => item.state === 'passed'), false);
});

const adapter = `
  const fs = require('node:fs');
  const path = require('node:path');
  const readline = require('node:readline');
  const scratch = process.env.MY_IP_SANDBOX_SCRATCH;
  if (!scratch) throw new Error('missing sandbox');
  const live = path.join(scratch, 'migration-data.json');
  const save = (value) => fs.writeFileSync(live, JSON.stringify(value));
  const load = () => JSON.parse(fs.readFileSync(live, 'utf8'));
  console.log('{"type":"ready"}');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, request } = JSON.parse(line);
    if (fs.existsSync(live)) process.exit(13);
    save(request.data);
    const backup = load();
    let status = 'loaded';
    if (request.operation === 'migrate') {
      try {
        save({ person: { name: load().name } });
        if (request.failAfterWrite) throw new Error('injected');
        status = 'migrated';
      } catch {
        save(backup);
        status = 'failed';
      }
    } else if (typeof backup.name !== 'string' || 'person' in backup) process.exit(14);
    console.log(JSON.stringify({ type: 'response', id, value: { status, data: load() } }));
  });
`;

test('Windows LPAC rehearses scratch writes, injected failure, and the old reader without touching source data',
  { skip: process.platform !== 'win32', timeout: 70_000 }, async (t) => {
    const { LocalCandidateChecks } = require('../core/local-candidate-checks');
    const { parseMigration } = require('../core/engineering-migration');
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'my-ip-migration-'));
    t.after(() => {
      assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const sourceDir = path.join(root, 'source');
    const runs = path.join(root, 'runs');
    fs.mkdirSync(sourceDir);
    const sentinel = path.join(sourceDir, 'data.json');
    fs.writeFileSync(sentinel, 'real source unchanged');
    const runner = new LocalCandidateChecks({ root: runs });
    const definition = parseMigration(JSON.stringify(contract));
    const launch = (script, old = adapter) => {
      const files = [[contract.entry, script], [contract.legacyEntry, old]].map(([name, source]) => {
        const bytes = Buffer.from(source);
        return { path: name, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
      });
      return runner.runMigration({ files }, definition, { sourceDir });
    };
    const passed = await launch(adapter);
    assert.deepEqual([passed.backend, passed.state, passed.checked], [backend, 'passed', 3], JSON.stringify(passed));
    const fakeRollback = adapter.replace('save(backup);', '// rollback intentionally missing')
      .replace('data: load() }', 'data: request.failAfterWrite ? backup : load() }');
    const failed = await launch(fakeRollback, 'process.exit(1);');
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.migrationChecks.map((item) => item.state), ['passed', 'failed', 'skipped']);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'real source unchanged');
    assert.deepEqual(fs.readdirSync(runs), []);
  });
