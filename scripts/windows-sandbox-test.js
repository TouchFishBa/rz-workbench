'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

if (process.platform !== 'win32') {
  console.log('Windows sandbox test skipped on this platform.');
  process.exit(0);
}

const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const launcher = path.join(__dirname, '..', 'core', 'native', 'windows-sandbox.ps1');
const root = fs.mkdtempSync(path.join(process.argv[2] || os.tmpdir(), 'my-ip-appcontainer-test-'));
const workDir = path.join(root, '候选 files');
const runtimeDir = path.join(root, 'runtime');
const privateDir = path.join(root, 'private');
const executable = path.join(runtimeDir, 'node.exe');
const privateFile = path.join(privateDir, 'secret.txt');
const credentialKey = 'MY_IP_WINDOWS_SANDBOX_TEST_SECRET';
const profilesDir = path.join(process.env.LOCALAPPDATA, 'Packages');
const profilePattern = /^MyIP\.Engineering\.[a-f0-9]{32}$/i;

function request(script, args = [], timeoutMs = 5_000) {
  return {
    executable,
    args: [script, ...args],
    workDir,
    runtimeDir,
    scratchDir: fs.mkdtempSync(path.join(root, 'scratch-')),
    timeoutMs,
  };
}

function start(params) {
  const worker = spawn(powershell, ['-NoProfile', '-NonInteractive', '-File', launcher], {
    windowsHide: true,
    env: { ...process.env, [credentialKey]: 'fake-host-only-token' },
  });
  let stdout = '';
  let stderr = '';
  const finished = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.kill();
      reject(new Error('Native Windows sandbox helper failed to exit.'));
    }, 35_000);
    worker.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    worker.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    worker.once('error', reject);
    worker.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    worker.stdin.on('error', reject);
    worker.stdin.end(JSON.stringify(params));
  });
  return { worker, finished };
}

async function launch(params) {
  const result = await start(params).finished;
  assert.equal(result.code, 0, `Native Windows sandbox helper failed: ${result.stderr}`);
  const response = JSON.parse(result.stdout);
  assert.equal(response.backend, 'windows-appcontainer');
  return response;
}

function exists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    const value = check();
    if (value) return value;
    await sleep(40);
  }
  throw new Error('Native Windows sandbox process state did not converge.');
}

function deleteTestProfile(profile) {
  assert.match(profile, profilePattern);
  const command = `
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class AppContainerTestCleanup {
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    public static extern int DeleteAppContainerProfile(string name);
}
'@
if ([AppContainerTestCleanup]::DeleteAppContainerProfile('${profile}') -ne 0) { exit 1 }
`;
  const cleanup = spawnSync(powershell, [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64'),
  ], { windowsHide: true, timeout: 10_000 });
  assert.equal(cleanup.status, 0, String(cleanup.stderr));
  assert.equal(fs.existsSync(path.join(profilesDir, profile)), false);
}

async function main() {
  for (const dir of [workDir, runtimeDir, privateDir]) fs.mkdirSync(dir);
  fs.copyFileSync(process.execPath, executable);
  fs.writeFileSync(path.join(workDir, 'allowed.txt'), '候选');
  fs.writeFileSync(privateFile, 'private');
  const allPackagesFile = path.join(privateDir, 'all-app-packages.txt');
  fs.writeFileSync(allPackagesFile, 'ordinary AppContainer can read this');
  const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe');
  assert.equal(spawnSync(icacls, [allPackagesFile, '/grant', '*S-1-15-2-1:(R)']).status, 0);

  fs.writeFileSync(path.join(workDir, 'probe.js'), `
    const fs = require('node:fs');
    const net = require('node:net');
    const path = require('node:path');
    const [file, port, arg] = process.argv.slice(2);
    function access(operation) {
      try { operation(); return 'allowed'; } catch (error) { return error.code; }
    }
    const result = {
      candidate: fs.readFileSync('allowed.txt', 'utf8'),
      arg,
      candidateWrite: access(() => fs.writeFileSync('allowed.txt', 'modified')),
      privateRead: access(() => fs.readFileSync(file)),
      allPackagesRead: access(() => fs.readFileSync(path.join(path.dirname(file), 'all-app-packages.txt'))),
      privateWrite: access(() => fs.writeFileSync(file, 'modified')),
      privateCreate: access(() => fs.writeFileSync(path.join(path.dirname(file), 'new.txt'), 'modified')),
      credentialPresent: process.env.${credentialKey} !== undefined,
      scratchWrite: access(() => fs.writeFileSync(path.join(process.env.MY_IP_SANDBOX_SCRATCH, 'allowed.txt'), 'scratch')),
      stdinEof: fs.readFileSync(0).length === 0,
    };
    const socket = net.connect({ port: Number(port), host: '127.0.0.1' });
    socket.setTimeout(1500, () => finish('timeout'));
    socket.once('connect', () => finish('connected'));
    socket.once('error', (error) => finish(error.code));
    function finish(network) {
      socket.destroy();
      process.stdout.write(JSON.stringify({ ...result, network }));
    }
  `);
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    await new Promise((resolve, reject) => net.connect({ port, host: '127.0.0.1' }, resolve).once('error', reject));
    const specialArgument = '带引号 "a" and a final backslash \\';
    const check = request('probe.js', [privateFile, String(port), specialArgument]);
    const result = await launch(check);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.timedOut, false);
    const probe = JSON.parse(result.stdout);
    assert.equal(probe.candidate, '候选');
    assert.equal(probe.arg, specialArgument);
    assert.equal(probe.scratchWrite, 'allowed');
    assert.equal(fs.readFileSync(path.join(check.scratchDir, 'allowed.txt'), 'utf8'), 'scratch');
    assert.equal(probe.stdinEof, true);
    assert.equal(probe.credentialPresent, false);
    for (const field of ['candidateWrite', 'privateRead', 'privateWrite', 'privateCreate', 'allPackagesRead']) {
      assert.match(probe[field], /^(EACCES|EPERM)$/);
    }
    assert.match(probe.network, /^(EACCES|EPERM|ECONNREFUSED)$/);
    assert.equal(fs.readFileSync(privateFile, 'utf8'), 'private');
  } finally {
    server.close();
  }

  fs.writeFileSync(path.join(workDir, 'output.js'), `
    process.stdout.write('o'.repeat(128 * 1024));
    process.stderr.write('e'.repeat(128 * 1024));
    process.exitCode = 23;
  `);
  const bounded = await launch(request('output.js'));
  assert.equal(bounded.exitCode, 23);
  assert.equal(bounded.timedOut, false);
  assert.match(bounded.stdout, /^o+$/);
  assert.match(bounded.stderr, /^e+$/);
  assert.ok(bounded.stdout.length + bounded.stderr.length <= 64 * 1024);

  const syntaxScript = path.join(runtimeDir, 'check-js.cjs');
  fs.writeFileSync(path.join(runtimeDir, 'check-files.json'), JSON.stringify(['probe.js']));
  fs.writeFileSync(syntaxScript, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const files = require('./check-files.json');
    assert.throws(() => fs.writeFileSync(require.resolve('./check-files.json'), 'modified'), /EPERM|EACCES/);
    const child = spawnSync(process.execPath, ['--check', files[0]], { stdio: 'inherit', timeout: 3000 });
    console.log(JSON.stringify(child));
  `);
  const syntax = await launch(request(syntaxScript));
  assert.equal(syntax.exitCode, 0, syntax.stderr);
  assert.equal(JSON.parse(syntax.stdout).status, 0, syntax.stdout);

  fs.writeFileSync(path.join(workDir, 'descendant.js'), `
    const fs = require('node:fs');
    const marker = process.argv[3];
    const profile = (process.env.LOCALAPPDATA || '').match(/MyIP[.]Engineering[.][a-f0-9]{32}/i)?.[0];
    const body = JSON.stringify({ pids: [Number(process.argv[2]), process.pid], profile });
    fs.writeFileSync(marker + '.tmp', body);
    fs.renameSync(marker + '.tmp', marker);
    setInterval(() => {}, 100);
  `);
  fs.writeFileSync(path.join(workDir, 'linger.js'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const marker = path.join(process.env.MY_IP_SANDBOX_SCRATCH, 'descendant.json');
    const child = spawnSync(process.execPath, ['descendant.js', String(process.pid), marker], {
      stdio: 'inherit',
    });
    console.error('Descendant exited early', child);
    process.exitCode = 1;
  `);
  const timeout = request('linger.js', [], 3_000);
  const timed = await launch(timeout);
  assert.equal(timed.timedOut, true, timed.stderr);
  assert.equal(timed.exitCode, null);
  const timedMarker = path.join(timeout.scratchDir, 'descendant.json');
  assert.ok(fs.existsSync(timedMarker), timed.stderr || `Descendant never started (${fs.readdirSync(timeout.scratchDir)}).`);
  const { pids: timedPids, profile: timedProfile } = JSON.parse(fs.readFileSync(timedMarker, 'utf8'));
  await eventually(() => timedPids.every((pid) => !exists(pid)));
  assert.match(timedProfile, profilePattern);
  assert.equal(fs.existsSync(path.join(profilesDir, timedProfile)), false);

  const cancel = request('linger.js', [], 30_000);
  cancel.cancelFile = path.join(root, 'cancel-requested');
  const graceful = start(cancel);
  const gracefulMarker = path.join(cancel.scratchDir, 'descendant.json');
  try {
    const { pids, profile } = await eventually(() => fs.existsSync(gracefulMarker) && JSON.parse(fs.readFileSync(gracefulMarker, 'utf8')));
    fs.writeFileSync(cancel.cancelFile, '');
    const result = await graceful.finished;
    assert.equal(result.code, 0, result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.cancelled, true);
    assert.equal(response.timedOut, false);
    assert.equal(response.exitCode, null);
    await eventually(() => pids.every((pid) => !exists(pid)));
    assert.match(profile, profilePattern);
    assert.equal(fs.existsSync(path.join(profilesDir, profile)), false);
  } finally {
    fs.writeFileSync(cancel.cancelFile, '');
    await graceful.finished;
  }

  const forceCancel = request('linger.js', [], 30_000);
  forceCancel.cancelFile = path.join(root, 'force-cancel-requested');
  const active = start(forceCancel);
  const marker = path.join(forceCancel.scratchDir, 'descendant.json');
  let forceKilled = false;
  let forcedProfile;
  try {
    const { pids, profile } = await eventually(() => fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')));
    assert.match(profile, profilePattern);
    forcedProfile = profile;
    assert.ok(pids.every(exists));
    forceKilled = active.worker.kill();
    assert.equal(forceKilled, true);
    assert.notEqual((await active.finished).code, 0);
    await eventually(() => pids.every((pid) => !exists(pid)));
  } finally {
    if (!forceKilled) fs.writeFileSync(forceCancel.cancelFile, '');
    await active.finished;
    if (forceKilled) deleteTestProfile(forcedProfile);
  }

  const alias = path.join(workDir, 'secret-link.txt');
  fs.linkSync(privateFile, alias);
  const hardlink = await start(request('probe.js')).finished;
  assert.notEqual(hardlink.code, 0);
  assert.equal(hardlink.stdout, '');
  assert.match(hardlink.stderr, /hardlinks and reparse points/);
  assert.equal(fs.readFileSync(privateFile, 'utf8'), 'private');
  fs.unlinkSync(alias);

  const junction = path.join(workDir, 'private-junction');
  fs.symlinkSync(privateDir, junction, 'junction');
  const linkedDirectory = await start(request('probe.js')).finished;
  assert.notEqual(linkedDirectory.code, 0);
  assert.equal(linkedDirectory.stdout, '');
  assert.match(linkedDirectory.stderr, /candidate contains a reparse point/);
  fs.rmdirSync(junction);
  console.log('Windows AppContainer isolation, output limits, timeout and cancellation checks passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  const target = path.resolve(root);
  const base = path.resolve(process.argv[2] || os.tmpdir());
  assert.equal(path.dirname(target), base);
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
