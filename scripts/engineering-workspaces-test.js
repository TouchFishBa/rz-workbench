'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const enginePath = require.resolve('../core/engineering-workspaces');
const { EngineeringWorkspaces } = require(enginePath);

function fixture(t, storage = 'host/workspaces') {
  const workspace = fs.realpathSync.native(path.resolve(__dirname, '..'));
  const base = fs.mkdtempSync(path.join(workspace, 'wb-engineering-'));
  t.after(() => {
    const target = fs.realpathSync.native(base);
    assert.equal(target, base);
    assert.equal(path.dirname(target), workspace);
    fs.rmSync(target, { recursive: true });
  });
  const source = path.join(base, 'project');
  const root = path.join(base, storage);
  fs.mkdirSync(source);
  const protectedPaths = () => [path.join(source, 'runtime', 'state.json')];
  const workspaces = new EngineeringWorkspaces({ root, protectedPaths });
  return { base, source, root, protectedPaths, workspaces, id: randomUUID() };
}

function write(base, name, bytes) {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('Windows revisions can stage files under deeply nested managed storage', { skip: process.platform !== 'win32' }, (t) => {
  const { source, workspaces, id } = fixture(t, `control/${'a'.repeat(95)}/${'b'.repeat(95)}/workspaces`);
  write(source, 'app.txt', 'old');
  assert.ok(path.join(workspaces.root, id, '.stage-123456').length > 260);
  const capture = workspaces.capture(id, source);
  const change = workspaces.patch(id, { revision: capture.revision, changes: [{ path: 'app.txt', text: 'new', expectedSha256: hash('old') }] });
  assert.equal(change.revision, capture.revision + 1);
  assert.equal(workspaces.read(id, { path: 'app.txt' }).content, 'new');
});

test('applies verified changes to a plain folder and uses the previous applied revision for later writes', (t) => {
  const { source, workspaces, id } = fixture(t);
  write(source, 'edit.txt', 'old');
  write(source, 'remove.bin', Buffer.from([0, 80, 255]));
  const { revision } = workspaces.capture(id, source);
  const v2 = workspaces.patch(id, { revision, changes: [
    { path: 'edit.txt', expectedSha256: hash('old'), text: 'new' },
    { path: 'remove.bin', expectedSha256: hash(Buffer.from([0, 80, 255])), delete: true },
    { path: 'nested/deep/photo.bin', expectedSha256: null, contentBase64: 'AP8=' },
  ] }).revision;
  const plan = workspaces.planApplication(id, v2, 1);
  assert.deepEqual(plan.conflicts, []);
  const apply = workspaces.applicationWriter(id, plan);
  for (const step of plan.steps) apply(step);
  assert.equal(fs.readFileSync(path.join(source, 'edit.txt'), 'utf8'), 'new');
  assert.equal(fs.existsSync(path.join(source, 'remove.bin')), false);
  assert.deepEqual(fs.readFileSync(path.join(source, 'nested/deep/photo.bin')), Buffer.from([0, 255]));
  const v3 = workspaces.patch(id, { revision: v2, changes: [
    { path: 'edit.txt', expectedSha256: hash('new'), text: 'later' },
  ] }).revision;
  const later = workspaces.planApplication(id, v3, v2);
  assert.deepEqual(later.conflicts, []);
  assert.equal(later.steps.length, 1);
  workspaces.applicationWriter(id, later)(later.steps[0]);
  assert.equal(fs.readFileSync(path.join(source, 'edit.txt'), 'utf8'), 'later');
});

test('preflights shape changes, preserves unrelated additions, and reverses a partly applied plan', (t) => {
  const { source, workspaces, id } = fixture(t);
  write(source, 'to-dir', 'previous file');
  write(source, 'to-file/old/one.txt', 'previous folder content');
  const { revision } = workspaces.capture(id, source);
  const next = workspaces.patch(id, { revision, changes: [
    { path: 'to-dir', expectedSha256: hash('previous file'), delete: true },
    { path: 'to-dir/child.txt', expectedSha256: null, text: 'new folder content' },
    { path: 'to-file/old/one.txt', expectedSha256: hash('previous folder content'), delete: true },
    { path: 'to-file', expectedSha256: null, text: 'new file' },
  ] }).revision;
  const stray = write(source, 'to-file/untracked', 'user edit');
  assert.deepEqual(workspaces.planApplication(id, next, 1).conflicts.map(({ path }) => path), ['to-file']);
  assert.equal(fs.readFileSync(stray, 'utf8'), 'user edit');
  fs.unlinkSync(stray);
  const plan = workspaces.planApplication(id, next, 1);
  assert.deepEqual(plan.conflicts, []);
  const apply = workspaces.applicationWriter(id, plan);
  for (const step of plan.steps) apply(step);
  assert.equal(fs.readFileSync(path.join(source, 'to-file'), 'utf8'), 'new file');
  assert.equal(fs.readFileSync(path.join(source, 'to-dir/child.txt'), 'utf8'), 'new folder content');
  for (const step of [...plan.steps].reverse()) apply(step, { reverse: true });
  assert.equal(fs.readFileSync(path.join(source, 'to-dir'), 'utf8'), 'previous file');
  assert.equal(fs.readFileSync(path.join(source, 'to-file/old/one.txt'), 'utf8'), 'previous folder content');
});

test('snapshots a plain folder byte-for-byte and reopens the independent candidate after restart', (t) => {
  const { source, root, protectedPaths, workspaces, id } = fixture(t);
  const baselineText = '\uFEFFfirst\r\nneedLE here\r\nlast';
  const binary = Buffer.from([0x00, 0x81, 0xff]);
  const plain = write(source, 'src/page.txt', baselineText);
  write(source, 'data/resource.bin', binary);
  write(source, 'runtime/keep.txt', 'public');
  for (const name of ['.git/config', 'node_modules/pkg/file.js', 'dist/packed.bin', '.codex/config', '.env.local',
    'config/access.pem', 'runtime/state.json', 'runtime/state.json.42.tmp']) write(source, name, 'excluded');

  assert.equal(workspaces.info(id), null);
  const captured = workspaces.capture(id, source);
  assert.equal(captured.sourceDir, source);
  assert.equal(captured.fileCount, 3);
  assert.equal(workspaces.read(id, { path: 'src/page.txt' }).content, baselineText);
  const window = workspaces.read(id, { path: 'src/page.txt', startLine: 2, lineCount: 1 });
  assert.equal(window.content, 'needLE here\r\n');
  assert.deepEqual([window.startLine, window.endLine, window.totalLines], [2, 2, 3]);
  assert.deepEqual(workspaces.search(id, { query: 'needle', prefix: 'src/' }).items,
    [{ path: 'src/page.txt', line: 2, text: 'needLE here' }]);
  assert.deepEqual(workspaces.list(id).items.map((file) => file.path), ['data/resource.bin', 'runtime/keep.txt', 'src/page.txt']);
  assert.throws(() => workspaces.read(id, { path: 'data/resource.bin' }), { code: 'VALIDATION_ERROR' });

  const replacement = Buffer.from([0xff, 0x00, 0x15]);
  const changed = workspaces.patch(id, { revision: captured.revision, changes: [
    { path: 'src/page.txt', expectedSha256: hash(baselineText), text: 'edited\r\n' },
    { path: 'data/resource.bin', expectedSha256: hash(binary), delete: true },
    { path: 'src/icon.bin', expectedSha256: null, contentBase64: replacement.toString('base64') },
  ] });
  assert.equal(changed.revision, captured.revision + 1);
  assert.equal(fs.readFileSync(plain, 'utf8'), baselineText);
  assert.equal(fs.existsSync(path.join(source, 'src', 'icon.bin')), false);
  assert.deepEqual(fs.readFileSync(path.join(source, 'data', 'resource.bin')), binary);

  const reopened = new EngineeringWorkspaces({ root, protectedPaths });
  assert.equal(reopened.info(id).revision, changed.revision);
  assert.equal(reopened.read(id, { path: 'src/page.txt' }).content, '\uFEFFedited\r\n');
  assert.deepEqual(reopened.diff(id).items.map(({ path, kind, conflict, afterSha256 }) => ({ path, kind, conflict, afterSha256 })), [
    { path: 'data/resource.bin', kind: 'deleted', conflict: false, afterSha256: null },
    { path: 'src/icon.bin', kind: 'added', conflict: false, afterSha256: hash(replacement) },
    { path: 'src/page.txt', kind: 'modified', conflict: false, afterSha256: hash('\uFEFFedited\r\n') },
  ]);
  assert.deepEqual(reopened.diff(id, { prefix: 'src/' }).items.map((file) => file.path), ['src/icon.bin', 'src/page.txt']);

  fs.writeFileSync(plain, 'live edit');
  write(source, 'src/icon.bin', 'live addition');
  assert.deepEqual(reopened.diff(id).items.map(({ conflict }) => conflict), [false, true, true]);
  const bundled = reopened.bundle(id);
  assert.equal(bundled.baselineId, captured.baselineId);
  assert.deepEqual(Buffer.from(bundled.files.find((item) => item.path === 'data/resource.bin').contentBase64, 'base64'), binary);
  assert.equal(Buffer.from(bundled.files.find((item) => item.path === 'src/page.txt').contentBase64, 'base64').toString('utf8'), baselineText);
  assert.equal(bundled.files.some((item) => item.path === 'src/icon.bin'), false);
  assert.throws(() => reopened.capture(id, source), { code: 'DUPLICATE' });
});

test('accepts a differently cased Windows absolute folder and saves its canonical spelling', { skip: process.platform !== 'win32' }, (t) => {
  const { base, source, workspaces, id } = fixture(t);
  write(source, 'plain.txt', 'public');
  const userInput = path.join(base, path.basename(source).toUpperCase());
  assert.notEqual(userInput, source);
  assert.equal(workspaces.capture(id, userInput).sourceDir, source);
});

test('the host can store snapshots in a private directory and a missing protected file stays excluded', (t) => {
  const { source, workspaces, id } = fixture(t, 'host/.codex/workspaces');
  const privateFile = write(source, 'runtime/state.json', 'private');
  write(source, 'ordinary.txt', 'baseline');
  const { revision, fileCount } = workspaces.capture(id, source);
  assert.equal(fileCount, 1);
  workspaces.patch(id, { revision, changes: [{ path: 'ordinary.txt', expectedSha256: hash('baseline'), text: 'candidate' }] });
  fs.unlinkSync(privateFile);
  fs.rmdirSync(path.dirname(privateFile));
  write(source, 'runtime', 'new public file');
  assert.equal(workspaces.diff(id).items[0].conflict, false);
});

test('patch checks the entire batch and revision before publishing any changes', (t) => {
  const { source, workspaces, id } = fixture(t);
  write(source, 'folder/original.txt', 'first');
  const { revision } = workspaces.capture(id, source);
  const add = { path: 'added.txt', expectedSha256: null, text: 'candidate' };
  const existing = { path: 'folder/original.txt', expectedSha256: hash('first'), text: 'second' };
  assert.throws(() => workspaces.patch(id, { revision, changes: [add, { ...existing, expectedSha256: hash('wrong') }] }),
    { code: 'CONFLICT' });
  assert.throws(() => workspaces.patch(id, { revision, changes: [add, { ...add, path: 'ADDED.txt' }] }),
    { code: 'INVALID_PARAMS' });
  assert.throws(() => workspaces.patch(id, { revision, changes: [add, { ...add, path: 'added.txt/child' }] }));
  assert.throws(() => workspaces.patch(id, { revision, changes: [{ ...add, text: undefined, contentBase64: 'invalid=' }] }),
    { code: 'INVALID_PARAMS' });
  assert.throws(() => workspaces.patch(id, { revision, changes: [{ ...add, path: 'FOLDER/new.txt' }] }));
  assert.equal(workspaces.info(id).revision, revision);
  assert.deepEqual(workspaces.diff(id).items, []);
  workspaces.patch(id, { revision, changes: [existing, add] });
  assert.throws(() => workspaces.patch(id, { revision, changes: [existing, add] }), { code: 'CONFLICT' });
  assert.equal(workspaces.read(id, { path: 'folder/original.txt' }).content, 'second');
});

test('rejects unsafe folders and lexical or Windows aliases', (t) => {
  const { base, source, root, workspaces, id } = fixture(t);
  assert.throws(() => workspaces.capture(id, path.parse(source).root), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => workspaces.capture(id, 'relative'), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => workspaces.capture(id, `${source}${path.sep}..${path.sep}project`), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => workspaces.capture('../bad', source), { code: 'INVALID_PARAMS' });
  assert.throws(() => new EngineeringWorkspaces({ root: path.join(source, 'staging') }).capture(id, source), { code: 'PERMISSION_DENIED' });
  assert.equal(fs.existsSync(path.join(source, 'staging')), false);
  assert.throws(() => new EngineeringWorkspaces({ root, protectedPaths: () => [base] }).capture(id, source), { code: 'PERMISSION_DENIED' });

  write(source, 'ok.txt', 'public');
  const { revision } = workspaces.capture(id, source);
  for (const name of ['../out', './ok.txt', 'dir/../ok.txt', 'dir//ok.txt', 'dir\\ok.txt', 'dir/%2e%2e/out',
    '.env', 'nested/.aws/key', 'runtime/state.json', 'runtime/state.json.2.tmp', 'node_modules/pkg/file',
    'dist/chunk', 'DIR~1/file', 'ok.txt:stream', 'ok.txt.', 'NUL.txt', 'a. /b']) {
    assert.throws(() => workspaces.patch(id, { revision, changes: [{ path: name, expectedSha256: null, text: 'refused' }] }), name);
  }
});

test('refuses a linked folder at selection or traversal', (t) => {
  const { base, source, workspaces, id } = fixture(t);
  const external = write(base, 'elsewhere/private.txt', 'out of scope');
  const link = path.join(source, 'redirect');
  try { fs.symlinkSync(path.dirname(external), link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (err) { if (err.code === 'EPERM') return t.skip('sandbox blocks link fixtures'); throw err; }
  assert.throws(() => workspaces.capture(id, link), { code: 'PATH_ESCAPE_DENIED' });
  assert.throws(() => workspaces.capture(id, source), { code: 'PATH_ESCAPE_DENIED' });
  assert.equal(workspaces.info(id), null);
});

test('refuses hard links in a capture and marks a newly hard linked original as conflicting', (t) => {
  const { base, source, workspaces, id } = fixture(t);
  const external = write(base, 'elsewhere/private.txt', 'out of scope');
  const linked = path.join(source, 'example.txt');
  try { fs.linkSync(external, linked); }
  catch (err) { if (err.code === 'EPERM') return t.skip('sandbox blocks link fixtures'); throw err; }
  assert.throws(() => workspaces.capture(id, source), { code: 'PATH_ESCAPE_DENIED' });
  assert.equal(workspaces.info(id), null);
  fs.unlinkSync(linked);
  write(source, 'example.txt', 'public');
  const { revision } = workspaces.capture(id, source);
  workspaces.patch(id, { revision, changes: [{ path: 'example.txt', expectedSha256: hash('public'), text: 'candidate' }] });
  fs.unlinkSync(linked);
  fs.linkSync(external, linked);
  assert.equal(workspaces.diff(id).items[0].conflict, true);
  assert.equal(fs.readFileSync(external, 'utf8'), 'out of scope');
});

test('rejects a snapshot exceeding the byte limit and bounds text results', (t) => {
  const { source, workspaces, id } = fixture(t);
  const oversize = write(source, 'large.bin', '');
  fs.truncateSync(oversize, 64 * 1024 * 1024);
  assert.throws(() => workspaces.capture(id, source), { code: 'VALIDATION_ERROR' });
  assert.equal(workspaces.info(id), null);
  fs.unlinkSync(oversize);
  write(source, 'many.txt', 'x'.repeat(8192) + ' needle\n' + 'needle\n'.repeat(1000));
  workspaces.capture(id, source);
  const search = workspaces.search(id, { query: 'needle' });
  assert.equal(search.truncated, true);
  assert.ok(search.items[0].text.length < 1000);
  assert.match(search.items[0].text, /needle/);
  assert.throws(() => workspaces.read(id, { path: 'many.txt', lineCount: 0 }), { code: 'INVALID_PARAMS' });
});

test('paginates flat file lists, search matches, and changes beyond the first 100 results', (t) => {
  const { source, workspaces, id } = fixture(t);
  const { revision } = workspaces.capture(id, source);
  const changes = Array.from({ length: 102 }, (_, index) => ({
    path: `file-${String(index).padStart(3, '0')}.txt`, expectedSha256: null, text: 'query term',
  }));
  const firstBatch = workspaces.patch(id, { revision, changes: changes.slice(0, 60) });
  workspaces.patch(id, { revision: firstBatch.revision, changes: changes.slice(60) });
  const checks = [
    (offset) => workspaces.list(id, { offset }),
    (offset) => workspaces.search(id, { offset, query: 'query' }),
    (offset) => workspaces.diff(id, { offset }),
  ];
  for (const run of checks) {
    const first = run(0);
    assert.equal(first.items.length, 100);
    assert.equal(first.truncated, true);
    assert.equal(first.nextOffset, 100);
    const last = run(first.nextOffset);
    assert.deepEqual(last.items.map((item) => item.path), ['file-100.txt', 'file-101.txt']);
    assert.equal(last.truncated, false);
    assert.equal(last.nextOffset, null);
    assert.deepEqual(run(102).items, []);
    assert.throws(() => run(-1), { code: 'INVALID_PARAMS' });
  }
});

test('two processes patching the same revision publish exactly one batch', async (t) => {
  const { root, source, workspaces, id } = fixture(t);
  const { revision } = workspaces.capture(id, source);
  const code = `const { EngineeringWorkspaces } = require(process.argv[1]);
    const [root, id, revision, name] = process.argv.slice(2);
    try {
      new EngineeringWorkspaces({root}).patch(id, { revision: Number(revision), changes: [{ path: name, expectedSha256: null, text: name }] });
      process.stdout.write('ok');
    } catch (err) { process.stdout.write(err.code || String(err)); }`;
  const patchFromProcess = (name) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code, enginePath, root, id, String(revision), name], { windowsHide: true });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.on('error', reject);
    child.on('close', (status) => status === 0 ? resolve(output) : reject(new Error(`子进程退出码 ${status}`)));
  });
  assert.deepEqual((await Promise.all([patchFromProcess('one'), patchFromProcess('two')])).sort(), ['CONFLICT', 'ok']);
  assert.equal(workspaces.info(id).revision, revision + 1);
  assert.equal(workspaces.list(id).items.length, 1);
});
