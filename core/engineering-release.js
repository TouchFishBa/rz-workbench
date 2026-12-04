'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { StoreError } = require('./store');
const { buildInputs } = require('./npm-build');
const { trustedNode } = require('./local-candidate-checks');
const { defaultHostRoot } = require('./control-storage');
const { validatePath } = require('./modules/workspace');
const { makeTempDir } = require('./native-path');

const exec = promisify(execFile);
const HASH = /^[a-f0-9]{64}$/;
const SEMVER = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

function canonicalFile(file) {
  const real = fs.realpathSync.native(file);
  if (!fs.statSync(real).isFile()) throw new StoreError('发布工具链文件不可用', 'METHOD_NOT_ALLOWED');
  return real;
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

class WindowsReleaseDriver {
  constructor({ root, toolchain, target, env, onHandoff }) {
    this.root = path.resolve(root);
    this.toolchain = path.resolve(toolchain);
    this.target = path.resolve(target);
    this.onHandoff = onHandoff;
    this.node = trustedNode(env);
    this.cache = env.WORKBENCH_LOCAL_NPM_CACHE || path.join(env.LOCALAPPDATA || os.tmpdir(), 'npm-cache');
    this.rcedit = env.WORKBENCH_RELEASE_RCEDIT || path.join(env.LOCALAPPDATA || os.tmpdir(), 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe');
    this.managedSlot = env.WORKBENCH_LAUNCHER_ROOT && path.relative(this.target, env.WORKBENCH_LAUNCHER_ROOT) === '' ? env.WORKBENCH_LAUNCHER_SLOT : null;
    const windows = env.SystemRoot || 'C:\\Windows';
    this.env = { SystemRoot: windows, WINDIR: windows, PATH: `${this.node ? path.dirname(this.node) : ''};${path.join(windows, 'System32')}`,
      LOCALAPPDATA: env.LOCALAPPDATA, USERPROFILE: env.USERPROFILE, APPDATA: env.APPDATA, TEMP: os.tmpdir(), TMP: os.tmpdir() };
  }

  version(candidate) {
    const file = candidate.files.find(({ path }) => path === 'package.json');
    let version;
    try { version = JSON.parse(file.bytes.toString('utf8').replace(/^\uFEFF/, '')).version; } catch { /* Validated below. */ }
    if (typeof version !== 'string' || !SEMVER.test(version) || version.split('.').some((part) => Number(part) > 65535)) {
      throw new StoreError('候选 package.json 需要有效 Windows 版本号', 'INVALID_PARAMS');
    }
    buildInputs(candidate, undefined, { installOnly: true });
    return version;
  }

  async invoke(script, args, timeout, signal) {
    if (!this.node) throw new StoreError('发布需要可信 Node.js', 'METHOD_NOT_ALLOWED');
    const entry = canonicalFile(path.join(this.toolchain, 'launcher', script));
    if (!inside(this.toolchain, entry)) throw new StoreError('发布工具链路径越界', 'PATH_ESCAPE_DENIED');
    try {
      return (await exec(this.node, [entry, ...args], { cwd: this.toolchain, env: this.env,
        windowsHide: true, maxBuffer: 1024 * 1024, timeout, signal })).stdout;
    } catch (err) {
      const last = String(err.stderr || '').trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 400);
      throw new StoreError(last || (signal?.aborted ? '发布已取消' : '本机发布程序未完成'), 'RELEASE_FAILED');
    }
  }

  async launcher(action, args = [], signal) {
    return JSON.parse(await this.invoke('launch.js', [action, this.target, ...args], 90000, signal));
  }

  async active() {
    const { active } = await this.launcher('status');
    if (!active?.slot || !active.version) throw new StoreError('发布目标尚未通过独立启动器登记初始版本', 'METHOD_NOT_ALLOWED');
    return { slot: active.slot, version: active.version };
  }

  async pack(candidate, ticket, signal) {
    const version = this.version(candidate);
    if (version !== ticket.version) throw new StoreError('发布版本与授权不符', 'CONFLICT');
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const realRoot = fs.realpathSync.native(this.root);
    if (path.relative(realRoot, this.root) !== '') throw new StoreError('发布存储不能经过链接', 'PATH_ESCAPE_DENIED');
    const area = makeTempDir(path.join(realRoot, 'release-'));
    const project = path.join(area, 'project');
    fs.mkdirSync(project);
    for (const file of candidate.files) {
      if (signal?.aborted) throw new StoreError('发布已取消', 'RELEASE_FAILED');
      const clean = validatePath(file.path, { protectWorkbenchData: false });
      const dest = path.join(project, file.path);
      if (!clean.success || clean.data !== file.path || !inside(project, dest) || dest === project) {
        throw new StoreError('候选发布文件路径越界', 'PATH_ESCAPE_DENIED');
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.bytes, { flag: 'wx' });
    }
    const output = path.join(area, 'output');
    const report = path.join(area, 'pack-result.json');
    await this.invoke('package-candidate.js', [project, output, path.resolve(this.cache), canonicalFile(this.rcedit), report], 180000, signal);
    const built = JSON.parse(fs.readFileSync(report, 'utf8'));
    const folder = path.join(output, 'win-unpacked');
    if (!HASH.test(built.candidateId || '') || built.version !== version || path.relative(folder, built.folder) !== '') {
      throw new StoreError('候选包证据与构建请求不匹配', 'RELEASE_FAILED');
    }
    return { folder, candidateId: built.candidateId };
  }

  async submit(artifact, ticket, signal) {
    if (this.managedSlot === ticket.base.slot && !this.onHandoff) throw new StoreError('当前入口无法交接给独立启动器', 'METHOD_NOT_ALLOWED');
    await this.launcher('queue', [artifact.folder, ticket.version, artifact.candidateId, ticket.id, ticket.base.slot], signal);
    if (this.managedSlot === ticket.base.slot) return { state: 'queued', handoff: true };
    try {
      const result = await this.launcher('drain', [], signal);
      return result.state === 'empty' ? ((await this.receipt(ticket.id)) || { state: 'queued' }) : result;
    } catch (err) {
      const status = await this.receipt(ticket.id);
      if (status) return status.state === 'queued' ? { ...status, detail: err.message } : status;
      throw err;
    }
  }

  async receipt(id) {
    const result = await this.launcher('receipt', [id]);
    return result.state === 'pending' ? null : result;
  }

  handoff() { this.onHandoff?.(); }
}

function createReleaseDriver({ root, env = process.env, onHandoff } = {}) {
  if (process.platform !== 'win32') return null;
  const toolchain = env.WORKBENCH_RELEASE_TOOLCHAIN || (!__dirname.includes('app.asar') ? path.resolve(__dirname, '..') : '');
  if (!toolchain || !path.isAbsolute(toolchain) || !fs.existsSync(path.join(toolchain, 'launcher', 'package-candidate.js'))) return null;
  const target = env.WORKBENCH_RELEASE_TARGET || env.WORKBENCH_LAUNCHER_ROOT || path.join(defaultHostRoot(), 'launcher');
  return new WindowsReleaseDriver({ root, toolchain, target, env, onHandoff });
}

module.exports = { createReleaseDriver, WindowsReleaseDriver };
