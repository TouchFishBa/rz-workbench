'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Workbench } = require('../core');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');
const { WBCore } = require('../core/modules');
const { EngineeringJobs } = require('../core/engineering-jobs');

const make = (name, bytes) => ({ path: name, bytes: Buffer.from(bytes) });
const config = JSON.stringify({ files: [{ path: 'settings.json', checks: [
  { pointer: '/http/port', type: 'integer', expected: 4173 },
  { pointer: '/nested/a~1b/~0', expected: null },
  { pointer: '/items/0', type: 'string' },
] }] });

test('candidate JSON checks load strict UTF-8 and verify types and JSON pointers', () => {
  const { parseResources, checkConfigs } = require('../core/engineering-resources');
  const definition = parseResources('config', config);
  assert.match(definition.resourceCheckId, /^[a-f0-9]{64}$/);
  const pass = checkConfigs({ files: [make('settings.json', '\uFEFF{"http":{"port":4173},"nested":{"a/b":{"~":null}},"items":["ok"]}')] }, definition);
  assert.deepEqual([pass.state, pass.checked, pass.failed], ['passed', 1, 0]);
  const fail = checkConfigs({ files: [make('settings.json', '{"http":{"port":"wrong"},"items":[]}')] }, definition);
  assert.deepEqual([fail.state, fail.checked, fail.failed], ['failed', 1, 1]);
  assert.equal(fail.issues.length, 3);
  for (const contents of ['{', '1e400', [0xff, 0xfe]]) {
    assert.equal(checkConfigs({ files: [make('settings.json', contents)] }, definition).state, 'failed');
  }
  for (const unsafe of ['../settings.json', 'settings.json:stream', 'a/./settings.json', 'a/%2f/settings.json']) {
    assert.throws(() => parseResources('config', JSON.stringify({ files: [{ path: unsafe }] })), { code: 'PATH_ESCAPE_DENIED' });
  }
  assert.throws(() => parseResources('config', JSON.stringify({ files: [{ path: 'settings.json', checks: [{ pointer: '/a~3', type: 'string' }] }] })), { code: 'INVALID_PARAMS' });
});

test('image expectations stay in the host and wrong or incomplete decoder reports fail', async () => {
  const { parseResources } = require('../core/engineering-resources');
  const definition = parseResources('images', JSON.stringify({ files: [
    { path: 'logo.png', width: 128, height: 64 }, { path: 'icon.ico' },
  ] }));
  assert.throws(() => parseResources('images', '{"files":[{"path":"script.svg"}]}'), { code: 'INVALID_PARAMS' });
  const candidate = { revision: 3, files: [make('logo.png', 'placeholder'), make('icon.ico', 'placeholder')] };
  let observations = [{ ok: true, width: 128, height: 64 }, { ok: true, width: 32, height: 32 }];
  const runner = new LocalCandidateChecks({ imageProbe: async (staged, files) => {
    assert.equal(staged, candidate);
    assert.deepEqual(files, ['logo.png', 'icon.ico']);
    return { backend: 'electron-chromium', observations };
  } });
  assert.equal((await runner.runImages(candidate, definition)).state, 'passed');
  observations = [{ ok: true, width: 127, height: 64 }, { ok: true, width: 0, height: 32 }];
  assert.equal((await runner.runImages(candidate, definition)).failed, 2);
  observations = [{ ok: true, width: 128, height: 64 }];
  assert.equal((await runner.runImages(candidate, definition)).state, 'failed');
  assert.equal((await new LocalCandidateChecks({}).runImages(candidate, definition)).state, 'skipped');
});

test('migration samples and expected values are excluded from the durable check record', async () => {
  const adapter = new WBCore.Storage.MemoryAdapter();
  const scope = { workspaceId: 'ws', userId: 'local' };
  const jobs = new EngineeringJobs({
    adapter,
    workspaces: {
      capture() {}, info() { return { revision: 1 }; },
      candidate() { return { revision: 1, candidateId: 'fixed', files: [] }; },
    },
    localChecks: { runMigration() { return { state: 'passed', checked: 3, failed: 0, issues: [] }; } },
  });
  const task = jobs.create({ folder: 'sample', goal: '迁移', acceptance: '复核最终数据' }, scope);
  const contract = JSON.stringify({
    entry: 'migration.cjs', legacyEntry: 'legacy.cjs', legacy: { marker: 'raw-legacy-sample' }, expected: { marker: 'raw-expected-sample' },
  });
  const result = await jobs.resourceCheck(task.id, 1, scope, 'migration', contract);
  assert.equal(result.state, 'passed');
  assert.match(result.resourceCheckId, /^[a-f0-9]{64}$/);
  const check = adapter.keys().find((key) => key.startsWith('check_'));
  assert.doesNotMatch(adapter.get(check), /raw-legacy-sample|raw-expected-sample|resourceContract/);
});

test('resource reports via Workbench are scoped and bound to the immutable candidate', { skip: process.platform !== 'win32' }, async (t) => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'wb-resource-checks-'));
  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  const original = '{"http":{"port":4173},"nested":{"a/b":{"~":null}},"items":["ok"]}';
  fs.writeFileSync(path.join(source, 'settings.json'), original);
  const options = { dataFile: path.join(dir, 'data', 'workbench.json'), controlRoot: path.join(dir, 'control'), engineeringRunner: null };
  let host = new Workbench(options);
  t.after(async () => {
    await host.shutdown();
    const real = fs.realpathSync.native(dir);
    assert.equal(path.dirname(real), parent);
    assert.match(path.basename(real), /^wb-resource-checks-/);
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const task = (await host.rpc('engineering.create', { folder: source, goal: '核对配置', acceptance: '端口和配置类型匹配' })).data;
  assert.ok(task);
  const input = { id: task.id, revision: task.workspace.revision, contract: config };
  assert.equal((await host.rpc('engineering.workspace.config', { ...input, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
  assert.equal((await host.rpc('engineering.workspace.images', { ...input, contract: '{"files":[{"path":"logo.png"}]}' })).error.code, 'METHOD_NOT_ALLOWED');
  const passed = (await host.rpc('engineering.workspace.config', input)).data;
  assert.equal(passed.state, 'passed');
  assert.equal(passed.kind, 'config');
  const file = (await host.rpc('engineering.workspace.read', { id: task.id, path: 'settings.json' })).data;
  const changed = (await host.rpc('engineering.workspace.patch', { id: task.id, revision: file.revision, changes: [
    { path: 'settings.json', expectedSha256: file.sha256, text: '{' },
  ] })).data;
  await host.shutdown();
  host = new Workbench(options);
  const stale = (await host.rpc('engineering.workspace.checkResult', { id: task.id })).data;
  assert.equal(stale.resourceCheckId, passed.resourceCheckId);
  assert.equal(stale.stale, true);
  const failed = (await host.rpc('engineering.workspace.config', { ...input, revision: changed.revision })).data;
  assert.equal(failed.state, 'failed');
  assert.notEqual(failed.candidateId, passed.candidateId);
  assert.equal(fs.readFileSync(path.join(source, 'settings.json'), 'utf8'), original);
});
