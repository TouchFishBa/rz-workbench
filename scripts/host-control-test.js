'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Workbench } = require('../core');
const { createKernel, WBCore: W } = require('../core/modules');

const workspace = path.resolve(__dirname, '..');

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'wb-host-control-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dataDir = path.join(dir, 'data');
  const controlRoot = path.join(dir, 'host');
  const modulesDir = path.join(dataDir, 'modules');
  return { dataDir, controlRoot, modulesDir, dataFile: path.join(dataDir, 'workbench.json') };
}

function start(t, options) {
  const wb = new Workbench(options);
  t.after(() => wb.shutdown());
  return wb;
}

test('host migrates legacy authorization, audit and recovery state and keeps the legacy files intact', async (t) => {
  const options = fixture(t);
  const legacy = new W.Storage.FsAdapter(options.modulesDir);
  const k = createKernel({ adapter: legacy, workspaceRoot: workspace });
  W.Storage.writeJson(legacy, 'workbench_settings', { 'agent.devMode': true, 'ui.fontSize': 'large' });
  k.agent.setWriteMode('auto');
  const oldChange = k.audit.apply({ actor: 'user' }, [{ type: 'doc', key: 'fixture', before: null, after: { saved: true } }]);
  assert.equal(oldChange.success, true);
  const oldCheckpoint = k.checkpoint.capture('old-message');
  const backups = path.join(options.dataDir, 'backups');
  fs.mkdirSync(backups);
  fs.writeFileSync(path.join(backups, 'settings-1.json'), JSON.stringify({ id: 'settings-1', at: 1, label: 'legacy' }));
  const oldAudit = legacy.get(W.Audit.AUDIT_KEY);

  const wb = start(t, options);
  assert.equal(wb.kernel.settings.get('agent.devMode').data.value, true);
  assert.equal(wb.kernel.agent.writeMode(), 'auto');
  assert.equal(wb.kernel.settings.get('ui.fontSize').data.value, 'large');
  assert.equal(wb.kernel.checkpoint.list().some((entry) => entry.id === oldCheckpoint), true);
  assert.equal(wb.kernel.settings.listSnapshots().data.items.some((entry) => entry.id === 'settings-1'), true);
  assert.ok(wb.kernel.settings.saveSnapshot('new backup').success);
  assert.deepEqual(fs.readdirSync(backups), ['settings-1.json']);
  assert.equal(wb.kernel.audit.verifyChain().success, true);
  assert.equal(wb.kernel.audit.undo(oldChange.data.changeId, { actor: 'user' }).success, true);
  assert.equal(legacy.get('fixture'), null);
  assert.equal(legacy.get(W.Audit.AUDIT_KEY), oldAudit, 'legacy audit file remains a backup');

  assert.equal(wb.kernel.settings.set('agent.devMode', false).success, true);
  wb.kernel.agent.setWriteMode('confirm');
  assert.equal(wb.kernel.checkpoint.rollbackTo(oldCheckpoint).success, true);
  assert.equal(wb.kernel.settings.get('agent.devMode').data.value, false);
  assert.equal(wb.kernel.agent.writeMode(), 'confirm');
  assert.ok(wb.kernel.audit.isUndone(oldChange.data.changeId));
  await wb.shutdown();

  const again = start(t, options);
  assert.equal(again.kernel.settings.get('agent.devMode').data.value, false);
  assert.equal(again.kernel.agent.writeMode(), 'confirm');
  assert.ok(again.kernel.audit.isUndone(oldChange.data.changeId));
  assert.equal(again.kernel.settings.listSnapshots().data.items.length, 2);
});

test('fresh host writes control state outside source and module storage, and rollback CLI uses it', async (t) => {
  const options = fixture(t);
  const wb = start(t, options);
  assert.ok(wb.kernel.settings.set('agent.devMode', true).success);
  wb.kernel.agent.setWriteMode('auto');
  const changed = wb.kernel.audit.apply({ actor: 'user' }, [{ type: 'doc', key: 'cli_fixture', before: null, after: { saved: true } }]);
  assert.ok(changed.success);
  wb.kernel.checkpoint.capture('new-message');

  const hostDir = wb.controlDir;
  assert.equal(path.dirname(hostDir), fs.realpathSync.native(options.controlRoot));
  const files = fs.readdirSync(hostDir);
  for (const name of ['agent_dev_mode', 'agent_write_mode', 'universe_audit', 'chat_ckpt_index']) {
    assert.ok(files.includes(`${name}.json`));
    assert.equal(fs.existsSync(path.join(options.modulesDir, `${name}.json`)), false);
  }
  assert.equal(wb.kernel.guard.read(path.join(hostDir, 'universe_audit.json')).error.code, 'PATH_ESCAPE_DENIED');
  assert.equal(wb.kernel.audit.apply({ actor: 'agent' }, [{
    type: 'doc', key: 'agent_dev_mode', before: null, after: { enabled: true },
  }]).error?.code, 'AUDIT_PROTECTED');
  await wb.shutdown();

  const env = { ...process.env, WORKBENCH_DATA_DIR: options.dataDir, WORKBENCH_CONTROL_DIR: options.controlRoot };
  const cli = (args) => spawnSync(process.execPath, [path.join(__dirname, 'rollback.js'), ...args], { env, encoding: 'utf8' });
  const verified = cli(['verify']);
  assert.equal(verified.status, 0, verified.stderr);
  const snapFile = path.join(hostDir, `${W.Audit.SNAP_PREFIX}${changed.data.changeId}.json`);
  const originalSnap = fs.readFileSync(snapFile, 'utf8');
  const altered = JSON.parse(originalSnap);
  altered.ops[0].before = { altered: true };
  fs.writeFileSync(snapFile, JSON.stringify(altered));
  assert.equal(cli(['undo', changed.data.changeId]).status, 1, 'CLI refuses an altered host snapshot');
  fs.writeFileSync(snapFile, originalSnap);
  const undone = cli(['undo', changed.data.changeId]);
  assert.equal(undone.status, 0, undone.stderr);
  assert.equal(fs.existsSync(path.join(options.modulesDir, 'cli_fixture.json')), false);
  const again = start(t, options);
  assert.ok(again.kernel.audit.isUndone(changed.data.changeId));
});

test('host rejects a control root inside the Agent workspace', (t) => {
  const options = fixture(t);
  const inside = path.join(workspace, path.basename(path.dirname(options.dataDir)), 'host');
  assert.throws(() => new Workbench({ ...options, controlRoot: inside }), /宿主控制.*工作区/);
  assert.equal(fs.existsSync(inside), false);
});

test('an interrupted migration leaves the old store intact and can be retried', (t) => {
  const options = fixture(t);
  const legacy = new W.Storage.FsAdapter(options.modulesDir);
  W.Storage.writeJson(legacy, 'workbench_settings', { 'agent.devMode': true });
  const badSnapshot = path.join(options.modulesDir, 'universe_snap_incomplete.json');
  fs.mkdirSync(badSnapshot);
  assert.throws(() => new Workbench(options), /宿主控制迁移需要普通文件/);
  assert.deepEqual(fs.readdirSync(options.controlRoot), []);
  assert.equal(W.Storage.readJson(legacy, 'workbench_settings')['agent.devMode'], true);
  fs.rmdirSync(badSnapshot);
  const wb = start(t, options);
  assert.equal(wb.kernel.settings.get('agent.devMode').data.value, true);
  assert.equal(wb.kernel.audit.verifyChain().success, true);
});
