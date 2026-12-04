'use strict';

// The host provides this driver and its manifest. Only Node's parser sees candidate code.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const files = JSON.parse(fs.readFileSync(path.join(__dirname, 'check-files.json'), 'utf8'));
const workDir = process.cwd();
const issues = [];
let failed = 0;
let issueBytes = 0;
const logFile = path.join(process.env.MY_IP_SANDBOX_SCRATCH || os.tmpdir(), 'syntax-check.log');
for (const name of files) {
  const file = path.resolve(workDir, name);
  const log = fs.openSync(logFile, 'w+');
  try {
    // Inherit file handles instead of opening extra anonymous pipes inside AppContainer.
    const result = spawnSync(process.execPath, ['--check', file], {
      cwd: workDir, stdio: [0, log, log], windowsHide: true, timeout: 5000,
    });
    if (result.status === 0 && !result.error) continue;
    failed++;
    if (issues.length >= 32) continue;
    const buffer = Buffer.alloc(4096);
    const length = fs.readSync(log, buffer, 0, buffer.length, 0);
    const message = result.error ? `检查进程失败 (${result.error.code || result.error.name})`
      : (buffer.toString('utf8', 0, length) || `检查退出码 ${result.status}`).replaceAll(file, name).trim();
    const issue = { path: name, message: message.slice(0, 440) };
    const bytes = Buffer.byteLength(JSON.stringify(issue)) + 1;
    if (issueBytes + bytes <= 24000) { issues.push(issue); issueBytes += bytes; }
  } finally { fs.closeSync(log); }
}
process.stdout.write(JSON.stringify({ checked: files.length, failed, issues }));
process.exitCode = failed ? 1 : 0;
