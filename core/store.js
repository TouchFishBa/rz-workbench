'use strict';
/**
 * 本地 JSON 持久化层（零依赖）。
 * 数据文件: ~/.local-bench/workbench.json（由 core/paths.js 统一解析）— 原子写入（tmp + rename）避免写坏。
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DEFAULT_CATEGORIES = [
  { name: 'Web 应用', tone: 'clay' },
  { name: '后端服务', tone: 'indigo' },
  { name: '脚本工具', tone: 'sage' },
];

const PROJECT_FIELDS = ['name', 'description', 'categoryId', 'command', 'path'];
const CATEGORY_FIELDS = ['name', 'tone', 'order'];

function uid(prefix) {
  return prefix + '_' + randomUUID().replace(/-/g, '').slice(0, 12);
}

class StoreError extends Error {
  constructor(message, code = 'INVALID') {
    super(message);
    this.code = code;
  }
}

function assertFolder(value, label = '项目路径') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new StoreError(`${label}不能为空`, 'PATH_REQUIRED');
  }
  const target = path.resolve(value.trim());
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new StoreError(`${label}不存在：${target}`, 'PATH_MISSING');
  }
  if (!stat.isDirectory()) {
    throw new StoreError(`${label}必须是文件夹，不能是文件：${target}`, 'PATH_NOT_DIR');
  }
  return target;
}

function cleanText(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = this._load();
  }

  _default() {
    const t = Date.now();
    return {
      version: 1,
      categories: DEFAULT_CATEGORIES.map((c, i) => ({ ...c, id: uid('cat'), createdAt: t, order: i })),
      projects: [],
      settings: { theme: 'light', logBufferSize: 2000 },
    };
  }

  _load() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('[store] 数据文件损坏，已使用空数据：', err.message);
      }
      return this._default();
    }
    if (!parsed || !Array.isArray(parsed.projects) || !Array.isArray(parsed.categories)) {
      return this._default();
    }
    // 进程不会跨应用会话存活，恢复时一律归零
    for (const p of parsed.projects) {
      if (p.status === 'running' || p.status === 'starting') p.status = 'stopped';
    }
    parsed.settings = Object.assign({ theme: 'light', logBufferSize: 2000 }, parsed.settings);
    return parsed;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.data));
  }

  // ---------- Projects ----------
  listProjects() { return this.data.projects; }

  getProject(id) { return this.data.projects.find((p) => p.id === id) || null; }

  createProject(input) {
    const name = cleanText(input.name, 120);
    const command = cleanText(input.command, 500);
    if (!name) throw new StoreError('项目名称不能为空', 'NAME_REQUIRED');
    if (!command) throw new StoreError('启动命令不能为空', 'COMMAND_REQUIRED');
    const folder = assertFolder(input.path);
    const t = Date.now();
    const project = {
      id: uid('prj'),
      name,
      description: cleanText(input.description, 500),
      categoryId: this._validCategory(input.categoryId),
      command,
      path: folder,
      status: 'stopped',
      lastStartedAt: null,
      lastStoppedAt: null,
      lastExitCode: null,
      lastError: '',
      createdAt: t,
      updatedAt: t,
    };
    this.data.projects.push(project);
    this.save();
    return project;
  }

  updateProject(id, patch) {
    const p = this.getProject(id);
    if (!p) throw new StoreError('项目不存在', 'NOT_FOUND');
    for (const key of PROJECT_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      if (key === 'name') {
        const v = cleanText(patch.name, 120);
        if (!v) throw new StoreError('项目名称不能为空', 'NAME_REQUIRED');
        p.name = v;
      } else if (key === 'command') {
        const v = cleanText(patch.command, 500);
        if (!v) throw new StoreError('启动命令不能为空', 'COMMAND_REQUIRED');
        p.command = v;
      } else if (key === 'path') {
        p.path = assertFolder(patch.path);
      } else if (key === 'categoryId') {
        p.categoryId = this._validCategory(patch.categoryId);
      } else {
        p[key] = cleanText(patch[key], 500);
      }
    }
    p.updatedAt = Date.now();
    this.save();
    return p;
  }

  deleteProject(id) {
    const i = this.data.projects.findIndex((p) => p.id === id);
    if (i === -1) throw new StoreError('项目不存在', 'NOT_FOUND');
    this.data.projects.splice(i, 1);
    this.save();
  }

  /** 更新运行时字段（status / lastStartedAt / lastExitCode...），由进程层调用 */
  patchRuntime(id, patch) {
    const p = this.getProject(id);
    if (!p) return;
    Object.assign(p, patch);
    this.save();
  }

  _validCategory(id) {
    if (!id) return null;
    return this.data.categories.some((c) => c.id === id) ? id : null;
  }

  // ---------- Categories ----------
  listCategories() { return this.data.categories; }

  createCategory(input) {
    const name = cleanText(input.name, 60);
    if (!name) throw new StoreError('分类名称不能为空', 'NAME_REQUIRED');
    if (this.data.categories.some((c) => c.name === name)) {
      throw new StoreError('同名分类已存在', 'DUPLICATE');
    }
    const cat = {
      id: uid('cat'),
      name,
      tone: ['clay', 'indigo', 'sage', 'ochre', 'slate'].includes(input.tone) ? input.tone : 'slate',
      order: this.data.categories.length,
      createdAt: Date.now(),
    };
    this.data.categories.push(cat);
    this.save();
    return cat;
  }

  updateCategory(id, patch) {
    const c = this.data.categories.find((x) => x.id === id);
    if (!c) throw new StoreError('分类不存在', 'NOT_FOUND');
    for (const key of CATEGORY_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      if (key === 'name') {
        const v = cleanText(patch.name, 60);
        if (!v) throw new StoreError('分类名称不能为空', 'NAME_REQUIRED');
        if (this.data.categories.some((x) => x.id !== id && x.name === v)) {
          throw new StoreError('同名分类已存在', 'DUPLICATE');
        }
        c.name = v;
      } else if (key === 'tone') {
        c.tone = ['clay', 'indigo', 'sage', 'ochre', 'slate'].includes(patch.tone) ? patch.tone : c.tone;
      } else {
        c.order = Number.isFinite(Number(patch.order)) ? Number(patch.order) : c.order;
      }
    }
    this.save();
    return c;
  }

  deleteCategory(id) {
    const i = this.data.categories.findIndex((c) => c.id === id);
    if (i === -1) throw new StoreError('分类不存在', 'NOT_FOUND');
    this.data.categories.splice(i, 1);
    // 项目不删除，归入未分类
    this.data.projects.forEach((p) => { if (p.categoryId === id) p.categoryId = null; });
    this.save();
  }

  // ---------- Settings ----------
  updateSettings(patch) {
    if (patch && ['light', 'dark', 'kawaii', 'wild'].includes(patch.theme)) {
      this.data.settings.theme = patch.theme;
    }
    if (patch && patch.logBufferSize !== undefined) {
      const n = Number(patch.logBufferSize);
      if (Number.isInteger(n) && n >= 100 && n <= 20000) this.data.settings.logBufferSize = n;
    }
    this.save();
    return this.data.settings;
  }
}

module.exports = { Store, StoreError, assertFolder, uid };
