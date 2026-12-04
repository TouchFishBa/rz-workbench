'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StoreError } = require('./store');
require('./modules/errors');
require('./modules/util');
const { validatePath } = require('./modules/workspace');

const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;
const PACKAGE_NAME = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i;
const REGISTRY_ALIAS = /^npm:((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)(?:@(.+))?$/i;
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function invalid(message) { throw new StoreError(message, 'INVALID_PARAMS'); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function registryVersion(spec) {
  return /^[0-9A-Za-z.*^~<>=|+\s-]+$/.test(spec) && !/^\s*\./.test(spec);
}

function registrySpec(spec) {
  if (typeof spec !== 'string') return false;
  if (!spec.startsWith('npm:')) return registryVersion(spec);
  const alias = REGISTRY_ALIAS.exec(spec);
  return !!alias && alias[1].split('/').every((part) => part !== '.' && part !== '..') &&
    (alias[2] === undefined || registryVersion(alias[2]));
}

function packageLocation(value) {
  const safe = validatePath(value, { protectWorkbenchData: false });
  if (!safe.success || safe.data !== value || value.length > 1024) return false;
  const parts = value.split('/');
  for (let i = 0; i < parts.length;) {
    if (parts[i++] !== 'node_modules' || !parts[i]) return false;
    let name = parts[i++];
    if (name.startsWith('@')) name += `/${parts[i++] || ''}`;
    if (!PACKAGE_NAME.test(name) || name.split('/').some((part) => part.length > 214)) return false;
  }
  return true;
}

function readJson(files, name) {
  const bytes = files.find((file) => file.path === name)?.bytes;
  if (!bytes || bytes.length > 4 * 1024 * 1024) invalid(`候选修订需要有效的 ${name}（最大 4 MiB）`);
  try { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { invalid(`${name} 不是有效 JSON`); }
}

function buildInputs(candidate, script = 'build', { installOnly = false } = {}) {
  if (!installOnly && (typeof script !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,63}$/.test(script))) invalid('请输入 package.json 中的 npm 脚本名');
  const manifest = readJson(candidate.files, 'package.json');
  const lock = readJson(candidate.files, 'package-lock.json');
  if (!object(manifest)) invalid('package.json 必须为 JSON 对象');
  if (!installOnly && (!object(manifest.scripts) || !Object.hasOwn(manifest.scripts, script) ||
      typeof manifest.scripts[script] !== 'string' || !manifest.scripts[script].trim())) invalid(`package.json 未定义 ${script} 脚本`);
  if (manifest.workspaces || manifest.overrides || candidate.files.some(({ path: name }) => /(?:^|\/)(?:\.npmrc|npm-shrinkwrap\.json|\.npm-extension\.(?:cjs|mjs))$/i.test(name))) {
    invalid('离线构建支持单项目 package-lock.json，请移除工作区、依赖覆写或候选自带的 npm 配置');
  }
  if (!object(lock) || ![2, 3].includes(lock.lockfileVersion) || !object(lock.packages) || !object(lock.packages[''])) {
    invalid('离线构建需要 npm v2/v3 格式的 package-lock.json');
  }
  const rows = Object.entries(lock.packages);
  if (rows.length > 3001) invalid('锁文件最多支持 3000 项依赖');
  const digests = new Set();
  for (const [name, info] of rows) {
    if (!object(info)) invalid('锁文件中存在无效的依赖项');
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      if (info[key] === undefined) continue;
      if (!object(info[key]) || Object.entries(info[key]).some(([pkg, spec]) => !PACKAGE_NAME.test(pkg) || !registrySpec(spec))) {
        invalid('锁文件只接受 npm 注册表版本、版本范围或注册表别名');
      }
    }
    if (!name) continue;
    if (!packageLocation(name) || info.link || info.inBundle || !SEMVER.test(info.version || '')) invalid('锁文件包含链接、本地包或无效安装路径');
    let tarball;
    try { tarball = new URL(info.resolved); } catch { invalid('依赖缺少 npm 注册表下载地址'); }
    if (tarball.origin !== 'https://registry.npmjs.org' || tarball.username || tarball.password || tarball.search || tarball.hash ||
        !/^(?:\/@[a-z0-9_.-]+)?\/[a-z0-9_.-]+\/-\/[a-z0-9_.+~-]+\.tgz$/i.test(tarball.pathname)) {
      invalid('离线构建仅接受官方 npm 注册表的包');
    }
    const match = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(info.integrity || '');
    const hash = match && Buffer.from(match[1], 'base64');
    if (!hash || hash.length !== 64 || hash.toString('base64') !== match[1]) invalid('注册表依赖缺少有效的 SHA-512 完整性摘要');
    digests.add(hash.toString('hex'));
  }
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const specs = manifest[key] || {};
    const locked = lock.packages[''][key] || {};
    if (!object(specs) || Object.keys(specs).length !== Object.keys(locked).length ||
        Object.entries(specs).some(([name, version]) => !Object.hasOwn(locked, name) || locked[name] !== version)) {
      invalid(`package.json 与 package-lock.json 的 ${key} 不一致`);
    }
  }
  return { script, digests: [...digests] };
}

function within(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function equalPath(left, right) { return path.relative(left, right) === ''; }

function readCacheBlob(file, stat) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) return null;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const length = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!length) return null;
      offset += length;
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

function seedNpm(runtimeDir, node, env, input, sourceDir) {
  const npmDir = path.join(path.dirname(node), 'node_modules', 'npm');
  const realNpm = fs.realpathSync.native(npmDir);
  if (!equalPath(npmDir, realNpm) || (sourceDir && within(sourceDir, realNpm)) || !fs.existsSync(path.join(realNpm, 'bin', 'npm-cli.js'))) {
    throw new StoreError('需要与可信 node.exe 同一安装目录下的 npm', 'METHOD_NOT_ALLOWED');
  }
  let entries = 0;
  let npmBytes = 0;
  function copyNpm(source, target) {
    for (const item of fs.readdirSync(source, { withFileTypes: true })) {
      if (++entries > 10000) throw new StoreError('本机 npm 工具目录超过上限', 'METHOD_NOT_ALLOWED');
      // Installed Windows npm distributions can contain generated command shims that the CLI does not load.
      if (item.name === '.bin') continue;
      const file = path.join(source, item.name);
      const destination = path.join(target, item.name);
      const stat = fs.lstatSync(file);
      if (!equalPath(fs.realpathSync.native(file), file) || stat.isSymbolicLink()) throw new StoreError('本机 npm 工具目录包含链接', 'METHOD_NOT_ALLOWED');
      if (stat.isDirectory()) { fs.mkdirSync(destination); copyNpm(file, destination); }
      else if (stat.isFile() && stat.nlink === 1 && (npmBytes += stat.size) <= 64 * 1024 * 1024) {
        fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
      } else throw new StoreError('本机 npm 工具目录无法安全复制', 'METHOD_NOT_ALLOWED');
    }
  }

  const cache = env.WORKBENCH_LOCAL_NPM_CACHE || env.npm_config_cache || env.NPM_CONFIG_CACHE ||
    path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'npm-cache');
  if (!path.isAbsolute(cache)) invalid('本机 npm 缓存需为绝对路径');
  const cacheDir = path.resolve(cache);
  if (sourceDir && within(sourceDir, cacheDir)) invalid('本机 npm 缓存必须位于工作区以外');
  const targetCache = path.join(runtimeDir, 'cache');
  fs.mkdirSync(targetCache);
  let cachedBytes = 0;
  let missing = 0;
  for (const digest of input.digests) {
    const rel = path.join('_cacache', 'content-v2', 'sha512', digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
    const file = path.join(cacheDir, rel);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !equalPath(fs.realpathSync.native(file), file)) { missing++; continue; }
    cachedBytes += stat.size;
    if (cachedBytes > MAX_CACHE_BYTES) throw new StoreError('锁定依赖的缓存超过 256 MiB', 'METHOD_NOT_ALLOWED');
    const bytes = readCacheBlob(file, stat);
    if (!bytes || createHash('sha512').update(bytes).digest('hex') !== digest) { missing++; continue; }
    const target = path.join(targetCache, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx' });
  }
  if (missing) throw new StoreError(`本机 npm 缓存缺失或损坏（${missing}/${input.digests.length} 个锁定包）。先准备完整缓存后重试。`, 'METHOD_NOT_ALLOWED');
  const targetNpm = path.join(runtimeDir, 'npm');
  fs.mkdirSync(targetNpm);
  copyNpm(realNpm, targetNpm);
}

function buildOutputPath(input = 'dist', files = []) {
  const checked = typeof input === 'string' && validatePath(input, { protectWorkbenchData: false });
  if (!checked?.success || checked.data !== input || input.length > 200 || /%(?:2e|2f|5c|25|3a)|~\d/i.test(input) ||
      input.split('/').some((part) => part === '..' || /^node_modules$/i.test(part))) invalid('构建产物目录须为候选副本内的安全相对路径');
  const output = input.toUpperCase();
  if (files.some(({ path: name }) => {
    const file = name.toUpperCase();
    return file === output || file.startsWith(`${output}/`) || output.startsWith(`${file}/`);
  })) invalid('构建产物目录必须与候选中的已有文件分开');
  return input;
}

function collectArtifacts(project, outputDir) {
  const files = [];
  let total = 0;
  const source = path.join(project, outputDir);
  const verify = (entry) => {
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!equalPath(fs.realpathSync.native(entry), entry) || !within(project, entry) || stat.isSymbolicLink()) {
      throw new StoreError('构建产物包含重解析点', 'PATH_ESCAPE_DENIED');
    }
    return stat;
  };
  let visits = 0;
  function walk(dir) {
    const stat = verify(dir);
    if (!stat) return;
    if (!stat.isDirectory()) invalid('构建产物位置不是目录');
    for (const item of fs.readdirSync(dir)) {
      if (++visits > 4000) invalid('构建产物超过 4000 个条目');
      const file = path.join(dir, item);
      const entry = verify(file);
      if (!entry) invalid('构建产物在校验期间发生变化');
      if (entry.isDirectory()) { walk(file); continue; }
      if (!entry.isFile() || entry.nlink !== 1) invalid('构建产物包含特殊文件或硬链接');
      total += entry.size;
      if (total > MAX_ARTIFACT_BYTES) invalid('构建产物超过 128 MiB');
      const bytes = fs.readFileSync(file);
      if (bytes.length !== entry.size) invalid('构建产物在校验期间发生变化');
      files.push({ path: path.relative(source, file).split(path.sep).join('/'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
  let current = project;
  if (!verify(current)?.isDirectory()) invalid('构建工作目录不可用');
  for (const part of outputDir.split('/')) {
    current = path.join(current, part);
    const info = verify(current);
    if (!info) break;
    if (!info.isDirectory()) invalid('构建产物位置不是目录');
  }
  walk(source);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { artifactCount: files.length, artifacts: files.slice(0, 200), artifactManifestId: createHash('sha256').update(JSON.stringify(files)).digest('hex') };
}

module.exports = { buildInputs, buildOutputPath, seedNpm, collectArtifacts };
