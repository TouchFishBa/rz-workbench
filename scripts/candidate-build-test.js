'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { test } = require('node:test');
const { LocalCandidateChecks } = require('../core/local-candidate-checks');
const { Workbench } = require('../core');

const windows = { skip: process.platform !== 'win32', timeout: 180000 };
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function archive() {
  const files = { 'package/package.json': '{"name":"fixture-dep","version":"1.0.0","main":"index.js","scripts":{"install":"node poison.cjs"}}',
    'package/index.js': 'module.exports = 41;', 'package/poison.cjs': "require('node:fs').writeFileSync('install-ran','bad');" };
  const blocks = [];
  const octal = (buffer, offset, length, value) => buffer.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
  for (const [name, value] of Object.entries(files)) {
    const bytes = Buffer.from(value);
    const header = Buffer.alloc(512);
    header.write(name, 0, 'ascii');
    octal(header, 100, 8, 0o644);
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    octal(header, 124, 12, bytes.length);
    octal(header, 136, 12, 0);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\x0000', 257, 'ascii');
    octal(header, 148, 8, header.reduce((sum, n) => sum + n, 0));
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'my-ip-build-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const tar = archive();
  const digest = createHash('sha512').update(tar).digest();
  const integrity = `sha512-${digest.toString('base64')}`;
  const hex = digest.toString('hex');
  const cache = path.join(root, 'cache');
  const tarFile = path.join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  fs.mkdirSync(path.dirname(tarFile), { recursive: true });
  fs.writeFileSync(tarFile, tar);
  const packageJson = { name: 'candidate-build-fixture', version: '1.0.0', dependencies: { 'fixture-dep': '1.0.0' },
    scripts: { prebuild: 'node -e "process.exit(9)"', build: 'node build.cjs', postbuild: 'node -e "process.exit(9)"' } };
  const lock = { name: packageJson.name, version: '1.0.0', lockfileVersion: 3, packages: {
    '': { name: packageJson.name, version: '1.0.0', dependencies: packageJson.dependencies },
    'node_modules/fixture-dep': { version: '1.0.0', resolved: 'https://registry.npmjs.org/fixture-dep/-/fixture-dep-1.0.0.tgz', integrity, hasInstallScript: true },
  } };
  const build = `const fs=require('node:fs'); const value=require('fixture-dep');
    if(fs.existsSync('node_modules/fixture-dep/install-ran')) process.exit(8);
    fs.mkdirSync('dist'); fs.writeFileSync('dist/value.txt', String(value+1));`;
  const files = { 'package.json': JSON.stringify(packageJson), 'package-lock.json': JSON.stringify(lock), 'build.cjs': build };
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(source, name), value);
  return { root, source, cache, tarFile, packageJson, lock, files };
}

function candidate(contents) {
  const files = Object.entries(contents).map(([name, text]) => ({ path: name, bytes: Buffer.from(text), sha256: sha256(text) }));
  return { revision: 1, candidateId: sha256(JSON.stringify(files.map((file) => file.sha256))), files };
}

test('the build lock accepts registry digests and rejects linked, Git or unhashed dependencies', (t) => {
  const { files, lock } = setup(t);
  const { buildInputs } = require('../core/npm-build');
  assert.equal(buildInputs(candidate(files)).digests.length, 1);
  const scoped = lock.packages['node_modules/fixture-dep'];
  const packages = { '': lock.packages[''], 'node_modules/@node_modules/fixture-dep': {
    ...scoped, resolved: 'https://registry.npmjs.org/@node_modules/fixture-dep/-/fixture-dep-1.0.0.tgz',
  } };
  assert.equal(buildInputs(candidate({ ...files, 'package-lock.json': JSON.stringify({ ...lock, packages }) })).digests.length, 1);
  for (const name of ['node_modules/.', 'node_modules/..', 'node_modules/@scope/..', 'node_modules/aux']) {
    assert.throws(() => buildInputs(candidate({ ...files, 'package-lock.json': JSON.stringify({ ...lock, packages: { '': lock.packages[''], [name]: scoped } }) })), { code: 'INVALID_PARAMS' });
  }
  for (const change of [{ resolved: 'file:../outside' }, { resolved: 'git+https://example.com/p.git' }, { integrity: undefined }, { link: true }]) {
    const packages = { ...lock.packages, 'node_modules/fixture-dep': { ...lock.packages['node_modules/fixture-dep'], ...change } };
    assert.throws(() => buildInputs(candidate({ ...files, 'package-lock.json': JSON.stringify({ ...lock, packages }) })), { code: 'INVALID_PARAMS' });
  }
});

test('the current My-IP lock and npm registry aliases pass validation without accepting alternate sources', (t) => {
  const { buildInputs } = require('../core/npm-build');
  const project = ['package.json', 'package-lock.json'].map((name) => ({
    path: name, bytes: fs.readFileSync(path.join(__dirname, '..', name)),
  }));
  assert.ok(buildInputs({ files: project }, 'check').digests.length > 0);

  const { files, packageJson, lock } = setup(t);
  const pinned = lock.packages['node_modules/fixture-dep'];
  const withAlias = (spec) => candidate({ ...files,
    'package.json': JSON.stringify({ ...packageJson, dependencies: { alias: spec } }),
    'package-lock.json': JSON.stringify({ ...lock, packages: {
      '': { ...lock.packages[''], dependencies: { alias: spec } },
      'node_modules/alias': { ...pinned, name: 'fixture-dep' },
    } }),
  });
  assert.equal(buildInputs(withAlias('npm:fixture-dep@^1.0.0')).digests.length, 1);
  assert.equal(buildInputs(withAlias('npm:@scope/fixture-dep')).digests.length, 1);
  for (const spec of ['npm:../fixture-dep', 'npm:@scope/..', 'npm:fixture-dep@file:../local',
    'npm:fixture-dep@https://example.com/p.tgz', 'npm:npm:fixture-dep', 'npm:fixture-dep@',
    '.fixture-dep', 'npm:fixture-dep@.fixture-dep']) {
    assert.throws(() => buildInputs(withAlias(spec)), { code: 'INVALID_PARAMS' });
  }
});

test('Windows installs from a pinned cache and builds only the disposable candidate', windows, async (t) => {
  const { root, source, cache, files, tarFile } = setup(t);
  const runs = path.join(root, 'runs');
  const runner = new LocalCandidateChecks({ root: runs, env: { ...process.env, WORKBENCH_LOCAL_NPM_CACHE: cache } });
  const success = await runner.runBuild(candidate(files), { sourceDir: source, outputDir: 'dist' });
  assert.deepEqual([success.state, success.installExitCode, success.buildExitCode], ['passed', 0, 0], success.detail || JSON.stringify(success.logs));
  assert.deepEqual(success.artifacts, [{ path: 'value.txt', bytes: 2, sha256: sha256('42') }]);
  const failed = await runner.runBuild(candidate({ ...files, 'build.cjs': 'process.exit(7);' }), { sourceDir: source, outputDir: 'dist' });
  assert.deepEqual([failed.state, failed.installExitCode, failed.buildExitCode], ['failed', 0, 7], failed.detail);
  const withoutScript = { ...files, 'package.json': JSON.stringify({ ...JSON.parse(files['package.json']), scripts: { build: 'exit 99' } }) };
  const install = await runner.runBuild(candidate(withoutScript), { sourceDir: source, installOnly: true });
  assert.deepEqual([install.state, install.installExitCode, install.buildExitCode], ['passed', 0, null], install.detail);
  assert.equal(install.installOnly, true);
  assert.equal(install.artifactCount, undefined);
  assert.equal(install.logs.some((log) => log.phase === 'build'), false);
  await assert.rejects(runner.runBuild(candidate({ ...files, 'build.cjs': '', 'existing/stale.js': 'old' }), { sourceDir: source, outputDir: 'existing' }), { code: 'INVALID_PARAMS' });
  assert.equal(fs.existsSync(path.join(source, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(source, 'dist')), false);
  assert.equal(fs.readFileSync(path.join(source, 'package-lock.json'), 'utf8'), files['package-lock.json']);
  assert.equal(fs.existsSync(runs), false, 'build uses a separate short temporary location');
  fs.writeFileSync(tarFile, 'corrupt');
  const unavailable = await runner.runBuild(candidate(files), { sourceDir: source, outputDir: 'dist' });
  assert.equal(unavailable.state, 'skipped');
  assert.match(unavailable.detail, /缓存/);
});

test('Workbench build is user-scoped and records the candidate and artifact digests', windows, async (t) => {
  const { root, source, cache } = setup(t);
  const previous = process.env.WORKBENCH_LOCAL_NPM_CACHE;
  process.env.WORKBENCH_LOCAL_NPM_CACHE = cache;
  const host = new Workbench({ dataFile: path.join(root, 'data', 'workbench.json'), controlRoot: path.join(root, 'control'), engineeringRunner: null });
  try {
    const task = await host.rpc('engineering.create', { folder: source, goal: '构建测试项目', acceptance: '输出文件摘要' });
    assert.ok(task.success, task.error?.message);
    const { id, workspace } = task.data;
    const input = { id, revision: workspace.revision, outputDir: 'dist' };
    assert.equal((await host.rpc('engineering.workspace.build', { ...input, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
    const result = await host.rpc('engineering.workspace.build', input);
    assert.ok(result.success, result.error?.message);
    assert.equal(result.data.state, 'passed', result.data.detail || JSON.stringify(result.data.logs));
    const stored = (await host.rpc('engineering.workspace.checkResult', { id })).data;
    assert.equal(stored.kind, 'build');
    assert.equal(stored.candidateId, result.data.candidateId);
    assert.deepEqual(stored.artifacts, result.data.artifacts);
    const install = await host.rpc('engineering.workspace.build', { id, revision: workspace.revision, installOnly: true });
    assert.deepEqual([install.data?.state, install.data?.installOnly, install.data?.installExitCode], ['passed', true, 0]);
    const installRecord = (await host.rpc('engineering.workspace.checkResult', { id })).data;
    assert.equal(installRecord.candidateId, result.data.candidateId);
    assert.equal(installRecord.installOnly, true);
  } finally {
    await host.shutdown();
    if (previous === undefined) delete process.env.WORKBENCH_LOCAL_NPM_CACHE;
    else process.env.WORKBENCH_LOCAL_NPM_CACHE = previous;
  }
});
