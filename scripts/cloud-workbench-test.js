'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { WBCore } = require('../core/modules');
const { cloudError } = require('../renderer/cloud-client');

function workbench(snapshot) {
  const environment = {
    WBCore, MyDeskCloud: { cloudError }, crypto: { randomUUID }, addEventListener() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/cloud-workbench.js'), 'utf8'), environment);
  const calls = [];
  const snapshots = [];
  let sessionChanged;
  const client = {
    subscribeSession(callback) { sessionChanged = callback; }, subscribeRevision() {},
    async rpc(method, data) {
      if (method === 'mydesk_snapshot') {
        snapshots.push(data);
        return structuredClone(snapshot);
      }
      assert.equal(method, 'mydesk_apply');
      calls.push(data);
      return {};
    },
  };
  const service = new environment.MyDeskCloud.CloudWorkbench(client, () => {});
  return { service, calls, snapshots, changeSession: () => sessionChanged() };
}

test('initializes defaults only for a new empty account', async () => {
  const { service, calls } = workbench({ revision: 0, modules: [], records: [] });
  await service.initialize();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].p_changes.some(change => change.id === 'ledger'));
});

test('preserves an existing catalog, including removed default modules', async () => {
  const { metadata, schema } = WBCore.ModuleDefs.find(module => module.metadata.id === 'ledger');
  const ledger = JSON.parse(JSON.stringify({ metadata, schema }));
  const custom = { metadata: { id: 'custom', name: '自定义模块' }, schema: { fields: [{ key: 'title', type: 'text' }] } };
  for (const snapshot of [
    { revision: 3, modules: [{ id: 'ledger', definition: ledger }], records: [] },
    { revision: 4, modules: [], records: [] },
    { revision: 0, modules: [{ id: 'custom', definition: custom }], records: [] },
  ]) {
    const { service, calls, snapshots } = workbench(snapshot);
    const visible = await service.initialize();
    assert.equal(calls.length, 0, 'An existing catalog must not be replenished from defaults.');
    assert.equal(snapshots.length, 1, 'Startup should reuse its module snapshot.');
    assert.deepEqual(Array.from(visible.modules, module => module.metadata.id), ['agent', ...snapshot.modules.map(module => module.id)]);
  }
});

test('agent startup shares reads and reuses them only until a revision or session change', async () => {
  const { service, changeSession } = workbench({ revision: 0, modules: [], records: [] });
  const calls = [];
  const profile = { id: 'model-1', revision: 'r1', provider: 'deepseek', label: 'DeepSeek', model: 'deepseek-flash' };
  service.client.assistant = async request => {
    calls.push(request.action);
    if (request.action === 'history') return { items: [{ id: 'message' }], checkpoints: [{ messageId: 'message' }] };
    return { configured: true, mode: 'confirm', current: profile, active: profile.id, list: [profile] };
  };
  const [history, checkpoints, brain, mode, profiles] = await Promise.all([
    service.agentRPC('agent.history', { limit: 60 }), service.agentRPC('agent.checkpoints', {}),
    service.agentRPC('agent.brain', {}), service.agentRPC('agent.writeMode', {}), service.agentRPC('agent.profiles', {}),
  ]);
  assert.equal(history.items[0].id, checkpoints.list[0].messageId);
  assert.equal(brain.toolCount, 4);
  assert.equal(mode.mode, 'confirm');
  assert.equal(profiles.list[0].id, profile.id);
  assert.deepEqual(calls, ['history', 'config']);
  await service.agentRPC('agent.brainStatus', {});
  assert.deepEqual(calls, ['history', 'config'], 'Another visit should reuse the current account configuration.');
  service.changed();
  await service.agentRPC('agent.brainStatus', {});
  changeSession();
  await service.agentRPC('agent.checkpoints', {});
  assert.deepEqual(calls, ['history', 'config', 'config', 'history']);
});

test('pending and cached balances stay within the originating cloud account and model revision', async () => {
  const { service, changeSession } = workbench({ revision: 0, modules: [], records: [] });
  const profile = { id: 'fixture', revision: 'r1', provider: 'deepseek', baseUrl: 'https://api.deepseek.com' };
  const read = () => service.agentRPC('agent.balance', { profileId: profile.id });
  const calls = [];
  let finish, account = 'first';
  service.client.assistant = async request => {
    if (request.action === 'config') return { current: { ...profile } };
    calls.push([account, request.id, request.revision]);
    if (account === 'first') return new Promise(resolve => { finish = resolve; });
    return { kind: 'balance', provider: 'deepseek', amounts: [{ currency: 'CNY', value: 2 }] };
  };
  const first = read();
  const settled = assert.rejects(first, { code: 'SESSION_CHANGED' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof finish, 'function');
  account = 'second';
  changeSession();
  assert.equal((await read()).amounts[0].value, 2);
  finish({ kind: 'balance', provider: 'deepseek', amounts: [{ currency: 'CNY', value: 40 }] });
  await settled;
  assert.equal((await read()).amounts[0].value, 2);
  assert.deepEqual(calls, [['first', profile.id, 'r1'], ['second', profile.id, 'r1']]);
  profile.revision = 'r2';
  service.changed();
  await read();
  assert.deepEqual(calls.at(-1), ['second', profile.id, 'r2']);
});

test('module visits reuse the catalog snapshot and read fresh records after a write or account change', async () => {
  const definition = { metadata: { id: 'photos', name: '照片' }, schema: { fields: [{ key: 'title', type: 'text' }] } };
  const snapshot = { revision: 1, modules: [{ id: 'photos', definition, version: 1 }], records: [
    { id: 'one', module_id: 'photos', version: 1, data: { title: '第一条' } },
  ] };
  const { service, snapshots, changeSession } = workbench(snapshot);
  await service.initialize();
  assert.equal((await service.query('photos')).items[0].title, '第一条');
  assert.equal((await service.query('photos', { search: '第一条' })).total, 1);
  assert.equal(snapshots.length, 1);
  snapshot.records[0].data.title = '更新后';
  await service.apply([{ kind: 'record', op: 'put', id: 'one' }]);
  assert.equal((await service.query('photos')).items[0].title, '更新后');
  assert.equal(snapshots.length, 2);
  snapshot.records = [];
  changeSession();
  assert.equal((await service.query('photos')).total, 0);
  assert.equal(snapshots.length, 3);
});

test('a snapshot started before an account switch cannot populate the new session cache', async () => {
  const definition = { metadata: { id: 'photos', name: '照片' }, schema: { fields: [{ key: 'title', type: 'text' }] } };
  const snapshot = { revision: 2, modules: [{ id: 'photos', definition, version: 1 }], records: [] };
  const { service, changeSession } = workbench(snapshot);
  let finishOldSnapshot;
  const freshRpc = service.client.rpc;
  service.client.rpc = () => new Promise(resolve => { finishOldSnapshot = resolve; });
  const oldQuery = service.query('photos');
  changeSession();
  service.client.rpc = freshRpc;
  assert.equal((await service.query('photos')).total, 0);
  finishOldSnapshot({ ...snapshot, records: [{ id: 'old', module_id: 'photos', version: 1, data: { title: '旧账号' } }] });
  await assert.rejects(oldQuery, { code: 'SESSION_CHANGED' });
  assert.equal((await service.query('photos')).total, 0);
});

test('reports the configured cloud tool names and tool count', async () => {
  const { service } = workbench({ revision: 0, modules: [], records: [] });
  const current = { id: 'model-1', revision: 'r1', provider: 'deepseek', label: 'DeepSeek', model: 'deepseek-flash' };
  service.client.assistant = async request => request.action === 'test' ? { ok: true }
    : ({ configured: true, current, mode: 'confirm' });
  const brain = await service.agentRPC('agent.brainStatus', {});
  assert.equal(brain.configured, true);
  assert.equal(brain.ok, null);
  await service.agentRPC('agent.testBrain', {});
  assert.equal((await service.agentRPC('agent.brainStatus', {})).ok, true);
  assert.equal(brain.toolCount, 4);
  const tools = await service.agentRPC('agent.tools', {});
  assert.deepEqual(Array.from(tools.tools, tool => tool.name), ['list_modules', 'query_records', 'propose_records', 'search_chat_history']);
});

test('a repeated backup does not report unchanged modules as newly imported', async () => {
  const module = { id: 'photos', definition: { metadata: { id: 'photos', name: '照片' },
    schema: { fields: [{ key: 'title', type: 'text' }] } }, version: 1 };
  const { service } = workbench({ revision: 1, modules: [module], records: [] });
  const report = await service.backupReport({ format: 'mydesk-cloud-backup', version: 1,
    modules: [{ id: module.id, definition: module.definition, records: [] }], chat: [] }, false);
  assert.equal(report.modules, 0);
  assert.equal(report.records, 0);
  assert.equal(report.chat, 0);
});

test('chat import preview preserves native message IDs and reports only new messages', async () => {
  const { service } = workbench({ revision: 1, modules: [], records: [] });
  const existing = { id: 'native-message', role: 'user', content: '已有消息', occurredAt: 0 };
  service.client.assistant = async () => ({ items: [existing], nextBefore: null });
  const backup = { format: 'mydesk-cloud-backup', version: 1, modules: [], chat: [existing] };
  assert.equal((await service.backupReport(backup, false)).chat, 0);
  backup.chat.push({ id: 'new-message', role: 'assistant', content: '新增消息', occurredAt: null });
  assert.equal((await service.backupReport(backup, false)).chat, 1);
  backup.chat[0] = { ...existing, content: '同 ID 不同内容' };
  const conflicts = (await service.backupReport(backup, false)).conflicts;
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].moduleId, 'agent');
});
