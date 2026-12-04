'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const EXE = 'LOCAL BENCH.exe';
const ARCHIVE = 'resources/app.asar';
const MARKER = '.local-bench-launcher-v1';
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[0-9A-Za-z.-]{1,48})?$/;
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const WINDOWS = process.platform === 'win32';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const pathKey = (value) => WINDOWS ? value.toLowerCase() : value;
const exists = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

function includes(root, child) {
  const relative = path.relative(root, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function directory(name) {
  const stat = exists(name);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('必须选择普通目录');
  return fs.realpathSync.native(name);
}

function tree(root, visit) {
  const volume = fs.statSync(root).dev;
  function walk(parent, relative) {
    for (const name of fs.readdirSync(parent).sort()) {
      const file = path.join(parent, name);
      const item = fs.lstatSync(file);
      const rel = relative ? `${relative}/${name}` : name;
      if (item.isSymbolicLink() || item.dev !== volume || pathKey(fs.realpathSync.native(file)) !== pathKey(file) ||
          (!item.isDirectory() && (!item.isFile() || item.nlink !== 1))) throw new Error(`目录中包含链接或特殊文件：${rel}`);
      visit(file, rel, item);
      if (item.isDirectory()) walk(file, rel);
    }
  }
  walk(root, '');
}

function fileDigest(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(256 * 1024);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error('版本文件无法安全读取');
    let size = 0;
    for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, null)); size += read) hash.update(chunk.subarray(0, read));
    const after = fs.fstatSync(fd, { bigint: true });
    const live = fs.lstatSync(file, { bigint: true });
    if (before.size !== BigInt(size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || after.ino !== live.ino || after.dev !== live.dev) throw new Error('版本文件在计算摘要时发生变化');
    return { bytes: size, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

function inspectPackage(folder, version) {
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error('请输入明确的版本号，例如 1.0.1');
  const root = directory(folder);
  const files = [];
  tree(root, (file, rel, item) => {
    if (/^(?:data(?:\/|$)|\.local-bench-installed$|workbench\.path\.json$)/i.test(rel)) {
      throw new Error('请选择干净的 win-unpacked 应用目录');
    }
    if (item.isFile()) files.push({ path: rel, ...fileDigest(file) });
  });
  if (!files.some((file) => file.path === EXE) || !files.some((file) => file.path === ARCHIVE)) throw new Error('Windows 应用目录缺少主程序或 app.asar');
  return { root, version, candidateId: sha(JSON.stringify({ version, files })), files };
}

function copyTree(source, destination, roots = new Map()) {
  fs.mkdirSync(destination, { recursive: true });
  if (!exists(source)) return;
  tree(directory(source), (file, rel, item) => {
    const [first, ...rest] = rel.split('/');
    const target = path.join(destination, roots.get(first) || first, ...rest);
    if (item.isDirectory()) fs.mkdirSync(target);
    else fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
  });
}

function readJson(file) {
  const entry = exists(file);
  if (!entry) return null;
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > 8 * 1024 * 1024) throw new Error('启动器宿主记录不可读');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value, exclusive = false) {
  const temp = path.join(path.dirname(file), `.write-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    for (let attempt = 0; ; attempt++) {
      try { (exclusive ? fs.linkSync : fs.renameSync)(temp, file); break; }
      catch (err) {
        if (!WINDOWS || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || attempt === 4) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (2 ** attempt));
      }
    }
  } finally { if (exists(temp)) fs.unlinkSync(temp); }
}

function comparePackages(before, after) {
  const prev = new Map(before.map((file) => [file.path, file.sha256]));
  const next = new Map(after.map((file) => [file.path, file.sha256]));
  return [...new Set([...prev.keys(), ...next.keys()])].sort().flatMap((name) => {
    if (prev.get(name) === next.get(name)) return [];
    return [{ path: name, kind: !prev.has(name) ? 'added' : !next.has(name) ? 'deleted' : 'modified' }];
  });
}

class VersionLauncher {
  constructor(root, runtime) {
    if (typeof root !== 'string' || !root.trim()) throw new Error('请指定启动器宿主目录');
    this.root = path.resolve(root);
    this.runtime = runtime;
  }

  area(create = false) {
    const entry = exists(this.root);
    if (!entry && !create) return null;
    if (!entry) fs.mkdirSync(this.root, { mode: 0o700, recursive: true });
    const root = directory(this.root);
    if (pathKey(root) !== pathKey(this.root)) throw new Error('启动器宿主目录不能经过链接');
    const marker = path.join(root, MARKER);
    if (!exists(marker) && create) {
      if (fs.readdirSync(root).some((name) => name !== MARKER)) throw new Error('请为启动器选择专用空目录');
      try { fs.writeFileSync(marker, '1', { flag: 'wx', mode: 0o600 }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    const owner = exists(marker);
    if (!owner?.isFile() || owner.isSymbolicLink() || owner.nlink !== 1 || owner.size !== 1 || fs.readFileSync(marker, 'utf8') !== '1') {
      throw new Error('无法确认启动器宿主目录的归属');
    }
    return root;
  }

  status() {
    const root = this.area();
    return (root && readJson(path.join(root, 'state.json'))) || { state: 'empty', active: null, previous: null };
  }

  slot(record) {
    if (!record || !ID.test(record.slot) || !VERSION.test(record.version) || !HASH.test(record.candidateId)) throw new Error('版本选择记录无效');
    const root = path.join(this.root, 'slots', record.slot);
    if (!includes(this.root, root)) throw new Error('版本目录越界');
    return { ...record, root, appDir: path.join(root, 'app'), dataDir: path.join(root, 'data'),
      controlDir: path.join(root, 'control'), userData: path.join(root, 'browser') };
  }

  async exclusive(operation) {
    const area = this.area(true);
    const lock = WINDOWS ? `\\\\.\\pipe\\local-bench-launcher-${sha(pathKey(area)).slice(0, 32)}` : path.join(area, '.launcher.sock');
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      server.once('error', (err) => reject(err.code === 'EADDRINUSE' ? new Error('此启动器正在使用，请先关闭当前工作台窗口') : err));
      server.listen(lock, resolve);
    });
    try {
      const leaseFile = path.join(area, 'session.json');
      const lease = readJson(leaseFile);
      if (lease) {
        if (await this.runtime.running(this.slot(lease.record), lease)) throw new Error('先前启动的工作台仍在运行，请关闭该窗口后重试');
        fs.unlinkSync(leaseFile);
      }
      const state = this.status();
      if (state.state === 'testing') {
        this.save({ ...state, state: state.active ? 'rolled_back' : 'failed', detail: '上次候选试运行中断', at: Date.now() });
      }
      return await operation(this.status());
    } finally { await new Promise((resolve) => server.close(resolve)); }
  }

  save(value) { writeJson(path.join(this.root, 'state.json'), value); return value; }

  verify(slot) {
    for (const dir of [slot.root, slot.appDir, slot.dataDir, slot.controlDir, slot.userData]) {
      if (pathKey(directory(dir)) !== pathKey(dir)) throw new Error('版本或数据目录已被替换');
    }
    const actual = inspectPackage(slot.appDir, slot.version);
    if (actual.candidateId !== slot.candidateId) throw new Error('已登记版本的内容摘要发生变化');
    return actual;
  }

  copyProfile(previous, candidate, seed) {
    copyTree(previous?.dataDir || seed || path.join(candidate.root, 'empty'), candidate.dataDir);
    // Workbench keys its two control stores by the physical modules and app paths.
    const keys = previous ? new Map([
      [sha(pathKey(path.join(previous.dataDir, 'modules'))), sha(pathKey(path.join(candidate.dataDir, 'modules')))],
      [sha(pathKey(previous.appDir)), sha(pathKey(candidate.appDir))],
    ]) : new Map();
    copyTree(previous?.controlDir || path.join(candidate.root, 'empty'), candidate.controlDir, keys);
    fs.mkdirSync(candidate.userData);
  }

  async session(kind, record, slot) {
    const file = path.join(this.root, 'session.json');
    const lease = { kind, record, pid: null };
    writeJson(file, lease);
    // The runtime leaves this record if it cannot confirm that the process exited.
    const mark = (pid) => { lease.pid = pid; writeJson(file, lease); };
    try {
      const result = await this.runtime[kind](slot, mark);
      fs.unlinkSync(file);
      return result;
    } catch (err) {
      if (!await this.runtime.running(slot, lease)) fs.unlinkSync(file);
      throw err;
    }
  }

  async activate(folder, version, approvedId, seedFolder) {
    if (typeof approvedId !== 'string' || !HASH.test(approvedId)) throw new Error('请输入已批准的候选摘要');
    return this.exclusive((state) => this.activateVersion(state, folder, version, approvedId, seedFolder));
  }

  async activateVersion(state, folder, version, approvedId, seedFolder, releaseId) {
      const approved = inspectPackage(folder, version);
      if (approved.candidateId !== approvedId) throw new Error('候选内容摘要与批准值不符');
      if (includes(this.root, approved.root) || includes(approved.root, this.root)) throw new Error('候选包和启动器宿主目录必须分开');
      if (seedFolder && state.active) throw new Error('初始化数据只可在首次登记时导入');
      const seed = seedFolder && directory(seedFolder);
      if (seed && (includes(this.root, seed) || includes(seed, this.root))) throw new Error('初始化数据与启动器目录重叠');
      const active = state.active && this.slot(state.active);
      const before = active ? this.verify(active).files : [];
      const record = { slot: randomUUID(), version, candidateId: approvedId };
      const candidate = this.slot(record);
      const slots = path.dirname(candidate.root);
      fs.mkdirSync(slots, { recursive: true });
      if (pathKey(directory(slots)) !== pathKey(slots)) throw new Error('版本存储目录不能经过链接');
      fs.mkdirSync(candidate.root);
      const testing = this.save({ state: 'testing', active: state.active, previous: state.previous, releaseId,
        candidate: record, changes: comparePackages(before, approved.files), at: Date.now() });
      let checks;
      try {
        copyTree(approved.root, candidate.appDir);
        this.copyProfile(active, candidate, seed);
        this.verify(candidate);
        checks = await this.session('trial', record, candidate);
        if (!checks?.ui || !checks.rpc || checks.tool !== 'audit.verify') throw new Error('候选健康检查结果不完整');
        this.verify(candidate);
      } catch (err) {
        return this.save({ ...testing, state: active ? 'rolled_back' : 'failed', detail: String(err.message).slice(0, 500), at: Date.now() });
      }
      return this.save({ ...testing, state: 'activated', active: record, previous: state.active, checks, at: Date.now() });
  }

  pendingUpdate() {
    return this.area() && readJson(path.join(this.root, 'update.json'));
  }

  receipt(id) {
    if (!ID.test(id || '')) throw new Error('更新请求标识无效');
    return this.area() && readJson(path.join(this.root, 'receipts', `${id}.json`));
  }

  enqueue(request) {
    if (!ID.test(request?.id || '') || !ID.test(request?.baseSlot || '') || !HASH.test(request.candidateId || '') ||
        typeof request.folder !== 'string' || !path.isAbsolute(request.folder) || !VERSION.test(request.version || '')) {
      throw new Error('更新授权记录无效');
    }
    if (this.status().active?.slot !== request.baseSlot) throw new Error('目标活动版本已经变化，请重新授权');
    if (this.receipt(request.id)) return { state: 'queued', id: request.id };
    const inspected = inspectPackage(request.folder, request.version);
    if (inspected.candidateId !== request.candidateId) throw new Error('候选内容摘要与批准值不符');
    const file = path.join(this.root, 'update.json');
    try { writeJson(file, request, true); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (JSON.stringify(this.pendingUpdate()) !== JSON.stringify(request)) throw new Error('该目标已有待处理的更新');
    }
    return { state: 'queued', id: request.id };
  }

  async drainUpdate() {
    return this.exclusive(async (state) => {
      const request = this.pendingUpdate();
      if (!request) return null;
      let result = this.receipt(request.id);
      if (!result) {
        if (state.releaseId === request.id && state.state !== 'testing') result = state;
        else if (request.baseSlot !== state.active?.slot) {
          result = { state: 'failed', active: state.active, detail: '目标活动版本已变化，更新未开始' };
        } else {
          try { result = await this.activateVersion(state, request.folder, request.version, request.candidateId, null, request.id); }
          catch (err) { result = { state: 'failed', active: state.active, detail: String(err.message).slice(0, 500) }; }
        }
        const receipts = path.join(this.root, 'receipts');
        fs.mkdirSync(receipts, { recursive: true });
        if (directory(receipts) !== receipts) throw new Error('更新回执目录不能经过链接');
        writeJson(path.join(receipts, `${request.id}.json`), result);
      }
      fs.unlinkSync(path.join(this.root, 'update.json'));
      return result;
    });
  }

  async start() {
    return this.exclusive(async (state) => {
      if (!state.active) throw new Error('没有可以启动的已验收版本');
      const slot = this.slot(state.active);
      this.verify(slot);
      return this.session('start', state.active, slot);
    });
  }
}

module.exports = { EXE, inspectPackage, VersionLauncher };
