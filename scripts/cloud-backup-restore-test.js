'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createKernel, WBCore } = require('../core/modules');
const { restoreCloudBackup } = require('../core/cloud-backup');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mydesk-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new WBCore.Storage.FsAdapter(dir);
}

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzD8AAAAASUVORK5CYII=';
const timestamp = 1730000000000;
const record = { id: 'legacy/照片', title: '拍摄', picture: image, createdAt: timestamp, updatedAt: timestamp };
const msg = { id: 'legacy:chat_123', sourceId: 'chat_123', role: 'user', content: '照片备份', occurredAt: timestamp };

function backup() {
  return {
    format: 'mydesk-cloud-backup', version: 1,
    modules: [{
      id: 'photos',
      definition: {
        metadata: { id: 'photos', name: '照片', description: '我的图片', version: '2.0.0' },
        schema: { fields: [{ key: 'title', type: 'text' }, { key: 'picture', type: 'image' }] },
        state: 'enabled', permissions: { read: true, write: true, agentWrite: false, admin: true },
      },
      records: [record],
    }],
    chat: [msg],
  };
}

test('restores a custom module, data URL and history on disk with stable IDs on restart', (t) => {
  const adapter = workspace(t);
  let kernel = createKernel({ adapter });
  const bundle = backup();
  const result = restoreCloudBackup(kernel, bundle);
  assert.equal(result.success, true, result.error?.message);
  assert.deepEqual({ ...result.data, changeId: null }, { modules: 1, records: 1, chat: 1,
    attachments: 1, conflicts: [], changeId: null });
  assert.equal(kernel.audit.get(result.data.changeId).data.tool, 'cloud.backup.restore');
  assert.deepEqual(kernel.registry.invoke('photos', 'query', {}).data.items, [record]);
  assert.equal(kernel.registry.modules.get('photos').metadata.version, '2.0.0');
  assert.equal(kernel.agent.history(10)[0].id, 'chat_123');
  kernel.destroy();
  kernel = createKernel({ adapter });
  t.after(() => kernel.destroy());
  assert.deepEqual(kernel.registry.store.read('photos'), [record]);
  assert.equal(kernel.agent.history(10)[0].occurredAt, timestamp);
  assert.equal(kernel.registry.modules.get('photos').permissions.agentWrite, false);
  assert.deepEqual(restoreCloudBackup(kernel, bundle).data,
    { modules: 0, records: 0, chat: 0, attachments: 0, conflicts: [], changeId: null });

  const divergent = backup();
  divergent.modules[0].records = [{ ...record, title: '保留原记录' }, { ...record, id: 'new', title: '新记录' }];
  divergent.chat = [{ ...msg, content: '其他消息' }];
  const merged = restoreCloudBackup(kernel, divergent);
  assert.equal(merged.success, true);
  assert.deepEqual(merged.data.conflicts.map(({ moduleId, id }) => [moduleId, id]),
    [['photos', record.id], ['agent', msg.sourceId]]);
  assert.deepEqual(kernel.registry.store.read('photos'), [record, divergent.modules[0].records[1]]);
  assert.equal(kernel.agent.history(10)[0].content, msg.content);
});

test('merges matching built-ins without granting cloud permissions and reports divergent modules', (t) => {
  const kernel = createKernel({ adapter: workspace(t) });
  t.after(() => kernel.destroy());
  const module = kernel.registry.modules.get('life');
  const before = { ...module.permissions };
  const def = { metadata: module.metadata, schema: module.schema, state: module.state,
    permissions: { ...before, admin: true } };
  const bundle = backup();
  bundle.modules = [{ id: 'life', definition: def, records: [{ id: 'cloud', title: 'Cloud' }] }];
  bundle.chat = [];
  assert.equal(restoreCloudBackup(kernel, bundle).data.records, 1);
  assert.deepEqual(module.permissions, before);
  bundle.modules[0].definition = { ...def, metadata: { ...module.metadata, name: 'Divergent' } };
  bundle.modules[0].records = [{ id: 'second', title: 'Skipped' }];
  assert.equal(restoreCloudBackup(kernel, bundle).data.conflicts[0].moduleId, 'life');
  assert.equal(kernel.registry.store.read('life').length, 1);
});

test('invalid backup and failed file writes leave registry and records unchanged', (t) => {
  const adapter = workspace(t);
  const kernel = createKernel({ adapter });
  t.after(() => kernel.destroy());
  const badImage = backup();
  badImage.modules[0].records = [{ ...record, picture: 'data:image/svg+xml;base64,PHN2Zz4=' }];
  const before = adapter.get('registry');
  assert.equal(restoreCloudBackup(kernel, badImage).error.code, 'INVALID_PARAMS');
  assert.equal(adapter.get('registry'), before);

  const set = adapter.set.bind(adapter);
  adapter.set = (key, value) => {
    if (key === 'data_photos') throw new Error('injected file write failure');
    return set(key, value);
  };
  assert.equal(restoreCloudBackup(kernel, backup()).error.code, 'TRANSACTION_FAILED');
  assert.equal(adapter.get('registry'), before);
  assert.equal(adapter.get('data_agent'), null);
  assert.equal(kernel.registry.modules.has('photos'), false);
});

test('preserves a restored task schema across startup and removes restored runtime modules on undo', (t) => {
  const adapter = workspace(t);
  let kernel = createKernel({ adapter });
  const bundle = backup();
  bundle.modules[0].id = 'todo_cloud';
  bundle.modules[0].definition.metadata = { id: 'todo_cloud', name: '待办' };
  bundle.modules[0].definition.schema = { fields: [
    { key: 'status', type: 'enum', options: [{ value: 'custom', label: '我的状态' }] },
  ] };
  bundle.modules[0].records = [{ id: 't1', status: 'custom' }];
  const restored = restoreCloudBackup(kernel, bundle);
  assert.equal(restored.success, true, restored.error?.message);
  const schema = structuredClone(kernel.registry.modules.get('todo_cloud').schema);
  assert.deepEqual(schema.fields.map(field => field.key), ['status']);
  assert.deepEqual(schema.fields[0].options, [{ value: 'custom', label: '我的状态' }]);
  const undone = kernel.audit.undo(restored.data.changeId);
  assert.equal(undone.success, true, undone.error?.message);
  assert.equal(kernel.registry.modules.has('todo_cloud'), false);
  assert.equal(kernel.registry.store.listIds().includes('todo_cloud'), false);
  assert.deepEqual(kernel.agent.history(10), []);
  assert.equal(restoreCloudBackup(kernel, bundle).success, true);
  kernel.destroy();

  kernel = createKernel({ adapter });
  t.after(() => kernel.destroy());
  assert.deepEqual(kernel.registry.modules.get('todo_cloud').schema, schema);
  assert.deepEqual(restoreCloudBackup(kernel, bundle).data.conflicts, []);
});

test('restores renamed defaults and an uninstalled seed module into an empty local workspace', (t) => {
  const adapter = workspace(t);
  let kernel = createKernel({ adapter, autoSeed: false });
  const entry = id => {
    const module = kernel.registry.modules.get(id);
    return { id, definition: { metadata: { ...module.metadata }, schema: structuredClone(module.schema),
      permissions: { ...module.permissions, admin: true }, state: 'enabled' }, records: [] };
  };
  const navigation = entry('navigation');
  const originalName = navigation.definition.metadata.name;
  navigation.definition.metadata.name = '爱分享';
  const memo = entry('memo');
  memo.definition.state = 'uninstalled';
  const bundle = { format: 'mydesk-cloud-backup', version: 1, modules: [navigation, memo], chat: [] };
  const result = restoreCloudBackup(kernel, bundle);
  assert.equal(result.success, true, result.error?.message);
  assert.deepEqual(result.data.conflicts, []);
  assert.equal(kernel.registry.modules.get('navigation').metadata.name, '爱分享');
  assert.equal(kernel.registry.modules.has('memo'), false);
  assert.deepEqual(restoreCloudBackup(kernel, bundle).data.conflicts, []);
  assert.equal(kernel.audit.undo(result.data.changeId).success, true);
  assert.equal(kernel.registry.modules.get('navigation').metadata.name, originalName);
  assert.equal(kernel.registry.modules.has('memo'), true);
  assert.equal(restoreCloudBackup(kernel, bundle).success, true);
  kernel.destroy();
  kernel = createKernel({ adapter, autoSeed: false });
  t.after(() => kernel.destroy());
  assert.equal(kernel.registry.modules.get('navigation').metadata.name, '爱分享');
  assert.equal(kernel.registry.modules.has('memo'), false);
});
