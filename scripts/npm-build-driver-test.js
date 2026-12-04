'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const native = path.join(__dirname, '..', 'core', 'native');
const options = { skip: process.platform !== 'win32', timeout: 100_000 };

function fixture(t, files, script) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const stage = fs.mkdtempSync(path.join(parent, 'my-ip-npm-driver-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(stage)), parent);
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const [workDir, runtimeDir, scratchDir, hostDir] = ['candidate', 'runtime', 'scratch', 'host'].map((name) => {
    const dir = path.join(stage, name);
    fs.mkdirSync(dir);
    return dir;
  });
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workDir, name)), { recursive: true });
    fs.writeFileSync(path.join(workDir, name), content);
  }
  const trustedNode = fs.realpathSync.native(process.execPath);
  const npmSource = path.join(path.dirname(trustedNode), 'node_modules', 'npm');
  assert.ok(fs.existsSync(path.join(npmSource, 'bin', 'npm-cli.js')), 'Trusted Node distribution needs a bundled npm.');
  const executable = path.join(runtimeDir, 'node.exe');
  fs.copyFileSync(trustedNode, executable);
  fs.cpSync(npmSource, path.join(runtimeDir, 'npm'), { recursive: true });
  fs.mkdirSync(path.join(runtimeDir, 'cache'));
  const driver = path.join(runtimeDir, 'build-js.cjs');
  fs.copyFileSync(path.join(native, 'build-js.cjs'), driver);
  fs.writeFileSync(path.join(runtimeDir, 'build-files.json'), JSON.stringify({ files: Object.keys(files), script }));
  for (const name of ['windows-sandbox.ps1', 'WindowsSandbox.cs']) fs.copyFileSync(path.join(native, name), path.join(hostDir, name));
  const helper = path.join(hostDir, 'windows-sandbox.ps1');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return { stage, workDir, runtimeDir, scratchDir, launch() {
    const invocation = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', helper], {
      windowsHide: true, encoding: 'utf8', timeout: 85_000,
      env: { ...process.env, MY_IP_BUILD_PRIVATE_TEST: 'host-only' },
      input: JSON.stringify({ executable, args: [driver], workDir, runtimeDir, scratchDir, timeoutMs: 65_000 }),
    });
    assert.equal(invocation.status, 0, invocation.stderr);
    const nativeReport = JSON.parse(invocation.stdout);
    assert.equal(nativeReport.backend, 'windows-appcontainer');
    assert.equal(nativeReport.timedOut, false);
    assert.ok(Buffer.byteLength(nativeReport.stdout) < 24_000);
    return { ...nativeReport, report: JSON.parse(nativeReport.stdout) };
  } };
}

test('Windows LPAC runs the fixed build in scratch and skips lifecycle hooks', options, (t) => {
  const packageFile = JSON.stringify({ name: 'wb-build-fixture', version: '1.0.0', scripts: {
    preinstall: 'node hooks.cjs', postinstall: 'node hooks.cjs', build: 'node hooks.cjs',
    'prebuild:prod': 'node hooks.cjs', 'build:prod': 'node build.cjs', 'postbuild:prod': 'node hooks.cjs',
  } });
  const { workDir, scratchDir, launch } = fixture(t, {
    'package.json': packageFile,
    'package-lock.json': JSON.stringify({ name: 'wb-build-fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'wb-build-fixture', version: '1.0.0' } } }),
    'hooks.cjs': `require('node:fs').writeFileSync('hook-ran', 'bad'); process.exitCode = 14;`,
    'build.cjs': `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.equal(process.env.MY_IP_BUILD_PRIVATE_TEST, undefined);
      fs.mkdirSync('dist');
      fs.writeFileSync('dist/index.html', '<h1>built</h1>');
      console.log('built');
    `,
  }, 'build:prod');
  const result = launch();
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.deepEqual([result.report.installExitCode, result.report.buildExitCode], [0, 0]);
  assert.match(result.report.logs.find((log) => log.phase === 'build').text, /built/);
  assert.equal(fs.readFileSync(path.join(scratchDir, 'project', 'dist', 'index.html'), 'utf8'), '<h1>built</h1>');
  assert.equal(fs.existsSync(path.join(scratchDir, 'project', 'hook-ran')), false);
  assert.equal(fs.existsSync(path.join(workDir, 'dist')), false);
  assert.equal(fs.readFileSync(path.join(workDir, 'package.json'), 'utf8'), packageFile);
});

test('Windows LPAC installs a SHA-512-only cached dependency and runs its .cmd shim offline', options, (t) => {
  const name = 'wb-isolation-cli';
  const version = '1.0.0';
  const fixtureVersion = '1.0.0';
  const isolatedPackage = { name: 'wb-build-cache-fixture', version: fixtureVersion };
  const deps = { [name]: version };
  const { stage, runtimeDir, scratchDir, workDir, launch } = fixture(t, {
    'package.json': JSON.stringify({ ...isolatedPackage, devDependencies: deps, scripts: { build: name } }),
    'package-lock.json': '',
  });
  const archiveRoot = path.join(stage, 'archive');
  const archivePackage = path.join(archiveRoot, 'package');
  fs.mkdirSync(archivePackage, { recursive: true });
  fs.writeFileSync(path.join(archivePackage, 'package.json'), JSON.stringify({
    name, version, bin: { [name]: 'cli.js' }, scripts: { postinstall: 'node blocked.js' },
  }));
  fs.writeFileSync(path.join(archivePackage, 'blocked.js'), `require('node:fs').writeFileSync('hook-ran', 'bad');`);
  fs.writeFileSync(path.join(archivePackage, 'cli.js'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.mkdirSync('dist');
fs.writeFileSync('dist/index.html', 'cached dependency ran');
console.log('shim success');
`);
  const archiveFile = path.join(stage, 'package.tgz');
  const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  const packed = spawnSync(tar, ['-czf', archiveFile, '-C', archiveRoot, 'package'], { encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const blob = fs.readFileSync(archiveFile);
  const digest = createHash('sha512').update(blob).digest();
  const hex = digest.toString('hex');
  const cached = path.join(runtimeDir, 'cache', '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.writeFileSync(cached, blob);
  fs.writeFileSync(path.join(workDir, 'package-lock.json'), JSON.stringify({
    ...isolatedPackage, lockfileVersion: 3, packages: {
      '': { ...isolatedPackage, devDependencies: deps },
      [`node_modules/${name}`]: {
        version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: `sha512-${digest.toString('base64')}`,
        dev: true, hasInstallScript: true, bin: { [name]: 'cli.js' },
      },
    },
  }));

  const result = launch();
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.deepEqual([result.report.installExitCode, result.report.buildExitCode], [0, 0]);
  assert.match(result.report.logs.find((log) => log.phase === 'build').text, /shim success/);
  const output = path.join(scratchDir, 'project');
  assert.equal(fs.readFileSync(path.join(output, 'dist', 'index.html'), 'utf8'), 'cached dependency ran');
  assert.equal(fs.existsSync(path.join(output, 'node_modules', name, 'hook-ran')), false);
});
