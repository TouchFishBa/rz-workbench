'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const windows = { skip: process.platform !== 'win32' };

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'my-ip-launcher-test-'));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    assert.equal(path.dirname(real), parent);
    assert.match(path.basename(real), /^my-ip-launcher-test-/);
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const area = path.join(dir, 'launcher');
  function packageAt(name, content) {
    const root = path.join(dir, name);
    fs.mkdirSync(path.join(root, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(root, 'LOCAL BENCH.exe'), 'MZ fixture');
    fs.writeFileSync(path.join(root, 'resources', 'app.asar'), content);
    return root;
  }
  return { dir, area, packageAt };
}

test('switches an approved version and preserves the previous data after failed startup', windows, async (t) => {
  const { inspectPackage, VersionLauncher } = require('../launcher/versions');
  const { dir, area, packageAt } = fixture(t);
  const seed = path.join(dir, 'seed');
  fs.mkdirSync(seed);
  fs.writeFileSync(path.join(seed, 'business.json'), 'initial');
  const rev1 = packageAt('v1', 'healthy baseline');
  const rev2 = packageAt('v2', 'healthy candidate');
  const bad = packageAt('v3', 'broken agent');
  const ready = [];
  const runtime = {
    async trial(slot) {
      const file = path.join(slot.dataDir, 'business.json');
      ready.push([slot.version, fs.readFileSync(file, 'utf8')]);
      fs.appendFileSync(file, ` -> ${slot.version}`);
      if (slot.version === '1.0.2') throw new Error('Agent 工具不可用');
      return { ui: true, rpc: true, tool: 'audit.verify' };
    },
    async start(slot) { return { version: slot.version, data: fs.readFileSync(path.join(slot.dataDir, 'business.json'), 'utf8') }; },
    async running() { return false; },
  };
  let launcher = new VersionLauncher(area, runtime);
  const enroll = (pkg, version, seedFrom) => launcher.activate(pkg, version, inspectPackage(pkg, version).candidateId, seedFrom);
  assert.equal((await enroll(rev1, '1.0.0', seed)).state, 'activated');
  const original = launcher.status().active;
  assert.equal((await enroll(rev2, '1.0.1')).state, 'activated');
  const current = launcher.status().active;
  assert.notEqual(current.slot, original.slot);
  const failed = await enroll(bad, '1.0.2');
  assert.equal(failed.state, 'rolled_back');
  assert.match(failed.detail, /Agent 工具不可用/);
  assert.deepEqual(failed.changes, [{ path: 'resources/app.asar', kind: 'modified' }]);
  assert.deepEqual(ready, [['1.0.0', 'initial'], ['1.0.1', 'initial -> 1.0.0'], ['1.0.2', 'initial -> 1.0.0 -> 1.0.1']]);
  assert.equal(fs.readFileSync(path.join(seed, 'business.json'), 'utf8'), 'initial');
  launcher = new VersionLauncher(area, runtime);
  assert.deepEqual(launcher.status().active, current);
  assert.equal(launcher.status().detail, failed.detail);
  assert.deepEqual(await launcher.start(), { version: '1.0.1', data: 'initial -> 1.0.0 -> 1.0.1' });
});

test('validates the approved package digest before execution and refuses an altered active package', windows, async (t) => {
  const { inspectPackage, VersionLauncher } = require('../launcher/versions');
  const { area, packageAt } = fixture(t);
  const pkg = packageAt('v1', 'initial');
  let count = 0;
  const launcher = new VersionLauncher(area, {
    async trial() { count++; return { ui: true, rpc: true, tool: 'audit.verify' }; },
    async start() { count++; },
    async running() { return false; },
  });
  const approved = inspectPackage(pkg, '1.0.0').candidateId;
  const binary = path.join(pkg, 'resources', 'app.asar');
  fs.writeFileSync(binary, 'tampered');
  await assert.rejects(launcher.activate(pkg, '1.0.0', approved), /摘要/);
  assert.equal(count, 0);
  assert.equal(launcher.status().active, null);
  fs.writeFileSync(binary, 'initial');
  const { active } = await launcher.activate(pkg, '1.0.0', approved);
  fs.writeFileSync(path.join(area, 'slots', active.slot, 'app', 'resources', 'app.asar'), 'tampered');
  await assert.rejects(launcher.start(), /摘要/);
  assert.equal(count, 1);
});

test('copies and remaps audit and engineering records for a new physical profile path', windows, async (t) => {
  const { inspectPackage, VersionLauncher } = require('../launcher/versions');
  const { area, packageAt } = fixture(t);
  const key = (p) => createHash('sha256').update(process.platform === 'win32' ? p.toLowerCase() : p).digest('hex');
  const launcher = new VersionLauncher(area, {
    async trial(slot) {
      const controls = path.join(slot.controlDir, key(path.join(slot.dataDir, 'modules')));
      const engineering = path.join(slot.controlDir, key(slot.appDir), 'engineering');
      if (slot.version === '1.0.0') {
        fs.mkdirSync(controls, { recursive: true });
        fs.mkdirSync(engineering, { recursive: true });
        fs.writeFileSync(path.join(controls, 'universe_audit.json'), 'audit');
        fs.writeFileSync(path.join(engineering, 'job_fixture.json'), 'task');
      } else {
        assert.equal(fs.readFileSync(path.join(controls, 'universe_audit.json'), 'utf8'), 'audit');
        assert.equal(fs.readFileSync(path.join(engineering, 'job_fixture.json'), 'utf8'), 'task');
      }
      return { ui: true, rpc: true, tool: 'audit.verify' };
    },
    async running() { return false; },
  });
  for (const version of ['1.0.0', '1.0.1']) {
    const pkg = packageAt(version, version);
    assert.equal((await launcher.activate(pkg, version, inspectPackage(pkg, version).candidateId)).state, 'activated');
  }
});

test('an in-progress launch excludes another launcher operation', windows, async (t) => {
  const { inspectPackage, VersionLauncher } = require('../launcher/versions');
  const { area, packageAt } = fixture(t);
  const pkg = packageAt('v1', 'initial');
  let started, finish;
  const didStart = new Promise((resolve) => { started = resolve; });
  const allowExit = new Promise((resolve) => { finish = resolve; });
  const runtime = { async trial() { started(); await allowExit; return { ui: true, rpc: true, tool: 'audit.verify' }; }, async running() { return false; } };
  const first = new VersionLauncher(area, runtime);
  const operation = first.activate(pkg, '1.0.0', inspectPackage(pkg, '1.0.0').candidateId);
  try {
    await didStart;
    assert.equal(first.status().state, 'testing');
    await assert.rejects(new VersionLauncher(area, runtime).start(), /正在使用/);
  } finally { finish(); await operation; }
  assert.equal(first.status().active.version, '1.0.0');
});

test('reopening after a launcher process stops mid-trial keeps the last working version', windows, async (t) => {
  const { inspectPackage, VersionLauncher } = require('../launcher/versions');
  const { area, packageAt } = fixture(t);
  const base = packageAt('baseline', 'known good');
  const candidate = packageAt('candidate', 'interrupted');
  const runtime = {
    async trial() { return { ui: true, rpc: true, tool: 'audit.verify' }; },
    async start(slot) { return slot.version; },
    async running() { return false; },
  };
  const launcher = new VersionLauncher(area, runtime);
  const { active } = await launcher.activate(base, '1.0.0', inspectPackage(base, '1.0.0').candidateId);
  const child = spawnSync(process.execPath, ['-e', `
    const { inspectPackage, VersionLauncher } = require(${JSON.stringify(require.resolve('../launcher/versions'))});
    const candidate = ${JSON.stringify(candidate)};
    const launcher = new VersionLauncher(${JSON.stringify(area)}, { async trial() { process.exit(43); } });
    launcher.activate(candidate, '1.0.1', inspectPackage(candidate, '1.0.1').candidateId)
      .catch((error) => { console.error(error); process.exitCode = 1; });
  `], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(child.status, 43, child.stderr);
  assert.equal(launcher.status().state, 'testing');
  assert.deepEqual(launcher.status().active, active);
  assert.equal(await new VersionLauncher(area, runtime).start(), '1.0.0');
  const reopened = launcher.status();
  assert.match(reopened.detail, /候选试运行中断/);
  assert.equal(reopened.state, 'rolled_back');
  assert.deepEqual(reopened.active, active);
});
