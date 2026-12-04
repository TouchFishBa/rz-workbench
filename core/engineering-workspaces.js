'use strict';

const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { StoreError } = require('./store');
const { makeTempDir } = require('./native-path');
require('./modules/errors');
require('./modules/util');
const { validatePath, pathKey } = require('./modules/workspace');

const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const WINDOWS = process.platform === 'win32';
const SKIP = new Set(['.svn', '.hg', 'node_modules', 'dist']);
const MAX_FILES = 4000;
const MAX_ENTRIES = 16_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_WORKSPACE_BYTES = 32 * 1024 * 1024;
const MAX_PATCH_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_PATH = 1024;
const MAX_RESULTS = 100;
const MAX_READ_CHARS = 32_768;
const MAX_DIFF_CHARS = 16_384;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fail(code, message) { throw new StoreError(message, code); }
function unsafe(message) { fail('PATH_ESCAPE_DENIED', message); }
function invalid(message) { fail('INVALID_PARAMS', message); }
function limit(message) { fail('VALIDATION_ERROR', message); }
function conflict(message) { fail('CONFLICT', message); }
function missing(message) { fail('NOT_FOUND', message); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function stat(file) { return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }); }
function identity(entry) { return `${entry.dev}:${entry.ino}`; }
function sameFile(a, b) { return !!a && !!b && a.dev === b.dev && a.ino === b.ino; }
function sameBytes(a, b) { return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs; }

function contains(parent, child) {
  const base = pathKey(parent);
  const name = pathKey(child);
  return name === base || name.startsWith(base + (base.endsWith(path.sep) ? '' : path.sep));
}

function relativeName(raw, { prefix = false, host = false } = {}) {
  if (typeof raw !== 'string' || raw.length > MAX_PATH) unsafe('工程路径必须是有效的相对路径');
  const name = prefix && raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const result = validatePath(name, { allowEmpty: prefix, protectWorkbenchData: false });
  if (!result.success && (!host || result.error.code === 'PATH_ESCAPE_DENIED')) fail(result.error.code, result.error.message);
  const parts = name.split('/');
  if (name.includes('\\') || /%(?:2e|2f|5c|25|3a)/i.test(name) || parts.some((part) =>
    part === '.' || part === '..' || part.length > 255 || /~\d+(?:\.|$)/.test(part) || /[\uD800-\uDFFF]/u.test(part))) {
    unsafe('工程路径不能使用路径别名');
  }
  if (!host && parts.some((part) => SKIP.has(pathKey(part)))) {
    fail('PERMISSION_DENIED', '工程工作区不包含依赖缓存或生成目录');
  }
  return name;
}

function absoluteFolder(raw, options) {
  if (typeof raw !== 'string' || !path.isAbsolute(raw) || (WINDOWS && !/^[A-Za-z]:[\\/]/.test(raw))) {
    unsafe('工程文件夹必须是本地绝对路径');
  }
  const name = WINDOWS ? raw.replaceAll('/', '\\') : raw;
  const anchor = path.parse(name).root;
  const remainder = name.slice(anchor.length).replace(WINDOWS ? /\\$/ : /\/$/, '');
  if (!remainder) unsafe('不能选择磁盘根目录');
  relativeName(remainder.split(path.sep).join('/'), options);
  return path.join(anchor, remainder);
}

function actualPath(file, entry) {
  const actual = fs.realpathSync.native(file);
  const matches = WINDOWS ? pathKey(actual) === pathKey(file) : actual === file;
  if (!matches || !sameFile(entry, stat(actual))) {
    unsafe('工程工作区不能访问路径别名或重解析目标');
  }
  return actual;
}

function safeEntry(file, volume, expectedDirectory = false) {
  const entry = stat(file);
  if (!entry) return null;
  if (entry.isSymbolicLink() || (volume !== null && entry.dev !== volume) ||
      (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1n || expectedDirectory))) {
    unsafe('工程工作区不能访问链接、跨卷路径或特殊文件');
  }
  actualPath(file, entry);
  return entry;
}

function walkAbsolute(dir, create = false) {
  const anchor = path.parse(dir).root;
  let current = anchor;
  let entry = safeEntry(anchor, null, true);
  if (!entry) return null;
  const volume = entry.dev;
  for (const part of dir.slice(anchor.length).split(path.sep)) {
    current = path.join(current, part);
    entry = safeEntry(current, volume, true);
    if (!entry && create) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
      entry = safeEntry(current, volume, true);
    }
    if (!entry) return null;
  }
  return entry;
}

function readBytes(file, entry, maxBytes) {
  if (!entry?.isFile()) unsafe('只能读取普通工程文件');
  if (entry.size > BigInt(maxBytes)) limit('文件大小超过工程工作区上限');
  const c = fs.constants;
  const fd = fs.openSync(file, c.O_RDONLY | (c.O_NOFOLLOW || 0) | (c.O_NONBLOCK || 0));
  try {
    const current = fs.fstatSync(fd, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || !sameBytes(entry, current)) conflict('工程文件在读取时已变化');
    actualPath(file, current);
    const bytes = Buffer.alloc(Number(current.size));
    let offset = 0;
    while (offset < bytes.length) {
      const size = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!size) conflict('工程文件在读取时已变化');
      offset += size;
    }
    if (!sameBytes(current, fs.fstatSync(fd, { bigint: true }))) conflict('工程文件在读取时已变化');
    actualPath(file, current);
    return bytes;
  } finally { fs.closeSync(fd); }
}

// Used for imported Skills and for the writable, disposable Skill candidate.
function readPlainTree(directory, { maxFiles, maxBytes, maxFileBytes, tolerateMissing = false } = {}) {
  const root = absoluteFolder(directory, { host: true });
  const top = walkAbsolute(root);
  if (!top && tolerateMissing) return [];
  if (!top) missing('找不到目录');
  const files = [];
  let total = 0, entries = 0;
  function visit(dir, prefix, expected) {
    actualPath(dir, expected);
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++entries > maxFiles * 4) limit('目录项过多');
      const name = relativeName(prefix + item.name);
      const file = path.join(dir, item.name);
      const entry = safeEntry(file, top.dev);
      if (entry?.isDirectory()) visit(file, name + '/', entry);
      else {
        if (files.length >= maxFiles) limit('文件数量超出上限');
        const bytes = readBytes(file, entry, Math.min(maxFileBytes, maxBytes - total));
        total += bytes.length;
        files.push({ path: name, bytes, size: bytes.length });
      }
    }
    actualPath(dir, expected);
  }
  visit(root, '', top);
  validateTree(files);
  return sorted(files);
}

function readPlainFile(file, maxBytes) {
  const full = absoluteFolder(file, { host: true });
  const parent = walkAbsolute(path.dirname(full));
  if (!parent) missing('找不到文件');
  return readBytes(full, safeEntry(full, parent.dev), maxBytes);
}

function canonicalLocation(file) {
  try { return fs.realpathSync.native(file); }
  catch (err) {
    const parent = path.dirname(file);
    if (!['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
    return parent === file ? file : path.join(canonicalLocation(parent), path.basename(file));
  }
}

function matchesProtected(file, targets) {
  return targets.some((target) => {
    if (contains(target, file)) return true;
    const key = pathKey(file);
    const base = pathKey(target);
    return key.startsWith(`${base}.`) && /^\.\d+\.tmp(?:$|[\\/])/.test(key.slice(base.length));
  });
}

function writeDurably(file, bytes, mode = 0o600) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeFileSync(fd, bytes); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function syncDirectory(dir) {
  if (WINDOWS) return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function withStage(parent, target, duplicate, write) {
  const parentEntry = safeEntry(parent, null, true);
  const stage = makeTempDir(path.join(parent, '.stage-'), fs);
  const entry = safeEntry(stage, parentEntry.dev, true);
  try {
    write(stage);
    syncDirectory(stage);
    if (!sameFile(parentEntry, safeEntry(parent, null, true)) || !sameFile(entry, safeEntry(stage, parentEntry.dev, true))) {
      unsafe('工程存储目录在写入时已变化');
    }
    // A published directory always contains a manifest. Renaming a complete directory
    // to an existing nonempty destination cannot replace another process's revision.
    try { fs.renameSync(stage, target); }
    catch (err) {
      if (stat(target)) duplicate();
      throw err;
    }
    syncDirectory(parent);
  } finally {
    if (sameFile(parentEntry, safeEntry(parent, null, true)) && sameFile(entry, safeEntry(stage, parentEntry.dev, true))) {
      fs.rmSync(stage, { recursive: true });
    }
  }
}

function validateTree(files) {
  const entries = new Map();
  let size = 0;
  for (const file of files) {
    size += file.size;
    if (size > MAX_WORKSPACE_BYTES) limit('工程工作区总大小超过上限');
    const parts = file.path.split('/');
    let prefix = '';
    for (const [index, part] of parts.entries()) {
      prefix += (prefix ? '/' : '') + part;
      const key = pathKey(prefix);
      const isFile = index === parts.length - 1;
      const existing = entries.get(key);
      if (existing && (existing.path !== prefix || existing.isFile || isFile)) unsafe('工程工作区包含同名路径或文件目录冲突');
      entries.set(key, { path: prefix, isFile });
    }
  }
  if (files.length > MAX_FILES) limit('工程工作区文件数量超过上限');
}

function sorted(files) { return files.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path)); }
function manifestId(files) { return sha256(JSON.stringify(files.map(({ path, sha256 }) => [path, sha256]))); }
function parents(name) {
  const parts = name.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}
function revisionDir(job, revision) { return revision === 1 ? job : path.join(job, `revision-${revision}`); }
function prefixMatches(name, prefix) { return !prefix || name === prefix || name.startsWith(`${prefix}/`); }

function isNamedTest(name) {
  return /(?:^|\/)(?:test|test[-_][^/]+|[^/]+[.-](?:test|spec))\.(?:js|cjs|mjs)$/i.test(name);
}

function isProjectTestAsset(name) {
  if (typeof name !== 'string') return false;
  const normalized = name.replaceAll('\\', '/');
  return isNamedTest(normalized) || normalized.split('/').slice(0, -1)
    .some((part) => /^(?:tests?|__tests__|fixtures|__fixtures__)$/i.test(part));
}

function validateOffset(offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) invalid('结果偏移量必须为非负整数');
}

function page(revision, items, offset, truncated = false) {
  return { revision, items, truncated, nextOffset: truncated ? offset + items.length : null };
}

function decodedText(bytes) {
  try {
    if (!bytes.includes(0)) return decoder.decode(bytes);
  } catch { /* Invalid UTF-8 is a binary file. */ }
  return null;
}

function* lines(text) {
  const newline = /\r\n|\n|\r/g;
  let start = 0;
  let match;
  while ((match = newline.exec(text))) {
    yield { start, end: match.index, next: newline.lastIndex };
    start = newline.lastIndex;
  }
  yield { start, end: text.length, next: text.length };
}

function replacement(change, prior) {
  const { text, contentBase64 } = change;
  if ((text === undefined) === (contentBase64 === undefined)) invalid('请提供文本内容或 Base64 二进制内容');
  if (text !== undefined) {
    if (typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text)) invalid('工程文件需要有效 UTF-8 文本');
    const hasBom = prior?.subarray(0, BOM.length).equals(BOM);
    const value = hasBom && !text.startsWith('\uFEFF') ? '\uFEFF' + text : text;
    if (Buffer.byteLength(value) > MAX_FILE_BYTES) limit('工程文件大小超过上限');
    return Buffer.from(value, 'utf8');
  }
  if (typeof contentBase64 !== 'string') invalid('工程文件需要有效 Base64 内容');
  if (contentBase64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) limit('工程文件大小超过上限');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.toString('base64') !== contentBase64) invalid('工程文件需要有效 Base64 内容');
  if (bytes.length > MAX_FILE_BYTES) limit('工程文件大小超过上限');
  return bytes;
}

class EngineeringWorkspaces {
  constructor({ root, protectedPaths = () => [] }) {
    this.root = absoluteFolder(root, { host: true });
    this.protectedPaths = protectedPaths;
  }

  _jobPath(id) {
    if (typeof id !== 'string' || !JOB_ID.test(id)) invalid('无效的工程任务 ID');
    return path.join(this.root, id);
  }

  _protection() {
    const targets = [this.root, ...this.protectedPaths().filter(Boolean)].map((file) => path.resolve(file));
    return [...new Set(targets.flatMap((file) => [file, canonicalLocation(file)]))];
  }

  _allow(source, raw, targets, options) {
    const name = relativeName(raw, options);
    if (matchesProtected(path.join(source, name), targets)) fail('PERMISSION_DENIED', '工程工作区不能访问宿主数据或控制文件');
    return name;
  }

  _job(id, required = true) {
    const dir = this._jobPath(id);
    const root = walkAbsolute(this.root);
    const entry = root && safeEntry(dir, root.dev, true);
    if (!entry && required) missing('找不到此工程任务的工作区');
    return entry ? { dir, entry } : null;
  }

  _manifest(job, revision) {
    const dir = revisionDir(job.dir, revision);
    const directory = safeEntry(dir, job.entry.dev, true);
    const file = path.join(dir, 'manifest.json');
    const entry = directory && safeEntry(file, job.entry.dev);
    if (!entry) fail('STORAGE_ERROR', '工程工作区清单缺失');
    const manifest = JSON.parse(readBytes(file, entry, MAX_MANIFEST_BYTES).toString('utf8'));
    if (manifest.revision !== revision || !Array.isArray(manifest.files)) fail('STORAGE_ERROR', '工程工作区清单损坏');
    return manifest;
  }

  _state(id, required = true) {
    const job = this._job(id, required);
    if (!job) return null;
    const baseline = this._manifest(job, 1);
    const latest = fs.readdirSync(job.dir).reduce((current, name) => {
      const match = /^revision-([1-9][0-9]*)$/.exec(name);
      const revision = match && Number(match[1]);
      return Number.isSafeInteger(revision) && revision > current ? revision : current;
    }, 1);
    const candidate = latest === 1 ? baseline : this._manifest(job, latest);
    return { job, baseline, candidate };
  }

  _bytes(job, entry) {
    if (!HASH.test(entry.sha256) || !Number.isSafeInteger(entry.blobRevision) || entry.blobRevision < 1) {
      fail('STORAGE_ERROR', '工程文件索引损坏');
    }
    const revision = safeEntry(revisionDir(job.dir, entry.blobRevision), job.entry.dev, true);
    const dir = path.join(revisionDir(job.dir, entry.blobRevision), 'blobs');
    const blobs = revision && safeEntry(dir, job.entry.dev, true);
    const file = path.join(dir, entry.sha256);
    const blob = blobs && safeEntry(file, job.entry.dev);
    if (!blob) fail('STORAGE_ERROR', '工程文件内容缺失');
    const bytes = readBytes(file, blob, MAX_FILE_BYTES);
    if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) fail('STORAGE_ERROR', '工程文件内容校验失败');
    return bytes;
  }

  _summary({ baseline, candidate }) {
    return { sourceDir: baseline.sourceDir, baselineId: baseline.baselineId, revision: candidate.revision, fileCount: candidate.files.length };
  }

  capture(id, absolute) {
    const target = this._jobPath(id);
    const requested = absoluteFolder(absolute);
    const targets = this._protection();
    if (contains(requested, os.homedir()) || contains(requested, this.root) || matchesProtected(requested, targets)) {
      fail('PERMISSION_DENIED', '工程工作区不能与宿主存储或用户主目录重叠');
    }
    const source = walkAbsolute(requested);
    if (!source) missing('找不到所选工程文件夹');
    const sourceDir = actualPath(requested, source);
    if (this._job(id, false)) fail('DUPLICATE', '工程工作区基线已存在');
    walkAbsolute(this.root, true);
    let baseline;
    withStage(this.root, target, () => fail('DUPLICATE', '工程工作区基线已存在'), (stage) => {
      const blobs = path.join(stage, 'blobs');
      fs.mkdirSync(blobs, { mode: 0o700 });
      const files = [];
      const hashes = new Set();
      let size = 0;
      let visited = 0;
      const walk = (dir, dirEntry, prefix) => {
        actualPath(dir, dirEntry);
        const handle = fs.opendirSync(dir);
        try {
          actualPath(dir, dirEntry);
          let item;
          while ((item = handle.readSync())) {
            if (++visited > MAX_ENTRIES) limit('工程工作区目录项超过扫描上限');
            const name = prefix ? `${prefix}/${item.name}` : item.name;
            try { this._allow(sourceDir, name, targets); }
            catch (err) { if (err.code === 'PERMISSION_DENIED' || err.code === 'AUDIT_PROTECTED') continue; throw err; }
            const file = path.join(dir, item.name);
            const entry = safeEntry(file, source.dev);
            if (!entry) conflict('工程文件在扫描时已变化');
            if (entry.isDirectory()) { walk(file, entry, name); continue; }
            if (files.length >= MAX_FILES || entry.size > BigInt(MAX_WORKSPACE_BYTES - size)) {
              limit('工程工作区文件数量或总大小超过上限');
            }
            const bytes = readBytes(file, entry, MAX_FILE_BYTES);
            size += bytes.length;
            const hash = sha256(bytes);
            if (!hashes.has(hash)) writeDurably(path.join(blobs, hash), bytes);
            hashes.add(hash);
            files.push({ path: name, sha256: hash, size: bytes.length, blobRevision: 1 });
          }
        } finally { handle.closeSync(); }
        actualPath(dir, dirEntry);
      };
      walk(sourceDir, source, '');
      validateTree(files);
      sorted(files);
      const baselineId = manifestId(files);
      baseline = { sourceDir, sourceIdentity: identity(source), baselineId, revision: 1, files };
      syncDirectory(blobs);
      writeDurably(path.join(stage, 'manifest.json'), JSON.stringify(baseline));
    });
    return this._summary({ baseline, candidate: baseline });
  }

  info(id) {
    const state = this._state(id, false);
    return state ? this._summary(state) : null;
  }

  _visible(baseline, candidate, prefix, targets) {
    const scope = this._allow(baseline.sourceDir, prefix, targets, { prefix: true });
    return candidate.files.filter((file) => prefixMatches(file.path, scope) &&
      !matchesProtected(path.join(baseline.sourceDir, file.path), targets));
  }

  list(id, { prefix = '', offset = 0 } = {}) {
    validateOffset(offset);
    const { baseline, candidate } = this._state(id);
    const files = this._visible(baseline, candidate, prefix, this._protection());
    const items = files.slice(offset, offset + MAX_RESULTS).map(({ path, sha256, size }) => ({ path, sha256, size }));
    return page(candidate.revision, items, offset, files.length > offset + items.length);
  }

  search(id, { query, prefix = '', offset = 0 } = {}) {
    validateOffset(offset);
    if (typeof query !== 'string' || !query.trim() || query.length > 160 || /[\r\n\0]/.test(query)) invalid('请输入单行检索词');
    const { job, baseline, candidate } = this._state(id);
    const files = this._visible(baseline, candidate, prefix, this._protection());
    const needle = query.toLowerCase();
    const items = [];
    let remaining = offset;
    for (const file of files) {
      const text = decodedText(this._bytes(job, file));
      if (text === null) continue;
      let line = 0;
      for (const { start, end } of lines(text)) {
        line++;
        const content = text.slice(start, end).replace(/^\uFEFF/, '');
        const index = content.toLowerCase().indexOf(needle);
        if (index < 0) continue;
        if (remaining > 0) { remaining--; continue; }
        if (items.length === MAX_RESULTS) return page(candidate.revision, items, offset, true);
        const first = Math.max(0, index - 80);
        const last = first + 256;
        const excerpt = `${first ? '…' : ''}${content.slice(first, last)}${last < content.length ? '…' : ''}`;
        items.push({ path: file.path, line, text: excerpt });
      }
    }
    return page(candidate.revision, items, offset);
  }

  read(id, { path: raw, startLine = 1, lineCount = 100 } = {}) {
    if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(lineCount) || lineCount < 1 || lineCount > 200) {
      invalid('行号从 1 开始，每次最多读取 200 行');
    }
    const { job, baseline, candidate } = this._state(id);
    const name = this._allow(baseline.sourceDir, raw, this._protection());
    const file = candidate.files.find((entry) => entry.path === name);
    if (!file) missing('找不到候选文件');
    const text = decodedText(this._bytes(job, file));
    if (text === null) limit('候选文件是二进制内容，无法分段读取文本');
    let totalLines = 0;
    let endLine = startLine - 1;
    let first = 0;
    let last = 0;
    for (const { start, next } of lines(text)) {
      totalLines++;
      if (totalLines === startLine) first = start;
      if (totalLines >= startLine && totalLines - startLine < lineCount) {
        if (next - first > MAX_READ_CHARS) limit('分段内容超过上限，请缩小读取范围');
        last = next;
        endLine = totalLines;
      }
    }
    if (startLine > totalLines) invalid('起始行超过文件总行数');
    return { path: name, revision: candidate.revision, sha256: file.sha256, content: text.slice(first, last), startLine, endLine, totalLines };
  }

  patch(id, { revision, changes } = {}) {
    if (!Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(changes) || !changes.length || changes.length > 64) {
      invalid('请提供候选修订号和 1 至 64 项文件修改');
    }
    const { job, baseline, candidate } = this._state(id);
    if (revision !== candidate.revision) conflict('候选文件已变化，请重新读取修订号');
    const targets = this._protection();
    const files = new Map(candidate.files.map((file) => [pathKey(file.path), file]));
    const seen = new Set();
    const additions = new Map();
    const next = revision + 1;
    let changed = false;
    let size = 0;
    for (const change of changes) {
      if (!change || typeof change !== 'object' || Array.isArray(change)) invalid('无效的文件修改');
      const name = this._allow(baseline.sourceDir, change.path, targets);
      const key = pathKey(name);
      if (seen.has(key)) invalid('批量修改包含重复文件');
      seen.add(key);
      const prior = files.get(key);
      const expected = change.expectedSha256;
      if (expected !== null && (typeof expected !== 'string' || !HASH.test(expected))) invalid('请提供候选文件的 SHA-256');
      if (prior && prior.path !== name) unsafe('请使用候选文件的实际路径');
      if ((prior?.sha256 ?? null) !== expected) conflict(`候选文件内容已变化：${name}`);
      if (change.delete !== undefined) {
        if (change.delete !== true || !prior || change.text !== undefined || change.contentBase64 !== undefined) invalid('无效的文件删除请求');
        files.delete(key);
        changed = true;
        continue;
      }
      const bytes = replacement(change, prior && change.text !== undefined ? this._bytes(job, prior) : null);
      size += bytes.length;
      if (size > MAX_PATCH_BYTES) limit('批量修改总大小超过上限');
      const hash = sha256(bytes);
      if (hash === prior?.sha256) continue;
      additions.set(hash, bytes);
      files.set(key, { path: name, sha256: hash, size: bytes.length, blobRevision: next });
      changed = true;
    }
    if (!changed) return { revision };
    const nextFiles = sorted([...files.values()]);
    validateTree(nextFiles);
    const target = revisionDir(job.dir, next);
    withStage(job.dir, target, () => conflict('候选文件已变化，请重新读取修订号'), (stage) => {
      const blobs = path.join(stage, 'blobs');
      fs.mkdirSync(blobs, { mode: 0o700 });
      for (const [hash, bytes] of additions) writeDurably(path.join(blobs, hash), bytes);
      syncDirectory(blobs);
      writeDurably(path.join(stage, 'manifest.json'), JSON.stringify({ revision: next, files: nextFiles }));
    });
    return { revision: next };
  }

  _liveEntry(baseline, name, targets) {
    const { sourceDir, sourceIdentity } = baseline;
    this._allow(sourceDir, name, targets);
    const source = walkAbsolute(sourceDir);
    if (!source || identity(source) !== sourceIdentity) conflict('原工作区已移动或替换');
    let file = sourceDir;
    let entry = source;
    for (const part of name.split('/')) {
      if (!entry.isDirectory()) conflict('原工作区路径的上级不是目录');
      file = path.join(file, part);
      entry = safeEntry(file, source.dev);
      if (!entry) return { file: path.join(sourceDir, name), entry: null, value: null };
      if (path.basename(actualPath(file, entry)) !== part) conflict('原工作区路径的大小写已变化');
    }
    return { file, entry, value: entry.isDirectory() ? 'directory' : sha256(readBytes(file, entry, MAX_FILE_BYTES)) };
  }

  _liveHash(baseline, name, targets) {
    try {
      return this._liveEntry(baseline, name, targets).value;
    } catch { return undefined; }
  }

  planApplication(id, revision, fromRevision) {
    const { job, baseline, candidate } = this._state(id);
    if (candidate.revision !== revision || !Number.isSafeInteger(fromRevision) || fromRevision < 1 || fromRevision > revision) {
      conflict('候选修订已变化，请刷新后重新预览');
    }
    const targets = this._protection();
    const previous = fromRevision === 1 ? baseline : this._manifest(job, fromRevision);
    const old = new Map(previous.files.map((file) => [file.path, file.sha256]));
    const next = new Map(candidate.files.map((file) => [file.path, file.sha256]));
    const changes = [...new Set([...old.keys(), ...next.keys()])].sort().flatMap((name) => {
      const before = old.get(name) ?? null;
      const after = next.get(name) ?? null;
      return before === after ? [] : [{ path: name, before, after }];
    });
    const key = WINDOWS ? pathKey : (name) => name;
    const overlay = new Map();
    const steps = [];
    const conflicts = [];
    const inspect = (name) => {
      this._allow(baseline.sourceDir, name, targets);
      if (overlay.has(key(name))) return { value: overlay.get(key(name)), entry: null };
      if (parents(name).some((parent) => overlay.get(key(parent)) === 'directory')) return { value: null, entry: null };
      return this._liveEntry(baseline, name, targets);
    };
    const stage = (name, before, after) => {
      const observed = inspect(name);
      if (observed.value !== before) conflict('原路径与快照不一致');
      if (after !== 'directory' && targets.some((target) => contains(path.join(baseline.sourceDir, name), target))) {
        unsafe('应用会影响宿主存储的上级路径');
      }
      if (before === 'directory' && fs.readdirSync(observed.file).some((child) => overlay.get(key(`${name}/${child}`)) !== null)) {
        conflict('目录包含任务未修改的文件或目录');
      }
      const mode = observed.entry ? Number(observed.entry.mode & 0o777n) : null;
      steps.push({ path: name, before, after, mode });
      overlay.set(key(name), after);
    };
    const check = (name, run) => {
      try { run(); }
      catch (err) { conflicts.push({ path: name, message: err instanceof StoreError ? err.message : '无法检查原工作区路径' }); }
    };

    // Remove tracked descendants before replacing a directory with a file.
    for (const change of changes.filter(({ after }) => after === null)) {
      check(change.path, () => stage(change.path, change.before, null));
    }
    const previousDirs = [...new Set(previous.files.flatMap(({ path }) => parents(path)))].sort().reverse();
    for (const change of changes.filter(({ before, after }) => before === null && after !== null)) {
      const name = key(change.path);
      check(change.path, () => {
        for (const directory of previousDirs) {
          const dir = key(directory);
          if (dir === name || dir.startsWith(`${name}/`)) stage(directory, 'directory', null);
        }
      });
    }
    const conflicted = new Set(conflicts.map(({ path }) => path));
    for (const { path: name, before, after } of changes) {
      if (after === null || conflicted.has(name)) continue;
      check(name, () => {
        for (const directory of parents(name)) {
          const { value } = inspect(directory);
          if (value === null) stage(directory, null, 'directory');
          else if (value !== 'directory') conflict('原工作区路径的上级不是目录');
        }
        stage(name, before, after);
      });
    }
    return { sourceDir: baseline.sourceDir, baselineId: baseline.baselineId, revision, fromRevision,
      candidateId: manifestId(candidate.files), changes, steps, conflicts };
  }

  applicationWriter(id, plan) {
    const { job, baseline } = this._state(id);
    if (plan.baselineId !== baseline.baselineId || plan.sourceDir !== baseline.sourceDir) conflict('工程基线已变化');
    const previous = this._manifest(job, plan.fromRevision);
    const next = this._manifest(job, plan.revision);
    if (manifestId(next.files) !== plan.candidateId) conflict('候选内容已变化');
    const oldFiles = new Map(previous.files.map((entry) => [entry.path, entry]));
    const newFiles = new Map(next.files.map((entry) => [entry.path, entry]));
    const targets = this._protection();
    return (step, { reverse = false, attempt = randomUUID(), mark = () => {} } = {}) => {
      if (!JOB_ID.test(attempt)) invalid('无效的应用记录');
      const before = reverse ? step.after : step.before;
      const after = reverse ? step.before : step.after;
      const name = step.path;
      const dest = path.join(baseline.sourceDir, this._allow(baseline.sourceDir, name, targets));
      if (after !== 'directory' && targets.some((target) => contains(dest, target))) unsafe('应用会影响宿主存储的上级路径');
      const parent = path.dirname(dest);
      const parentEntry = walkAbsolute(parent);
      if (!parentEntry) conflict(`目标的上级目录已变化：${name}`);
      const temp = path.join(parent, `.wb-file-${attempt}.tmp`);
      // A stopped write can leave a sibling temporary file, including the second
      // link used to publish a new file without replacing an existing one.
      const unfinished = stat(temp);
      if (reverse && unfinished) {
        if (!unfinished.isFile() || unfinished.isSymbolicLink() || unfinished.nlink > 2n ||
            (unfinished.nlink === 2n && !sameFile(unfinished, stat(dest)))) unsafe('无法安全清理中断的临时文件');
        actualPath(temp, unfinished);
        fs.unlinkSync(temp);
      }
      const current = this._liveEntry(baseline, name, targets);
      if (reverse && current.value === after) return;
      if (current.value !== before) conflict(`原文件在应用期间已变化：${name}`);
      if (before === 'directory' && fs.readdirSync(dest).length) conflict(`目录不为空：${name}`);
      if (!sameFile(parentEntry, walkAbsolute(parent))) conflict(`目标的上级目录已变化：${name}`);
      mark();
      if (after === 'directory') fs.mkdirSync(dest, { mode: reverse ? step.mode : 0o777 });
      else if (before === 'directory') fs.rmdirSync(dest);
      else if (after === null) fs.unlinkSync(dest);
      else {
        const content = (reverse ? oldFiles : newFiles).get(name);
        if (!content || content.sha256 !== after) fail('STORAGE_ERROR', '应用记录与文件快照不一致');
        const bytes = this._bytes(job, content);
        let staged;
        try {
          writeDurably(temp, bytes, step.mode ?? (0o666 & ~process.umask()));
          staged = safeEntry(temp, parentEntry.dev);
          const latest = this._liveEntry(baseline, name, targets);
          if (latest.value !== before || (latest.entry && !sameBytes(latest.entry, current.entry)) ||
              !sameFile(parentEntry, walkAbsolute(parent)) || !sameFile(staged, stat(temp))) conflict(`原文件在应用期间已变化：${name}`);
          if (before === null) fs.linkSync(temp, dest);
          else fs.renameSync(temp, dest);
        } finally {
          if (staged && sameFile(parentEntry, walkAbsolute(parent)) && sameFile(staged, stat(temp))) fs.unlinkSync(temp);
        }
      }
      syncDirectory(parent);
    };
  }

  verifyApplication(id, plan) {
    const { baseline } = this._state(id);
    const targets = this._protection();
    const key = WINDOWS ? pathKey : (name) => name;
    const final = new Map(plan.steps.map((step) => [key(step.path), step]));
    for (const { path: name, after } of final.values()) {
      if (after === null && parents(name).some((dir) => final.has(key(dir)) && final.get(key(dir)).after !== 'directory')) continue;
      if (this._liveHash(baseline, name, targets) !== after) conflict(`应用后的文件或目录无法核验：${name}`);
    }
  }

  diff(id, { prefix = '', offset = 0 } = {}, fromRevision = 1) {
    validateOffset(offset);
    const { job, baseline, candidate } = this._state(id);
    const targets = this._protection();
    const scope = this._allow(baseline.sourceDir, prefix, targets, { prefix: true });
    const previous = fromRevision === 1 ? baseline : this._manifest(job, fromRevision);
    const prior = new Map(previous.files.map((file) => [file.path, file]));
    const next = new Map(candidate.files.map((file) => [file.path, file]));
    const names = [...new Set([...prior.keys(), ...next.keys()])].sort();
    const items = [];
    let availableChars = MAX_DIFF_CHARS;
    let remaining = offset;
    for (const name of names) {
      if (!prefixMatches(name, scope) || matchesProtected(path.join(baseline.sourceDir, name), targets)) continue;
      const before = prior.get(name);
      const after = next.get(name);
      const beforeSha256 = before?.sha256 ?? null;
      const afterSha256 = after?.sha256 ?? null;
      if (beforeSha256 === afterSha256) continue;
      if (remaining > 0) { remaining--; continue; }
      if (items.length === MAX_RESULTS) return page(candidate.revision, items, offset, true);
      const kind = !before ? 'added' : !after ? 'deleted' : 'modified';
      const item = { path: name, kind, beforeSha256, afterSha256, conflict: this._liveHash(baseline, name, targets) !== beforeSha256 };
      for (const [key, entry] of [['before', before], ['after', after]]) {
        if (entry && entry.size <= Math.min(availableChars, 4096)) {
          const text = decodedText(this._bytes(job, entry));
          if (text !== null) { item[key] = text; availableChars -= text.length; }
        }
      }
      items.push(item);
    }
    return page(candidate.revision, items, offset);
  }

  bundle(id) {
    const job = this._job(id);
    const baseline = this._manifest(job, 1);
    const targets = this._protection();
    const files = baseline.files.map((file) => {
      this._allow(baseline.sourceDir, file.path, targets);
      return { path: file.path, sha256: file.sha256, contentBase64: this._bytes(job, file).toString('base64') };
    });
    return { baselineId: baseline.baselineId, files };
  }

  candidate(id, revision) {
    return this._candidateContents(this._state(id), revision, this._protection());
  }

  _candidateContents({ job, baseline, candidate }, revision, targets) {
    if (!Number.isSafeInteger(revision) || revision !== candidate.revision) conflict('候选修订已变化，请重新查看后再检查');
    const files = candidate.files.map((file) => {
      this._allow(baseline.sourceDir, file.path, targets);
      return { path: file.path, sha256: file.sha256, bytes: this._bytes(job, file) };
    });
    const candidateId = manifestId(files);
    return { revision, candidateId, files };
  }

  testCandidate(id, revision, requestedFiles = []) {
    if (!Array.isArray(requestedFiles) || requestedFiles.length > 64) invalid('请选择至多 64 个基线测试文件');
    const state = this._state(id);
    const { job, baseline } = state;
    const targets = this._protection();
    const snapshot = this._candidateContents(state, revision, targets);
    const baselineFiles = new Map(baseline.files.map((file) => [file.path, file]));
    const testFiles = requestedFiles.length ? [...new Set(requestedFiles.map((name) => {
      const safe = this._allow(baseline.sourceDir, name, targets);
      if (!/\.(?:js|cjs|mjs)$/i.test(safe) || !baselineFiles.has(safe)) invalid('所选测试必须是基线中的 JavaScript 文件');
      return safe;
    }))].sort() : baseline.files.filter((file) => isNamedTest(file.path) ||
      (/\.(?:js|cjs|mjs)$/i.test(file.path) && file.path.split('/').slice(0, -1).some((part) => /^(?:tests?|__tests__)$/i.test(part)) &&
        this._bytes(job, file).includes('node:test'))).map((file) => file.path);
    if (testFiles.length > 64) limit('检测到超过 64 个测试文件，请明确选择本次测试文件');
    const selected = new Set(testFiles.map(pathKey));
    const isPinned = (file) => selected.has(pathKey(file.path)) || isProjectTestAsset(file.path);
    const assets = baseline.files.filter(isPinned).map((file) => {
      this._allow(baseline.sourceDir, file.path, targets);
      return { path: file.path, sha256: file.sha256, bytes: this._bytes(job, file) };
    });
    const files = sorted(snapshot.files.filter((file) => !isPinned(file)).concat(assets));
    validateTree(files.map((file) => ({ path: file.path, size: file.bytes.length })));
    const testSetId = sha256(JSON.stringify({ testFiles, assets: assets.map((file) => [file.path, file.sha256]) }));
    return { ...snapshot, files, testFiles, testSetId };
  }
}

module.exports = { EngineeringWorkspaces, isProjectTestAsset, readPlainTree, readPlainFile, relativeName, validateTree };
