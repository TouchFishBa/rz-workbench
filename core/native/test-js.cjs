'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { run } = require('node:test');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const ISSUE_BUDGET = 24000;
const INFRA_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ENOSYS', 'EROFS', 'ENOTDIR', 'EADDRINUSE', 'EADDRNOTAVAIL', 'ENOTFOUND', 'ENOTCONN', 'ETIMEDOUT',
  'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_UNKNOWN_BUILTIN_MODULE', 'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_UNKNOWN_FILE_EXTENSION', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_PACKAGE_IMPORT_NOT_DEFINED', 'ERR_DLOPEN_FAILED',
  'ERR_WORKER_UNSUPPORTED_OPERATION', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'ERR_ACCESS_DENIED',
]);
const INFRA_FAMILY = /^(?:ECONN[A-Z]+|ENET[A-Z]+|EHOST[A-Z]+|EAI_[A-Z]+|ERR_REQUIRE_[A-Z_]+|ERR_SOCKET_[A-Z_]+|UND_ERR_[A-Z_]+)$/;

function incomplete(detail) {
  return { state: 'failed', checked: 0, failed: 0, completedFiles: 0, issues: [], detail, repairable: false };
}

function finish(report) {
  process.exitCode = report.state === 'passed' ? 0 : 1;
  fs.writeSync(1, JSON.stringify(report));
}

function startReporter() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  // Node 22.10 first exposed the test:summary event required by the report.
  if (major < 22 || (major === 22 && minor < 10)) {
    finish(incomplete('本机项目测试需要 Node.js 22.10 或更新版本'));
    return;
  }
  const files = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-files.json'), 'utf8'));
  // Keep test code off the report channel and wait for the worker's actual exit. The worker
  // uses in-process node:test events because AppContainer cannot create Node's stdio pipes.
  const worker = new Worker(__filename, { workerData: files, stdout: true, stderr: true });
  worker.stdout.resume();
  worker.stderr.resume();
  let nonce;
  let report;
  let invalid = false;
  worker.on('message', (message) => {
    if (!nonce && message?.kind === 'ready' && /^[0-9a-f]{48}$/.test(message.nonce)) nonce = message.nonce;
    else if (!report && nonce && message?.kind === 'complete' && message.nonce === nonce && message.report) report = message.report;
    else invalid = true;
  });
  worker.once('error', () => { invalid = true; });
  worker.once('exit', (code) => {
    if (invalid || !report || code !== (report.state === 'passed' ? 0 : 1)) {
      finish(incomplete('项目测试进程提前退出或没有返回完整的测试事件'));
    } else {
      finish(report);
    }
  });
}

function infrastructureError(error) {
  if (error?.failureType !== 'testCodeFailure') return true;
  const blocked = (code) => typeof code === 'string' && (INFRA_CODES.has(code) || INFRA_FAMILY.test(code));
  let cause = error.cause;
  for (let depth = 0; cause && depth < 8; depth++, cause = cause.cause) {
    if (blocked(cause.code) || (Array.isArray(cause.errors) && cause.errors.some((item) => blocked(item?.code)))) return true;
  }
  return false;
}

async function collect(files) {
  const key = (name) => path.resolve(name).toLowerCase();
  const names = new Map(files.map((name) => [key(name), name]));
  const covered = new Set();
  const stage = path.dirname(process.cwd());
  const issues = [];
  let issueBytes = 0;
  let checked = 0;
  let failed = 0;
  let infrastructure = false;
  let summary;

  for await (const { type, data } of run({ files: files.map((name) => path.resolve(name)), isolation: 'none' })) {
    if (type === 'test:summary' && data.file === undefined) summary = data;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.skip || data.todo) continue;
    const error = data.details?.error;
    if (error?.failureType === 'subtestsFailed') continue; // The individual failing tests have their own events.
    const file = typeof data.file === 'string' ? names.get(key(data.file)) : undefined;
    if (file && data.details?.type === 'test') {
      covered.add(file);
      checked++;
      if (type === 'test:fail') failed++;
    }
    if (type !== 'test:fail') continue;
    if (!file || data.details?.type !== 'test' || infrastructureError(error)) infrastructure = true;
    const issuePath = file || (typeof data.name === 'string' && names.get(key(data.name)));
    if (!issuePath || issues.length >= 32) continue;
    const cause = error?.cause ?? error;
    const text = [data.name, cause?.code, cause?.message ?? (cause == null ? '' : String(cause))].filter(Boolean).join(' — ');
    const issue = { path: issuePath, message: text.replaceAll(stage, '<检查目录>').slice(0, 440) };
    const bytes = Buffer.byteLength(JSON.stringify(issue)) + 1;
    if (issueBytes + bytes <= ISSUE_BUDGET) { issues.push(issue); issueBytes += bytes; }
  }

  const counts = summary?.counts;
  const completedFiles = covered.size;
  if (!counts || !Number.isSafeInteger(counts.tests) || counts.tests === 0 || checked > counts.tests || typeof summary.success !== 'boolean') {
    return incomplete('项目测试没有返回非空的 Node.js 测试汇总');
  }
  const complete = completedFiles === files.length;
  const passed = summary.success && complete && !infrastructure && failed === 0;
  const repairable = !summary.success && complete && !infrastructure && failed > 0;
  const detail = infrastructure ? '测试加载失败，或测试需要隔离环境无法提供的资源'
    : !complete ? '部分固定测试文件没有报告实际执行的测试'
      : !passed && !repairable ? '测试汇总与执行结果不一致' : undefined;
  return { state: passed ? 'passed' : 'failed', checked, failed, completedFiles, issues, repairable, detail };
}

async function runWorker() {
  // Keep the standard assertion methods intact while the pinned tests load candidate modules.
  Object.freeze(require('node:assert'));
  Object.freeze(require('node:assert/strict'));
  const nonce = randomBytes(24).toString('hex');
  const post = parentPort.postMessage.bind(parentPort);
  post({ kind: 'ready', nonce });
  let report;
  try { report = await collect(workerData); }
  catch { report = incomplete('无法收集完整的 Node.js 测试事件'); }
  process.exitCode = report.state === 'passed' ? 0 : 1;
  post({ kind: 'complete', nonce, report });
}

if (isMainThread) {
  try { startReporter(); }
  catch { finish(incomplete('本机项目测试驱动无法启动')); }
} else {
  void runWorker();
}
