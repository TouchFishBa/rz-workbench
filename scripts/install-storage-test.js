'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');

test('Windows uses the requested D drive for the default host storage when available', { skip: process.platform !== 'win32' || !fs.existsSync('D:\\') }, () => {
  const { defaultHostRoot } = require('../core/control-storage');
  assert.equal(defaultHostRoot(), 'D:\\My-IP-Host-Control');
});

test('the installer helper preserves old data and purges only the selected installation', { skip: process.platform !== 'win32' }, (t) => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(parent, 'my-ip-install-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(temp)), parent);
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const { ensureInstallationDirectory, installationDirectory } = require('../core/control-storage');
  const base = path.join(temp, 'store');
  const install = path.join(temp, 'LOCAL BENCH');
  const otherInstall = path.join(temp, 'Other install');
  const profile = installationDirectory(install, base);
  const other = installationDirectory(otherInstall, base);
  const unowned = installationDirectory(path.join(temp, 'Unowned install'), base);
  fs.mkdirSync(unowned, { recursive: true });
  fs.writeFileSync(path.join(unowned, 'user.txt'), 'keep');
  assert.throws(() => ensureInstallationDirectory(unowned), /安装版存储.*归属/);
  assert.equal(fs.readFileSync(path.join(unowned, 'user.txt'), 'utf8'), 'keep');
  const helper = (action, target = install, source) => spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'build', 'install-storage.ps1'),
    '-Action', action, '-InstallDir', target, '-StorageRoot', base,
    ...(source ? ['-PreviousInstallDir', source] : []),
  ], { encoding: 'utf8', windowsHide: true });

  const old = path.join(install, 'data', 'modules');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'fixture.json'), 'legacy');
  fs.writeFileSync(path.join(install, 'workbench.path.json'), '{}');
  const preserved = helper('Preserve');
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.equal(fs.readFileSync(path.join(profile, 'data', 'modules', 'fixture.json'), 'utf8'), 'legacy');
  assert.equal(fs.readFileSync(path.join(profile, 'workbench.path.json'), 'utf8'), '{}');
  fs.writeFileSync(path.join(profile, 'data', 'modules', 'fixture.json'), 'current');
  assert.equal(helper('Preserve').status, 0);
  assert.equal(fs.readFileSync(path.join(profile, 'data', 'modules', 'fixture.json'), 'utf8'), 'current');

  const relocated = path.join(temp, 'Relocated LOCAL BENCH');
  const relocatedProfile = installationDirectory(relocated, base);
  const moved = helper('Relocate', relocated, install);
  assert.equal(moved.status, 0, moved.stderr);
  const copied = path.join(relocatedProfile, 'data', 'modules', 'fixture.json');
  assert.equal(fs.readFileSync(copied, 'utf8'), 'current');
  assert.equal(fs.readFileSync(path.join(relocatedProfile, 'workbench.path.json'), 'utf8'), '{}');
  fs.writeFileSync(copied, 'already saved in the destination');
  assert.equal(helper('Relocate', relocated, install).status, 0);
  assert.equal(fs.readFileSync(copied, 'utf8'), 'already saved in the destination');

  fs.mkdirSync(path.join(otherInstall, 'data'), { recursive: true });
  assert.equal(helper('Preserve', otherInstall).status, 0);
  fs.writeFileSync(path.join(base, 'unrelated.txt'), 'keep');
  const protectedDir = path.join(temp, 'keep');
  fs.mkdirSync(protectedDir);
  const junction = path.join(profile, 'linked');
  fs.symlinkSync(protectedDir, junction, 'junction');
  try {
    assert.notEqual(helper('Purge').status, 0, 'purge refuses a reparse point');
    assert.ok(fs.existsSync(protectedDir));
  } finally { fs.unlinkSync(junction); }
  const purged = helper('Purge');
  assert.equal(purged.status, 0, purged.stderr);
  assert.equal(fs.existsSync(profile), false);
  assert.ok(fs.existsSync(relocatedProfile));
  assert.ok(fs.existsSync(other));
  assert.ok(fs.existsSync(path.join(base, 'unrelated.txt')));
  assert.ok(fs.existsSync(path.join(old, 'fixture.json')));
});
