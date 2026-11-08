'use strict';
/**
 * 项目文件夹解析：批量登记时自动推断名称 / 描述 / 启动命令 / 分类。
 * 同时提供 Web 模式下的目录浏览能力（替代系统文件选择器）。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { assertFolder, StoreError } = require('./store');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'target', 'vendor', '.cache', '.idea', '.vscode',
]);

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readText(file, limit = 4000) {
  try { return fs.readFileSync(file, 'utf8').slice(0, limit); } catch { return ''; }
}

function exists(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function firstReadableParagraph(dir) {
  const candidates = ['README.md', 'readme.md', 'README', 'README.txt'];
  for (const name of candidates) {
    const text = readText(path.join(dir, name));
    if (!text) continue;
    const lines = text.split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^#{1,6}\s|^[-=]{3,}$|^!?\[|^<|^```/.test(l));
    if (lines.length) return lines[0].slice(0, 160);
  }
  return '';
}

/** 依据目录内容推断项目元信息 */
function inspectFolder(folder) {
  const dir = assertFolder(folder, '项目路径');
  const base = path.basename(dir);
  const files = new Set();
  try { fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => files.add(e.name)); } catch { /* ignore */ }

  const info = {
    path: dir,
    name: base,
    description: '',
    command: '',
    categoryHint: '其他',
    stack: '未知',
    evidence: [],
  };

  const pkg = files.has('package.json') ? readJSON(path.join(dir, 'package.json')) : null;
  if (pkg && typeof pkg === 'object') {
    info.name = String(pkg.name || base).replace(/^@[^/]+\//, '').slice(0, 120);
    info.description = String(pkg.description || '').slice(0, 160) || firstReadableParagraph(dir);
    const scripts = pkg.scripts || {};
    const preferred = ['dev', 'start', 'serve', 'develop', 'preview'];
    const picked = preferred.find((s) => scripts[s]);
    if (picked) info.command = `npm run ${picked}`;
    else if (Object.keys(scripts).length) info.command = `npm run ${Object.keys(scripts)[0]}`;
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const isWeb = ['vite', 'next', 'react', 'vue', 'nuxt', 'svelte', '@angular/core', 'tailwindcss']
      .some((d) => deps[d]);
    info.stack = isWeb ? 'Node · 前端' : 'Node.js';
    info.categoryHint = isWeb ? 'Web 应用' : '后端服务';
    info.evidence.push('package.json');
  } else if (files.has('pyproject.toml') || files.has('requirements.txt') || files.has('setup.py')) {
    info.stack = 'Python';
    info.categoryHint = '后端服务';
    info.evidence.push(files.has('pyproject.toml') ? 'pyproject.toml' : 'requirements.txt');
    const entry = ['manage.py', 'main.py', 'app.py', 'server.py'].find((f) => files.has(f));
    if (files.has('manage.py')) info.command = 'python manage.py runserver';
    else if (entry) info.command = `python ${entry}`;
    else info.command = 'python -m http.server 8000';
    const pyproject = readText(path.join(dir, 'pyproject.toml'));
    const m = pyproject.match(/^description\s*=\s*["'](.+?)["']/m);
    info.description = (m && m[1]) || firstReadableParagraph(dir);
  } else if (files.has('go.mod')) {
    info.stack = 'Go'; info.categoryHint = '后端服务';
    info.command = 'go run .'; info.evidence.push('go.mod');
    info.description = firstReadableParagraph(dir);
  } else if (files.has('Cargo.toml')) {
    info.stack = 'Rust'; info.categoryHint = '后端服务';
    info.command = 'cargo run'; info.evidence.push('Cargo.toml');
    info.description = firstReadableParagraph(dir);
  } else if (files.has('pom.xml')) {
    info.stack = 'Java/Maven'; info.categoryHint = '后端服务';
    info.command = 'mvn spring-boot:run'; info.evidence.push('pom.xml');
  } else if (files.has('composer.json')) {
    info.stack = 'PHP'; info.categoryHint = 'Web 应用';
    info.command = 'php artisan serve'; info.evidence.push('composer.json');
  } else if (files.has('Makefile')) {
    info.stack = 'Make'; info.categoryHint = '脚本工具';
    info.command = 'make'; info.evidence.push('Makefile');
  } else if ([...files].some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))) {
    info.stack = '.NET'; info.categoryHint = '后端服务';
    info.command = 'dotnet run'; info.evidence.push('*.csproj / *.sln');
  } else {
    const py = [...files].find((f) => f.endsWith('.py'));
    const js = [...files].find((f) => f.endsWith('.js') || f.endsWith('.mjs'));
    const sh = [...files].find((f) => f.endsWith('.sh') || f.endsWith('.bat') || f.endsWith('.ps1'));
    const entry = py || js || sh;
    info.stack = py ? 'Python' : js ? 'Node.js' : sh ? 'Shell' : '通用';
    info.categoryHint = '脚本工具';
    info.command = entry
      ? (py ? `python ${entry}` : js ? `node ${entry}` : entry)
      : '';
    info.description = firstReadableParagraph(dir);
    if (entry) info.evidence.push(entry);
  }

  info.description = info.description || `由 ${base} 自动识别`;
  return info;
}

/** 列出子目录，供 Web 模式「选择文件夹」对话框使用 */
function browse(folder) {
  let dir;
  if (!folder) {
    return { current: '', parent: null, entries: roots().map((p) => ({ name: p, path: p })) };
  }
  try {
    dir = assertFolder(folder, '目录');
  } catch (err) {
    throw new StoreError(err.message, 'PATH_MISSING');
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      .slice(0, 300);
  } catch (err) {
    throw new StoreError(`无法读取目录：${err.message}`, 'PATH_DENIED');
  }
  const parent = path.dirname(dir);
  return { current: dir, parent: parent === dir ? '' : parent, entries };
}

function roots() {
  const list = [os.homedir()];
  if (process.platform === 'win32') {
    for (const letter of 'CDEFG') {
      const drive = `${letter}:\\`;
      try { if (fs.statSync(drive).isDirectory()) list.push(drive); } catch { /* no drive */ }
    }
    const dev = path.join(os.homedir(), 'Documents');
    if (exists(path.join(dev, '..'))) list.push(dev);
  } else {
    list.push('/', '/workspace', '/opt');
  }
  return [...new Set(list.filter(Boolean))];
}

module.exports = { inspectFolder, browse, roots };
