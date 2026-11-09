'use strict';
/**
 * Workbench 核心门面：所有传输层（Electron IPC / HTTP+SSE / 测试）共用的唯一 API。
 * 事件： change(snapshot) · log(line) · state(payload) · logs-cleared(projectId)
 */
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { Store, StoreError, assertFolder } = require('./store');
const { ProcessManager } = require('./processes');
const { inspectFolder, browse, roots } = require('./parser');
const { resolveDataFile, defaultModulesDir } = require('./paths');
const paths = require('./paths');
const { createKernel, WBCore } = require('./modules');

class Workbench extends EventEmitter {
  constructor({ dataFile, modulesDir, migrateFrom = [], bufferSize, seedSamples } = {}) {
    super();
    // 数据一律落在项目根目录 data/；桌面版 / Web 版共用，并自动迁移旧位置遗留数据
    this.dataFile = dataFile || resolveDataFile(migrateFrom);
    this.modulesDir = modulesDir || (dataFile ? path.join(path.dirname(dataFile), 'modules') : defaultModulesDir());
    this.store = new Store(this.dataFile);
    this.pm = new ProcessManager({ bufferSize: bufferSize || this.store.data.settings.logBufferSize || 2000 });
    /** @type {null | () => Promise<string[]>} Electron 注入的系统目录选择器 */
    this.pickFolders = null;

    // 可插拔模块内核：与旧项目数据并存，模块数据独立落在 <dataDir>/modules/
    this.kernel = createKernel({
      dataDir: this.modulesDir,
      seedSamples,
      workspaceRoot: path.resolve(__dirname, '..'),
      workspaceId: 'default',
      userId: 'local-user',
      fileIO: this._workspaceFileIO(),
      adapters: { projects: this._projectsAdapter() },
      // 宿主能力（仅 Node 环境注入）：让三种传输层共用同一个数据目录 RPC
      host: {
        dataDirInfo: () => this.dataDirInfo(),
        setDataDir: (dir) => this.setDataDir(dir),
      },
      // 内核事件统一经 Workbench 事件总线广播：提醒、流式 token 等三种传输层共用
      onEvent: (type, payload) => this.emit(type, payload),
      onReminder: (type, payload) => this.emit(type, payload),
    });
    this.registry = this.kernel.registry;
    this.kernel.registry.on(() => this._changed());
    this.kernel.reminders.start();

    this.pm.on('log', (line) => this.emit('log', line));
    this.pm.on('logs-cleared', (p) => this.emit('logs-cleared', p));
    this.pm.on('state', (payload) => {
      const patch = { status: payload.status };
      if (payload.status === 'running' || payload.status === 'starting') {
        patch.lastStartedAt = Date.now();
        patch.lastError = '';
      }
      if (payload.status === 'stopped' || payload.status === 'failed') {
        patch.lastStoppedAt = Date.now();
        patch.lastExitCode = payload.exitCode === undefined ? null : payload.exitCode;
      }
      if (payload.error !== undefined) patch.lastError = String(payload.error || '');
      this.store.patchRuntime(payload.projectId, patch);
      this.emit('state', payload);
      this._changed();
    });
  }

  /**
   * 模块宇宙的受控文件 IO。所有路径由 WorkspaceGuard 先做规范化与越界拒绝，
   * 这里再做一次 resolve + realpath 双检（防符号链接逃逸），只在本项目根目录内读写。
   * 渲染进程永远不直接接触 fs；Web / Electron 共用这一份宿主实现。
   */
  _workspaceFileIO() {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '..');
    const realRoot = fs.realpathSync(root);
    const abs = (rel) => {
      const p = path.resolve(root, String(rel));
      if (p !== root && !p.startsWith(root + path.sep)) throw new Error('路径越界');
      try {
        const real = fs.realpathSync(p);
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error('符号链接越界');
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;   // 文件还不存在是正常的
      }
      return p;
    };
    return {
      read(rel) {
        try { return fs.readFileSync(abs(rel), 'utf8'); }
        catch (err) { if (err.code === 'ENOENT') return null; throw err; }
      },
      write(rel, text) {
        const p = abs(rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, String(text), 'utf8');
        return true;
      },
      remove(rel) {
        try { fs.unlinkSync(abs(rel)); return true; }
        catch (err) { if (err.code === 'ENOENT') return false; throw err; }
      },
      exists(rel) { return fs.existsSync(abs(rel)); },
      list(prefix) {
        const base = prefix ? abs(prefix) : root;
        const out = [];
        const walk = (dir) => {
          let entries = [];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (['node_modules', '.git', 'dist', '.workbuddy'].includes(e.name)) continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else out.push(path.relative(root, p).replace(/\\/g, '/'));
          }
        };
        try { if (fs.statSync(base).isDirectory()) walk(base); } catch { /* 目录不存在返回空 */ }
        return out;
      },
    };
  }

  _changed() { this.emit('change', this.getSnapshot()); }

  getSnapshot() {
    const snap = this.store.snapshot();
    snap.projects = snap.projects.map((p) => ({
      ...p,
      runtimeStatus: this.pm.isRunning(p.id) ? p.status : (p.status === 'starting' ? 'stopped' : p.status),
      pid: this.pm.running.get(p.id)?.pid || null,
    }));
    snap.runningCount = this.pm.runningIds().length;
    snap.roots = roots();
    return snap;
  }

  // ---------- 项目 ----------
  createProject(input) {
    const p = this.store.createProject(input);
    this._changed();
    return p;
  }

  updateProject(id, patch) {
    const p = this.store.updateProject(id, patch);
    this._changed();
    return p;
  }

  deleteProject(id) {
    if (this.pm.isRunning(id)) this.pm.stop(id);
    this.store.deleteProject(id);
    this.pm.clearLogs(id);
    this._changed();
    return { ok: true };
  }

  /** 批量登记：解析每个文件夹，跳过已登记路径 */
  batchRegister(folders) {
    if (!Array.isArray(folders) || folders.length === 0) {
      throw new StoreError('请至少选择一个文件夹', 'EMPTY');
    }
    const existing = new Set(this.store.listProjects().map((p) => p.path.toLowerCase()));
    const result = { created: [], skipped: [], failed: [] };
    for (const folder of folders) {
      let dir;
      try {
        dir = assertFolder(folder);
        if (existing.has(dir.toLowerCase())) {
          result.skipped.push({ path: dir, reason: '已登记' });
          continue;
        }
        const info = inspectFolder(dir);
        const category = this.store.listCategories().find((c) => c.name === info.categoryHint);
        const project = this.store.createProject({
          name: info.name,
          description: info.description,
          command: info.command,
          path: dir,
          categoryId: category ? category.id : null,
        });
        existing.add(dir.toLowerCase());
        result.created.push(project);
      } catch (err) {
        result.failed.push({ path: String(folder), reason: err.message });
      }
    }
    this._changed();
    return result;
  }

  /** 批量信息分析：按分类 / 技术栈 / 可启动性汇总 */
  analyze(ids) {
    const all = this.store.listProjects();
    const list = Array.isArray(ids) && ids.length ? all.filter((p) => ids.includes(p.id)) : all;
    const cats = this.store.listCategories();
    const byCategory = cats.map((c) => ({ id: c.id, name: c.name, count: list.filter((p) => p.categoryId === c.id).length }));
    byCategory.push({ id: null, name: '未分类', count: list.filter((p) => !p.categoryId).length });
    const stacks = {};
    for (const p of list) {
      const key = p.command.split(/\s+/)[0] || '未配置';
      stacks[key] = (stacks[key] || 0) + 1;
    }
    return {
      total: list.length,
      running: list.filter((p) => this.pm.isRunning(p.id)).length,
      failed: list.filter((p) => p.status === 'failed').length,
      missingCommand: list.filter((p) => !p.command).length,
      byCategory,
      byCommand: Object.entries(stacks).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    };
  }

  /** 批量归类 */
  bulkCategorize(ids, categoryId) {
    if (!Array.isArray(ids)) throw new StoreError('项目列表无效', 'INVALID');
    let n = 0;
    for (const id of ids) {
      if (this.store.getProject(id)) { this.store.updateProject(id, { categoryId }); n++; }
    }
    this._changed();
    return { updated: n };
  }

  // ---------- 分类 ----------
  createCategory(input) { const c = this.store.createCategory(input); this._changed(); return c; }
  updateCategory(id, patch) { const c = this.store.updateCategory(id, patch); this._changed(); return c; }
  deleteCategory(id) { const r = this.store.deleteCategory(id); this._changed(); return r; }

  // ---------- 进程 / 日志 ----------
  startProject(id) {
    const p = this.store.getProject(id);
    if (!p) throw new StoreError('项目不存在', 'NOT_FOUND');
    if (!p.command) throw new StoreError('该项目尚未配置启动命令，请先编辑', 'NO_COMMAND');
    if (this.pm.isRunning(id)) return { ok: true, already: true };
    this.store.patchRuntime(id, { lastError: '' });
    const r = this.pm.start(p);
    this._changed();
    if (!r.ok) throw new StoreError(r.error, 'SPAWN_FAILED');
    return r;
  }

  stopProject(id) { return this.pm.stop(id); }

  restartProject(id) {
    this.pm.stop(id);
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try { resolve(this.startProject(id)); } catch (err) { reject(err); }
      }, 350);
    });
  }

  getLogs(id) { return this.pm.getLogs(id); }
  clearLogs(id) { this.pm.clearLogs(id); return { ok: true }; }

  // ---------- 文件夹 ----------
  inspectFolder(folder) { return inspectFolder(folder); }
  browse(folder) { return browse(folder); }
  async chooseFolders(options) {
    if (this.pickFolders) {
      const picked = await this.pickFolders(options || {});
      return picked || [];
    }
    return []; // Web 模式使用 browse() 的内置目录选择器
  }
  supportsNativePicker() { return typeof this.pickFolders === 'function'; }

  updateSettings(patch) { const s = this.store.updateSettings(patch); this._changed(); return s; }

  // ---------- 数据目录（用户在设置里自选，重启后生效） ----------
  dataDirInfo() {
    return {
      supported: true,
      currentDir: path.dirname(this.dataFile),
      configuredDir: paths.defaultDataDir(),
      locked: !!process.env.WORKBENCH_DATA_DIR,
      configFile: paths.configFile(),
    };
  }
  setDataDir(dir) {
    const target = paths.setDataDir(dir);
    // 只复制不移动：旧数据保留为备份，重启后新目录生效
    const copied = paths.copyDataDir(path.dirname(this.dataFile), target);
    return Object.assign(this.dataDirInfo(), { target, copied, pending: path.resolve(target) !== path.resolve(path.dirname(this.dataFile)) });
  }

  // ---------- 可插拔模块：统一 RPC ----------
  /** 所有模块访问 / Agent 对话 / 生命周期管理的唯一入口，恒返回 {success,data,error} */
  async rpc(method, payload) {
    return WBCore.RPC.handle(this.kernel, method, payload);
  }

  /** 把原有项目 Store 适配成符合 query/mutate/schema 规范的外部数据源 */
  _projectsAdapter() {
    const wb = this;
    const def = require('./modules/defs/projects');
    const schema = WBCore.Schema.normalize(def.schema, def);
    return {
      query(params) {
        return WBCore.Errors.attempt(() => {
          const rows = wb.getSnapshot().projects.map((p) => ({ ...p }));
          const r = WBCore.Schema.applyQuery(rows, params || {}, schema);
          return WBCore.Errors.ok({
            items: r.items, total: r.total, moduleId: 'projects',
            aggregate: r.aggregate, groups: r.groups,
          });
        });
      },
      mutate(action, payload) {
        return WBCore.Errors.attempt(() => {
          const p = payload || {};
          if (action === 'create') return WBCore.Errors.ok(wb.createProject(p));
          if (action === 'update') return WBCore.Errors.ok(wb.updateProject(typeof p === 'string' ? p : p.id, p.patch || p));
          if (action === 'delete') return WBCore.Errors.ok(wb.deleteProject(typeof p === 'string' ? p : p.id));
          return WBCore.Errors.fail('UNKNOWN_ACTION', `项目模块不支持 ${action} 操作`);
        });
      },
    };
  }

  shutdown() { this.pm.stopAll(); this.kernel.destroy(); }
}

module.exports = { Workbench, StoreError };
