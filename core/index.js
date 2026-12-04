'use strict';
/**
 * Workbench 核心门面：所有传输层（Electron IPC / HTTP+SSE / 测试）共用的唯一 API。
 * 事件： change(snapshot) · log(line) · state(payload) · logs-cleared(projectId)
 */
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const { Store, StoreError, assertFolder } = require('./store');
const { ProcessManager } = require('./processes');
const { inspectFolder, browse, roots } = require('./parser');
const { resolveDataFile, defaultModulesDir } = require('./paths');
const paths = require('./paths');
const { controlDirectory, defaultHostRoot, ensureInstallationDirectory, initializeControl } = require('./control-storage');
const { EngineeringJobs } = require('./engineering-jobs');
const { createEngineeringRunner } = require('./engineering-runner');
const { EngineeringWorkspaces } = require('./engineering-workspaces');
const { LocalCandidateChecks } = require('./local-candidate-checks');
const { createReleaseDriver } = require('./engineering-release');
const { createKernel, WBCore } = require('./modules');
const { Skills } = require('./skills');

class Workbench extends EventEmitter {
  constructor({ dataFile, modulesDir, controlRoot, migrateFrom = [], bufferSize, seedSamples, engineeringRunner, browserProbe, imageProbe, releaseDriver, onReleaseHandoff, desktopSkills = false, balanceKeyStore } = {}) {
    super();
    // 业务数据沿用现有目录；授权和恢复材料由宿主单独保管。
    const installed = paths.installedStorage();
    if (installed) ensureInstallationDirectory(installed);
    this.dataFile = dataFile || resolveDataFile(migrateFrom);
    this.modulesDir = modulesDir || (dataFile ? path.join(path.dirname(dataFile), 'modules') : defaultModulesDir());
    const workspaceRoot = paths.projectRoot();
    const sourceRoot = paths.sourceProjectRoot();
    const dataDir = path.dirname(this.dataFile);
    this._controlOptions = {
      controlRoot: controlRoot || process.env.WORKBENCH_CONTROL_DIR || (installed && path.join(installed, 'control')),
      workspaceRoot, isControlKey: WBCore.Storage.isControlKey,
      migrateLegacyControl: !installed || fs.existsSync(path.join(installed, '.legacy-preserved')),
    };
    const legacyModulesDir = installed && dataDir === path.join(installed, 'data') ? path.join(workspaceRoot, 'data', 'modules') : null;
    const legacyData = [...paths.legacyCandidates(), ...migrateFrom].filter(Boolean).flatMap((file) => [
      file, ...['modules', 'logs', 'backups'].map((name) => path.join(path.dirname(file), name)),
    ]);
    this.controlDir = initializeControl({ ...this._controlOptions, modulesDir: this.modulesDir, dataDir, legacyModulesDir });
    this._pendingDataDirs = new Set();
    // 工程任务跟随工作区，业务数据目录切换后仍可追踪原任务。
    this.engineeringDir = path.join(controlDirectory(workspaceRoot, workspaceRoot, this._controlOptions.controlRoot), 'engineering');
    const releases = releaseDriver === undefined ? createReleaseDriver({
      root: process.env.WORKBENCH_RELEASE_ARTIFACTS || path.join(defaultHostRoot(), 'release-artifacts'), onHandoff: onReleaseHandoff,
    }) : releaseDriver;
    let runner = engineeringRunner;
    let runnerError;
    if (runner === undefined) {
      try { runner = createEngineeringRunner(); }
      catch (err) { runnerError = err.message; }
    }
    this.engineering = new EngineeringJobs({
      adapter: new WBCore.Storage.FsAdapter(this.engineeringDir),
      runner, runnerError, defaultWorkspace: sourceRoot, emit: () => this.emit('engineering-change', {}),
      releaseDriver: releases,
      localChecks: process.platform === 'win32'
        ? new LocalCandidateChecks({ root: path.join(this.engineeringDir, 'local-checks'), browserProbe, imageProbe }) : null,
      workspaces: new EngineeringWorkspaces({
        root: path.join(this.engineeringDir, 'workspaces'),
        protectedPaths: () => [
          this._controlOptions.controlRoot, defaultHostRoot(), installed, releases?.root, releases?.target, paths.configFile(), this.dataFile, this.modulesDir,
          ...(sourceRoot ? ['data', 'workbench.path.json', 'key.md'].map(name => path.join(sourceRoot, name)) : []),
          path.join(workspaceRoot, 'data'), ...paths.legacyModuleDirs().map((dir) => path.dirname(dir)), ...legacyData,
          path.join(dataDir, 'logs'), path.join(dataDir, 'backups'),
          ...[...this._pendingDataDirs].flatMap((dir) => ['workbench.json', 'modules', 'logs', 'backups'].map((name) => path.join(dir, name))),
        ].filter(Boolean),
      }),
    });
    this.skills = desktopSkills && process.platform === 'win32' ? new Skills({
      adapter: new WBCore.Storage.FsAdapter(path.join(this.controlDir, 'skills')),
      engineering: this.engineering, defaultWorkspace: sourceRoot,
    }) : null;
    this.store = new Store(this.dataFile);
    this.pm = new ProcessManager({ bufferSize: bufferSize || this.store.data.settings.logBufferSize || 2000 });
    /** @type {null | () => Promise<string[]>} Electron 注入的系统目录选择器 */
    this.pickFolders = null;

    // 可插拔模块内核：与旧项目数据并存，模块数据独立落在 <dataDir>/modules/
    this.kernel = createKernel({
      dataDir: this.modulesDir,
      controlAdapter: new WBCore.Storage.FsAdapter(this.controlDir),
      seedSamples,
      workspaceRoot: path.resolve(__dirname, '..'),
      workspaceId: 'default',
      userId: 'local-user',
      fileIO: this._workspaceFileIO(),
      logIO: this._logIO(),
      adapters: { projects: this._projectsAdapter() },
      // 宿主能力（仅 Node 环境注入）：让三种传输层共用同一个数据目录 RPC
      host: {
        engineering: this.engineering,
        skills: this.skills,
        balanceKeys: balanceKeyStore?.(this.controlDir),
        dataDirInfo: () => this.dataDirInfo(),
        setDataDir: (dir) => this.setDataDir(dir),
        getSettings: () => ({ ...this.store.data.settings }),
        updateSettings: (patch) => this.updateSettings(patch),
        backupIO: this._backupIO(),
        processLogStats: () => ({
          projects: this.pm.logs.size,
          lines: [...this.pm.logs.values()].reduce((n, buf) => n + buf.length, 0),
        }),
        clearProcessLogs: () => { for (const id of [...this.pm.logs.keys()]) this.pm.clearLogs(id); },
        runtimeInfo: () => ({
          supported: true,
          platform: process.platform,
          nodeVersion: process.version,
          uptimeMs: Math.round(process.uptime() * 1000),
          projectCount: this.store.listProjects().length,
          runningProjects: this.pm.runningIds().length,
          upcomingReminders: this.kernel.reminders ? this.kernel.reminders.upcoming(24).length : 0,
          pendingProposals: this.kernel.agent.pending.size,
          brainCacheAgeMs: this.kernel.agent._lastBrainTest ? Date.now() - this.kernel.agent._lastBrainTest.at : null,
          dataFile: this.dataFile,
        }),
      },
      // 内核事件统一经 Workbench 事件总线广播：提醒、流式 token 等三种传输层共用
      onEvent: (type, payload) => this.emit(type, payload),
      onReminder: (type, payload) => this.emit(type, payload),
    });
    this.registry = this.kernel.registry;
    this.kernel.registry.on(() => this._changed());
    this.kernel.reminders.start();
    this.engineering.start();

    this.pm.on('log', (line) => {
      // 进程日志持久化（best-effort）：重启后也能问「上周三有没有报错」
      if (this.kernel.logstore) {
        try { this.kernel.logstore.appendLog(line.projectId, line); } catch { /* 落盘失败不影响实时日志 */ }
      }
      this.emit('log', line);
    });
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
   * 通用文件工具逐段检查真实路径，包含目标尚未创建时的父目录。
   * Node 的路径式 API 无法锁住父目录。防止其它进程并发替换目录仍依赖运行器隔离。
   */
  _workspaceFileIO() {
    const fs = require('node:fs');
    const { randomUUID } = require('node:crypto');
    const { validatePath, pathKey } = WBCore.Workspace;
    const E = WBCore.Errors;
    const root = path.resolve(__dirname, '..');
    const inArchive = process.versions.electron && path.basename(root) === 'app.asar';
    const disk = inArchive ? require('original-fs') : fs;
    const realpath = inArchive ? fs.realpathSync : disk.realpathSync.native;
    const realRoot = disk.realpathSync.native(root);
    const lstat = (file, layer = fs) => {
      try { return layer.lstatSync(file, { bigint: true, throwIfNoEntry: false }); }
      catch (err) { if (err.code !== 'ENOENT') throw err; return undefined; }
    };
    const rootStat = lstat(realRoot, disk);
    const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
    const relative = (base, file) => path.relative(base, file).split(path.sep).join('/');
    const denied = (message) => E.raise('PATH_ESCAPE_DENIED', message);

    // 配置位置可能自身经过链接，也可能还未生成文件。保护字面位置和实际落点。
    const canonical = (file) => {
      try {
        return disk.realpathSync.native(file);
      } catch (err) {
        const parent = path.dirname(file);
        if (err.code !== 'ENOENT' || parent === file) throw err;
        return path.join(canonical(parent), path.basename(file));
      }
    };
    const privatePaths = () => {
      const files = [paths.configFile(), path.join(root, 'key.md')];
      const dirs = [this.controlDir, this.engineeringDir].filter(Boolean);
      if (this.dataFile) {
        const base = path.dirname(this.dataFile);
        files.push(this.dataFile);
        dirs.push(path.join(base, 'logs'), path.join(base, 'backups'));
      }
      if (this.modulesDir) dirs.push(this.modulesDir);
      for (const dir of this._pendingDataDirs || []) {
        files.push(path.join(dir, 'workbench.json'));
        dirs.push(path.join(dir, 'modules'), path.join(dir, 'logs'), path.join(dir, 'backups'));
      }
      const inside = (pathsToCheck) => pathsToCheck.flatMap((file) => {
        const absolute = path.resolve(file);
        return [relative(root, absolute), relative(realRoot, canonical(absolute))]
          .filter((name) => name !== '..' && !name.startsWith('../') && !path.isAbsolute(name))
          .map(pathKey);
      });
      return { files: inside(files), dirs: inside(dirs) };
    };

    const check = (name, policy, options) => {
      const result = validatePath(name, options);
      if (!E.isOk(result)) E.raise(result.error.code, result.error.message);
      const key = pathKey(result.data);
      if (policy.dirs.some((dir) => !dir || key === dir || key.startsWith(`${dir}/`)) ||
          policy.files.some((file) => key === file || key.startsWith(`${file}/`) ||
            (key.startsWith(`${file}.`) && /^\.\d+\.tmp$/.test(key.slice(file.length))))) {
        E.raise('PERMISSION_DENIED', '通用文件工具不可访问宿主数据或控制文件');
      }
      return result.data;
    };

    // Electron 的虚拟目录可能把 unpacked 文件交给宿主文件系统。只读取归档内的文件。
    const hasUnpackedFile = (name) => {
      let file = `${realRoot}.unpacked`;
      for (const part of name.split('/')) {
        const stat = lstat(file, disk);
        if (!stat) return false;
        if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
        file = path.join(file, part);
      }
      return !!lstat(file, disk);
    };

    const locate = (rel, policy, { allowEmpty = false, makeDirs = false, forWrite = false } = {}) => {
      const name = check(rel, policy, { allowEmpty });
      if (inArchive && forWrite) E.raise('PERMISSION_DENIED', '已打包的应用目录为只读');
      const currentRoot = lstat(realRoot, disk);
      const rootIsValid = inArchive ? currentRoot?.isFile() && Number(currentRoot.nlink) === 1 : currentRoot?.isDirectory();
      if (!rootIsValid || !sameFile(rootStat, currentRoot) || disk.realpathSync.native(realRoot) !== realRoot) {
        denied('工作区根目录已变化');
      }
      let parent = realRoot;
      let stat = inArchive ? null : currentRoot;
      const parts = name ? name.split('/') : [];
      for (const [i, part] of parts.entries()) {
        const candidate = path.join(parent, part);
        const last = i === parts.length - 1;
        stat = lstat(candidate);
        if (!stat && makeDirs && !last) {
          try { fs.mkdirSync(candidate); } catch (err) { if (err.code !== 'EEXIST') throw err; }
          stat = lstat(candidate);
          if (!stat) denied('新建目录在校验前已变化');
        }
        if (!stat) return { file: path.join(parent, ...parts.slice(i)), stat: null };
        if (stat.isSymbolicLink() || (!inArchive && stat.dev !== currentRoot.dev) ||
            (!stat.isDirectory() && (!stat.isFile() || Number(stat.nlink) > 1))) {
          denied('不允许访问链接、跨卷路径或特殊文件');
        }
        if (!last && !stat.isDirectory()) denied('路径中间段必须是目录');
        const actual = realpath(candidate);
        if (path.dirname(actual) !== parent || pathKey(path.basename(actual)) !== pathKey(part) ||
            (!inArchive && !sameFile(stat, lstat(actual)))) {
          denied('不允许访问路径别名或重解析目标');
        }
        check(relative(realRoot, path.join(actual, ...parts.slice(i + 1))), policy);
        parent = actual;
      }
      if (inArchive && stat?.isFile() && hasUnpackedFile(relative(realRoot, parent))) denied('不允许访问归档外的文件');
      return { file: parent, stat };
    };

    const c = fs.constants;
    const noFollow = c.O_NOFOLLOW || 0;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const decode = (bytes) => {
      try { return decoder.decode(bytes); }
      catch { E.raise('VALIDATION_ERROR', '通用文件工具只能处理有效 UTF-8 文本'); }
    };
    const readFile = (entry) => {
      if (!entry.stat.isFile()) denied('文件工具只能打开普通文件');
      const fd = fs.openSync(entry.file, c.O_RDONLY | noFollow | (c.O_NONBLOCK || 0));
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || Number(stat.nlink) !== 1 || !sameFile(stat, entry.stat)) {
          denied('文件在打开时已变化');
        }
        return decode(fs.readFileSync(fd));
      } finally { fs.closeSync(fd); }
    };

    return {
      check(rel, options) { locate(rel, privatePaths(), options); },
      read(rel) {
        const entry = locate(rel, privatePaths());
        if (!entry.stat) return null;
        if (inArchive) return decode(fs.readFileSync(entry.file));
        return readFile(entry);
      },
      write(rel, text, expected) {
        const entry = locate(rel, privatePaths(), { forWrite: true, makeDirs: true });
        if (entry.stat) {
          if (!entry.stat.isFile()) denied('文件工具只能改写普通文件');
          fs.accessSync(entry.file, c.W_OK);
        }
        if (expected !== undefined && (entry.stat ? readFile(entry) : null) !== expected) {
          E.raise('CONFLICT', '目标文件在写入前已变化，请重新读取后再试');
        }
        const dir = path.dirname(entry.file);
        const parentStat = lstat(dir);
        const temp = path.join(dir, `.wb-file-${randomUUID()}.tmp`);
        const fd = fs.openSync(temp, c.O_WRONLY | c.O_CREAT | c.O_EXCL | noFollow, 0o600);
        let tempStat;
        const verifiedTemp = () => {
          const stat = lstat(temp);
          return sameFile(tempStat, stat) && stat.isFile() && Number(stat.nlink) === 1;
        };
        try {
          try {
            tempStat = fs.fstatSync(fd, { bigint: true });
            if (!sameFile(parentStat, lstat(dir)) || !verifiedTemp()) denied('目标目录在写入时已变化');
            fs.writeFileSync(fd, String(text), 'utf8');
            const mode = entry.stat ? Number(entry.stat.mode & 0o777n) : 0o666 & ~process.umask();
            fs.fchmodSync(fd, mode);
          } finally { fs.closeSync(fd); }

          const current = locate(rel, privatePaths(), { forWrite: true });
          const sameTarget = entry.stat ? sameFile(entry.stat, current.stat) : !current.stat;
          if (current.file !== entry.file || !sameTarget || !sameFile(parentStat, lstat(dir)) || !verifiedTemp()) {
            denied('目标路径在写入时已变化');
          }
          if (entry.stat && (entry.stat.size !== current.stat.size || entry.stat.mtimeNs !== current.stat.mtimeNs ||
              entry.stat.ctimeNs !== current.stat.ctimeNs)) {
            E.raise('TRANSACTION_FAILED', '目标文件在写入时已被修改');
          }
          fs.renameSync(temp, entry.file);
          tempStat = null;
          return true;
        } finally {
          if (tempStat && sameFile(tempStat, lstat(temp))) fs.unlinkSync(temp);
        }
      },
      remove(rel) {
        const { file, stat } = locate(rel, privatePaths(), { forWrite: true });
        if (!stat) return false;
        if (!stat.isFile()) denied('文件工具只能删除普通文件');
        fs.unlinkSync(file);
        return true;
      },
      exists(rel) { return !!locate(rel, privatePaths()).stat; },
      list(prefix) {
        const policy = privatePaths();
        const base = locate(prefix, policy, { allowEmpty: true });
        const out = [];
        const walk = (dir) => {
          for (const name of fs.readdirSync(dir)) {
            if (name.includes('\\') || ['node_modules', 'dist'].includes(name.toLowerCase())) continue;
            let entry;
            try { entry = locate(relative(realRoot, path.join(dir, name)), policy); }
            catch (err) {
              if (['PATH_ESCAPE_DENIED', 'AUDIT_PROTECTED', 'PERMISSION_DENIED', 'ENOENT', 'EACCES', 'EPERM'].includes(err.code)) continue;
              throw err;
            }
            if (entry.stat?.isDirectory()) walk(entry.file);
            else if (entry.stat) out.push(relative(realRoot, entry.file));
          }
        };
        if (base.stat?.isDirectory() || (inArchive && base.file === realRoot)) walk(base.file);
        return out;
      },
    };
  }

  /** 设置快照保存在宿主存储，复用原子写入适配器。 */
  _backupIO() {
    const adapter = new WBCore.Storage.FsAdapter(path.join(this.controlDir, 'backups'));
    const key = (name) => {
      const s = String(name);
      if (!/^settings-[\w-]+\.json$/.test(s)) throw new Error('非法备份文件名');
      return s.slice(0, -5);
    };
    return {
      write(name, text) { adapter.set(key(name), text); },
      read(name) { return adapter.get(key(name)); },
      list(prefix) { return adapter.keys().map((k) => `${k}.json`).filter((name) => /^settings-[\w-]+\.json$/.test(name) && name.startsWith(prefix)); },
    };
  }

  /** 日志持久化的受控 IO：只落在数据目录的 logs/ 下，路径白名单 + 越界拒绝 */
  _logIO() {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = () => path.dirname(this.dataFile);
    const abs = (rel) => {
      const s = String(rel).replace(/\\/g, '/');
      if (!/^[a-zA-Z0-9_./-]+$/.test(s) || s.split('/').includes('..')) throw new Error('非法日志路径');
      const p = path.resolve(root(), s);
      if (p !== root() && !p.startsWith(root() + path.sep)) throw new Error('日志路径越界');
      return p;
    };
    return {
      append(rel, line) {
        const p = abs(rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.appendFileSync(p, `${line}\n`, 'utf8');
        return fs.statSync(p).size;
      },
      read(rel) {
        try { return fs.readFileSync(abs(rel), 'utf8'); }
        catch (err) { if (err.code === 'ENOENT') return null; throw err; }
      },
      size(rel) {
        try { return fs.statSync(abs(rel)).size; } catch { return 0; }
      },
      list(prefix) {
        const base = prefix ? abs(prefix) : root();
        const out = [];
        const walk = (dir) => {
          let entries = [];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else out.push(path.relative(root(), p).replace(/\\/g, '/'));
          }
        };
        try { if (fs.statSync(base).isDirectory()) walk(base); } catch { /* 目录不存在返回空 */ }
        return out;
      },
      remove(rel) {
        try { fs.unlinkSync(abs(rel)); return true; }
        catch (err) { if (err.code === 'ENOENT') return false; throw err; }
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
    let copied = 0;
    const target = paths.setDataDir(dir, (dataDir) => {
      const fs = require('node:fs');
      const modulesDir = path.join(dataDir, 'modules');
      const hasData = fs.existsSync(path.join(dataDir, 'workbench.json')) ||
        (fs.existsSync(modulesDir) && fs.readdirSync(modulesDir).some((name) => name.endsWith('.json')));
      initializeControl({ ...this._controlOptions, modulesDir, dataDir, fromControl: hasData ? null : this.controlDir });
      copied = paths.copyDataDir(path.dirname(this.dataFile), dataDir, {
        modulesDir: this.modulesDir,
        skipModule: (name) => WBCore.Storage.isControlKey(path.basename(name, '.json')),
      });
    });
    this._pendingDataDirs.add(target);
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

  /** 应用退出：先等所有项目进程树结束，再销毁内核。幂等，Electron / Web 可重复调用 */
  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shutdownPromise = (async () => {
      let result = { stopped: 0, remaining: 0 };
      await this.engineering.stop();
      try { result = await this.pm.stopAll(); } catch { /* 清理失败也要继续退出 */ }
      if (this.pm.runningIds().length) this.pm.killAllSync();
      this.kernel.destroy();
      return result;
    })();
    return this._shutdownPromise;
  }
}

module.exports = { Workbench, StoreError };
