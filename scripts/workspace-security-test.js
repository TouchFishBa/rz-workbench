'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Workbench } = require('../core');
const { createKernel, WBCore } = require('../core/modules');

const workspace = path.resolve(__dirname, '..');
const { WorkspaceGuard } = WBCore.Workspace;

function expectDenied(result, code) {
  assert.equal(result.error?.code, code);
  assert.ok(result.error.message);
}

function fixture(t, parent) {
  const prefix = path.join(parent, 'wb-workspace-test-');
  const dir = fs.mkdtempSync(prefix);
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(parent));
    assert.ok(dir.startsWith(prefix));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function hostGuard(t, configure) {
  const dir = fixture(t, workspace);
  const host = Object.create(Workbench.prototype);
  if (configure) configure(host, dir);
  const io = host._workspaceFileIO();
  return { dir, rel: path.basename(dir), io, guard: new WorkspaceGuard({ root: workspace, io }) };
}

test('normalizes internal dot segments before protecting audit history', () => {
  const guard = new WorkspaceGuard();
  for (const name of ['././data/modules/universe_audit.json', 'DATA/./MODULES/UNIVERSE_SNAP_change.json',
    'data\\modules\\UNIVERSE_AUDIT.json', '%64ata/modules/universe_audit.json']) {
    expectDenied(guard.read(name), 'AUDIT_PROTECTED');
    expectDenied(guard.write(name, 'overwritten'), 'AUDIT_PROTECTED');
    expectDenied(guard.remove(name), 'AUDIT_PROTECTED');
  }
  assert.equal(guard.write('./src/./文档 文件.txt', 'example').success, true);
  assert.equal(guard.read('src/文档 文件.txt').data, 'example');
});

test('rejects Windows path syntax and traversal before using file IO', () => {
  const guard = new WorkspaceGuard();
  for (const name of ['data./modules/universe_audit.json', 'data /modules/universe_audit.json',
    'data/modules/universe_audit.json ', 'src/test.txt:stream', 'D:relative.txt', '\\rooted',
    '\\\\?\\C:\\test.txt', '%2e%2e/file.txt', 'src/%2e%2e\\file.txt', 'src/a//b',
    'src/AUX.txt', 'src/LPT¹.log', 'src/../file.txt', 'src/ .env']) {
    expectDenied(guard.read(name), 'PATH_ESCAPE_DENIED');
    expectDenied(guard.write(name, 'overwritten'), 'PATH_ESCAPE_DENIED');
  }
});

test('generic tools protect application state, Git metadata and local credentials', () => {
  const guard = new WorkspaceGuard();
  for (const name of ['data/modules/agent_llm_config.json', 'data/workbench.json', 'workbench.path.json',
    'sub/.GIT/config', '.omx/plans/internal.md', '.agents/skills/internal/SKILL.md', '.codex/config.toml',
    '.env', 'app/.env.production.local', 'certs/private.pem', '.npmrc', 'ssh/id_ed25519']) {
    expectDenied(guard.read(name), 'PERMISSION_DENIED');
    expectDenied(guard.write(name, 'overwritten'), 'PERMISSION_DENIED');
    expectDenied(guard.list(name), 'PERMISSION_DENIED');
    expectDenied(guard.exists(name), 'PERMISSION_DENIED');
  }
  assert.equal(guard.write('app/.env.example', 'KEY=example').success, true);
  assert.equal(guard.write('data/.gitkeep', '').success, true);
});

test('real host filters configured data and credentials from direct access and listings', (t) => {
  const { dir, rel, io, guard } = hostGuard(t, (host, base) => {
    host.dataFile = path.join(base, 'local', 'bench.json');
    host.modulesDir = path.join(base, 'private-modules');
    host._pendingDataDirs = new Set([path.join(base, 'pending')]);
  });
  for (const name of ['local/bench.json', 'local/bench.json.123.tmp', 'local/logs/activity.txt',
    'local/backups/settings.json', 'private-modules/agent_llm_config.json', 'pending/modules/universe_audit.json',
    'pending/workbench.json', 'src/.git/config', 'src/.env']) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'test-private');
    expectDenied(guard.read(`${rel}/${name}`), 'PERMISSION_DENIED');
    expectDenied(guard.remove(`${rel}/${name}`), 'PERMISSION_DENIED');
    assert.throws(() => io.write(`${rel}/${name}`, 'overwritten'), { code: 'PERMISSION_DENIED' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'test-private');
  }
  const normal = `${rel}/src/nested/notes.md`;
  const normal2 = `${rel}/local/project-notes.md`;
  assert.equal(guard.write(normal, 'first').success, true);
  assert.equal(guard.write(normal, 'second').success, true);
  assert.equal(guard.write(normal2, 'co-located source').success, true);
  assert.equal(guard.read(normal).data, 'second');
  assert.deepEqual(guard.list(rel).data.sort(), [normal2, normal]);
  assert.equal(guard.exists(normal).data, true);
  assert.equal(guard.remove(normal).data.removed, true);
  assert.equal(guard.read(normal).data, null);
  assert.equal(guard.remove(normal).data.removed, false);
});

test('real host rejects linked directories before opening even a missing child', (t) => {
  const { dir, rel, io, guard } = hostGuard(t);
  const outside = fixture(t, os.tmpdir());
  const visible = path.join(outside, 'visible.txt');
  fs.writeFileSync(visible, 'outside');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, path.join(dir, 'linked'), linkType);
  fs.mkdirSync(path.join(dir, 'ordinary'));
  fs.symlinkSync(path.join(dir, 'ordinary'), path.join(dir, 'inside-link'), linkType);
  fs.symlinkSync(path.join(outside, 'missing-dir'), path.join(dir, 'dangling'), linkType);

  const missing = `${rel}/linked/new-dir/new.txt`;
  assert.throws(() => io.write(missing, 'outside write'), { code: 'PATH_ESCAPE_DENIED' });
  assert.ok(!fs.existsSync(path.join(outside, 'new-dir')));
  expectDenied(guard.assertWritable(missing), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.read(`${rel}/linked/visible.txt`), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.remove(`${rel}/linked/visible.txt`), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.list(`${rel}/linked`), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.write(`${rel}/inside-link/file.txt`, 'inside write'), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.exists(`${rel}/dangling/missing.txt`), 'PATH_ESCAPE_DENIED');
  assert.deepEqual(guard.list(rel).data, []);
  assert.equal(fs.readFileSync(visible, 'utf8'), 'outside');
});

test('real host denies hard-linked aliases to private files', (t) => {
  const { dir, rel, guard } = hostGuard(t);
  const credential = path.join(dir, '.env');
  fs.writeFileSync(credential, 'private-test-value');
  fs.linkSync(credential, path.join(dir, 'notes.txt'));
  expectDenied(guard.read(`${rel}/notes.txt`), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.write(`${rel}/notes.txt`, 'overwritten'), 'PATH_ESCAPE_DENIED');
  expectDenied(guard.remove(`${rel}/notes.txt`), 'PATH_ESCAPE_DENIED');
  assert.deepEqual(guard.list(rel).data, []);
  assert.equal(fs.readFileSync(credential, 'utf8'), 'private-test-value');
});

test('failed real host writes preserve existing content and leave no partial file', (t) => {
  const { dir, rel, guard } = hostGuard(t);
  const file = path.join(dir, 'notes.txt');
  const writeFile = fs.writeFileSync;
  writeFile(file, 'original');
  fs.writeFileSync = (target) => {
    writeFile(target, 'partial');
    throw new Error('synthetic disk write failure');
  };
  try {
    const result = guard.write(`${rel}/notes.txt`, 'replacement');
    assert.match(result.error?.message, /synthetic disk write failure/);
    const create = guard.write(`${rel}/new.txt`, 'new content');
    assert.match(create.error?.message, /synthetic disk write failure/);
  } finally {
    fs.writeFileSync = writeFile;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(dir), ['notes.txt']);
});

test('real host aborts replacement if another writer edits the target in place', (t) => {
  const { dir, rel, guard } = hostGuard(t);
  const file = path.join(dir, 'notes.txt');
  const writeFile = fs.writeFileSync;
  writeFile(file, 'original');
  fs.writeFileSync = (target, ...args) => {
    writeFile(target, ...args);
    writeFile(file, 'edited externally');
  };
  try {
    expectDenied(guard.write(`${rel}/notes.txt`, 'replacement'), 'TRANSACTION_FAILED');
  } finally {
    fs.writeFileSync = writeFile;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited externally');
  assert.deepEqual(fs.readdirSync(dir), ['notes.txt']);
});

test('partial edits preserve external changes made before the write starts', async (t) => {
  const { dir, rel, io } = hostGuard(t);
  const file = path.join(dir, 'notes.txt');
  fs.writeFileSync(file, 'original\r\ntail');
  const kernel = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), fileIO: io, seedSamples: false });
  t.after(() => kernel.destroy());
  const write = io.write;
  io.write = (...args) => {
    fs.writeFileSync(file, 'original\r\nnew tail');
    return write(...args);
  };
  const result = await WBCore.RPC.handle(kernel, 'universe.call', {
    tool: 'edit_file', actor: 'user', args: { path: `${rel}/notes.txt`, oldText: 'original', newText: 'replacement' },
  });
  expectDenied(result, 'TRANSACTION_FAILED');
  assert.match(result.error.message, /写入前已变化/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\r\nnew tail');
  assert.deepEqual(fs.readdirSync(dir), ['notes.txt']);
});

test('real host only decodes valid UTF-8 and preserves its byte-order mark', async (t) => {
  const { dir, rel, io, guard } = hostGuard(t);
  const invalid = Buffer.from([0x61, 0xC3, 0x28]);
  const badFile = path.join(dir, 'notes.txt');
  fs.writeFileSync(badFile, invalid);
  expectDenied(guard.read(`${rel}/notes.txt`), 'VALIDATION_ERROR');
  const kernel = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), fileIO: io, seedSamples: false });
  t.after(() => kernel.destroy());
  for (const tool of ['write_file', 'edit_file', 'delete_file']) {
    const result = await WBCore.RPC.handle(kernel, 'universe.call', {
      tool, args: { path: `${rel}/notes.txt`, content: 'replacement' },
    });
    expectDenied(result, 'VALIDATION_ERROR');
  }
  assert.deepEqual(fs.readFileSync(badFile), invalid);

  const text = '\uFEFF原文\r\n';
  fs.writeFileSync(path.join(dir, 'README.extension'), text, 'utf8');
  assert.equal(guard.read(`${rel}/README.extension`).data, text);
});
