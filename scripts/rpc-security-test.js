'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { createKernel, WBCore: W } = require('../core/modules');

function kernel(options) {
  return createKernel({ adapter: new W.Storage.MemoryAdapter(), ...options });
}

test('the local Web host rejects rebinding, cross-site and non-JSON RPC requests', () => {
  const { allowsWebRequest } = require('../core/transport-trust');
  const request = (patch, remoteAddress = '::ffff:127.0.0.1') => allowsWebRequest({
    socket: { remoteAddress },
    method: 'POST', url: '/api/rpc', headers: {
      host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', 'content-type': 'application/json', ...patch,
    },
  }, '127.0.0.1', 4173);
  assert.equal(request(), true);
  assert.equal(request({ host: 'attacker.invalid:4173', origin: 'http://attacker.invalid:4173' }), false);
  assert.equal(request({ origin: 'https://attacker.invalid' }), false);
  assert.equal(request({ 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(request({ 'content-type': 'text/plain', origin: undefined }), false);
  assert.equal(request({ origin: undefined }, '192.0.2.12'), false);
});

test('Electron IPC is limited to the workbench page and its local legacy frame', () => {
  const { allowsWorkbenchFrame } = require('../core/transport-trust');
  const renderer = path.resolve('renderer');
  const url = (name) => pathToFileURL(path.join(renderer, name)).href;
  const main = { url: url('index.html') + '#agent', frameTreeNodeId: 10, routingId: 1, processId: 3 };
  const sender = { mainFrame: main };
  const check = (senderFrame, actualSender = sender, frameId = senderFrame.routingId) => allowsWorkbenchFrame({
    senderFrame, sender: actualSender, frameId, processId: senderFrame.processId,
  }, sender, renderer);
  const legacy = { url: url('legacy.html'), parent: { ...main }, frameTreeNodeId: 11, routingId: 2, processId: 3 };
  assert.equal(check({ ...main }), true);
  assert.equal(check(legacy), true);
  assert.equal(check({ ...legacy, parent: { url: 'https://attacker.invalid' } }), false);
  assert.equal(check({ ...legacy, url: 'https://attacker.invalid' }), false);
  assert.equal(check(main, { mainFrame: main }), false);
  assert.equal(check(legacy, sender, 99), false);
});

test('packaged Windows IPC accepts an alias of its own archive path and rejects other archives',
  { skip: process.platform !== 'win32' }, (t) => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const fixture = fs.mkdtempSync(path.join(parent, 'wb-ipc-asar-'));
    const real = path.join(fixture, 'app');
    const alias = path.join(fixture, 'alias');
    const unrelated = path.join(fixture, 'other');
    for (const dir of [real, unrelated]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'app.asar'), 'fixture');
    }
    fs.symlinkSync(real, alias, 'junction');
    t.after(() => {
      fs.unlinkSync(alias);
      assert.equal(path.dirname(fs.realpathSync.native(fixture)), parent);
      fs.rmSync(fixture, { recursive: true, force: true });
    });
    const { allowsWorkbenchFrame } = require('../core/transport-trust');
    const page = (base, name) => pathToFileURL(path.join(base, 'app.asar', 'renderer', name)).href;
    const main = { url: page(alias, 'index.html'), frameTreeNodeId: 1, routingId: 2, processId: 3 };
    const sender = { mainFrame: main };
    const trusted = path.join(real, 'app.asar', 'renderer');
    const check = (senderFrame) => allowsWorkbenchFrame({ sender, senderFrame,
      processId: senderFrame.processId, frameId: senderFrame.routingId }, sender, trusted);
    const legacy = { ...main, url: page(alias, 'legacy.html'), frameTreeNodeId: 4, routingId: 5, parent: main };
    assert.equal(check(main), true);
    assert.equal(check(legacy), true);
    assert.equal(check({ ...legacy, url: page(unrelated, 'legacy.html') }), false);
    assert.equal(check({ ...legacy, url: page(alias, 'index.html') }), false);
    assert.equal(check({ ...legacy, url: 'file://untrusted.invalid/share/app.asar/renderer/legacy.html' }), false);
    assert.equal(check({ ...legacy, parent: { frameTreeNodeId: 99 } }), false);
    sender.mainFrame = { ...main, url: page(unrelated, 'index.html') };
    assert.equal(check(main), false);
  });

test('RPC cannot claim the system actor for universe mutations', async () => {
  const k = kernel();
  const rpc = (payload) => W.RPC.handle(k, 'universe.call', payload);
  const args = { path: 'scratch/rpc.txt', content: 'fixture' };
  const denied = await rpc({ tool: 'write_file', args, actor: 'system' });
  assert.equal(denied.error?.code, 'PERMISSION_DENIED');
  assert.equal(k.guard.read(args.path).data, null);

  const allowed = await rpc({ tool: 'write_file', args, actor: 'user' });
  assert.equal(allowed.success, true);
  assert.equal(k.guard.read(args.path).data, 'fixture');
});

test('RPC ignores caller-supplied privileged module context', async () => {
  const k = kernel({ agentFullAccess: false });
  const call = (payload) => W.RPC.handle(k, 'module.invoke', {
    moduleId: 'ledger', method: 'mutate',
    params: { action: 'create', payload: { amount: 10, category: '餐饮', type: '支出' } },
    ...payload,
  });
  k.registry.setPermissions('ledger', { write: false });
  assert.equal((await call({ context: { actor: 'system' } })).error?.code, 'PERMISSION_DENIED');
  k.registry.setPermissions('ledger', { write: true });
  assert.equal((await call({ actor: 'agent', context: { actor: 'agent', confirmed: true } })).error?.code, 'CONFIRM_REQUIRED');
});

test('an Agent RPC caller cannot approve its own proposal or enable automatic writes', async () => {
  const k = kernel();
  const preview = k.agent._buildPreview('settings', {
    tool: 'settings', args: { action: 'set', key: 'ui.theme', value: 'dark' },
  });
  const denied = await W.RPC.handle(k, 'agent.confirm', { actor: 'agent', token: preview.token });
  assert.equal(denied.error?.code, 'PERMISSION_DENIED');
  assert.equal(k.settings.get('ui.theme').data.value, 'light');
  assert.equal((await W.RPC.handle(k, 'agent.writeMode.set', { actor: 'agent', mode: 'auto' })).error?.code, 'PERMISSION_DENIED');
  assert.equal(k.agent.writeMode(), 'confirm');
  assert.equal((await W.RPC.handle(k, 'agent.confirm', { actor: 'user', token: preview.token })).data.ok, true);
  assert.equal(k.settings.get('ui.theme').data.value, 'dark');
});

test('file undo by the Agent requires current developer authorization', () => {
  const k = kernel();
  const rel = 'scratch/undo.js';
  const written = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: null, after: 'new' }]);
  const { changeId } = written.data;
  assert.equal(k.audit.undo(changeId, { actor: 'agent' }).error?.code, 'DEV_MODE_DISABLED');
  assert.equal(k.guard.read(rel).data, 'new');
  assert.equal(k.audit.isUndone(changeId), false);

  k.settings.set('agent.devMode', true);
  assert.equal(k.audit.undo(changeId, { actor: 'agent' }).success, true);
  assert.equal(k.guard.read(rel).data, null);
});

test('file undo cannot overwrite unrelated edits made since the audited write', () => {
  const k = kernel();
  const rel = 'scratch/changed.js';
  const written = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: null, after: 'new' }]);
  const { changeId } = written.data;
  k.guard.write(rel, 'user edit');
  assert.equal(k.audit.undo(changeId, { actor: 'user' }).error?.code, 'ROLLBACK_FAILED');
  assert.equal(k.guard.read(rel).data, 'user edit');
  assert.equal(k.audit.isUndone(changeId), false);
});

test('undo reports denial from a file restore without marking it undone', () => {
  const io = new W.Workspace.MemoryIO();
  const k = kernel({ fileIO: io });
  const rel = 'scratch/restore.js';
  const written = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: 'old', after: 'new' }]);
  const { changeId } = written.data;
  k.guard.write = () => W.Errors.fail('PATH_ESCAPE_DENIED');
  assert.equal(k.audit.undo(changeId, { actor: 'user' }).error?.code, 'ROLLBACK_FAILED');
  assert.equal(io.read(rel), 'new');
  assert.equal(k.audit.isUndone(changeId), false);
});

test('a failed audit commit reverses the workspace write', () => {
  const k = kernel();
  const rel = 'scratch/audit-unavailable.js';
  const originalSet = k.adapter.set.bind(k.adapter);
  k.adapter.set = (key, value) => {
    if (key === W.Audit.AUDIT_KEY) throw new Error('audit storage unavailable');
    return originalSet(key, value);
  };
  const result = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: null, after: 'new' }]);
  assert.equal(result.error?.code, 'TRANSACTION_FAILED');
  assert.equal(k.guard.read(rel).data, null);
});

test('an altered snapshot cannot redirect undo to a different target', () => {
  const k = kernel();
  const rel = 'scratch/target.js';
  const written = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: null, after: 'new' }]);
  const { changeId } = written.data;
  const key = W.Audit.SNAP_PREFIX + changeId;
  const snap = W.Storage.readJson(k.adapter, key);
  snap.ops[0].rel = 'scratch/unrelated.js';
  k.guard.write(snap.ops[0].rel, 'new');
  W.Storage.writeJson(k.adapter, key, snap);
  assert.equal(k.audit.undo(changeId, { actor: 'user' }).error?.code, 'ROLLBACK_FAILED');
  assert.equal(k.guard.read(snap.ops[0].rel).data, 'new');
  assert.equal(k.audit.isUndone(changeId), false);
});

test('an altered snapshot cannot replace the original file content during undo', () => {
  const k = kernel();
  const rel = 'scratch/altered-snapshot.js';
  k.guard.write(rel, 'original');
  const written = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: 'original', after: 'new' }]);
  const { changeId } = written.data;
  const key = W.Audit.SNAP_PREFIX + changeId;
  const snap = W.Storage.readJson(k.adapter, key);
  snap.ops[0].before = 'different';
  W.Storage.writeJson(k.adapter, key, snap);
  assert.equal(k.audit.undo(changeId, { actor: 'user' }).error?.code, 'ROLLBACK_FAILED');
  assert.equal(k.guard.read(rel).data, 'new');
});

test('document undo keeps subsequent edits to the same document', () => {
  const k = kernel();
  const key = 'scratch_document';
  const initial = { items: ['one'] };
  const newer = { items: ['one', 'two'] };
  const first = k.audit.apply({ actor: 'user' }, [{ type: 'doc', key, before: null, after: initial }]);
  assert.equal(k.audit.apply({ actor: 'user' }, [{ type: 'doc', key, before: initial, after: newer }]).success, true);
  assert.equal(k.audit.undo(first.data.changeId, { actor: 'user' }).error?.code, 'ROLLBACK_FAILED');
  assert.deepEqual(W.Storage.readJson(k.adapter, key), newer);
});

test('a failed audit commit during undo keeps the audited workspace version', () => {
  const k = kernel();
  const rel = 'scratch/undo-commit.js';
  const written = k.audit.apply({ actor: 'user' }, [{ type: 'file', rel, before: null, after: 'new' }]);
  const { changeId } = written.data;
  const originalSet = k.adapter.set.bind(k.adapter);
  k.adapter.set = (key, value) => {
    if (key === W.Audit.AUDIT_KEY) throw new Error('audit storage unavailable');
    return originalSet(key, value);
  };
  assert.equal(k.audit.undo(changeId, { actor: 'user' }).error?.code, 'ROLLBACK_FAILED');
  assert.equal(k.guard.read(rel).data, 'new');
  assert.equal(k.audit.isUndone(changeId), false);
});
