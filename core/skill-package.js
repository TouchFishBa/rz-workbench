'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const yaml = require('js-yaml');
const zip = require('yauzl');
const { StoreError } = require('./store');
const { readPlainTree, readPlainFile, relativeName, validateTree } = require('./engineering-workspaces');

const limits = { maxFiles: 256, maxBytes: 8 * 1024 * 1024, maxFileBytes: 2 * 1024 * 1024 };
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const decoder = new TextDecoder('utf-8', { fatal: true });
const invalid = (message) => new StoreError(message, 'VALIDATION_ERROR');

function decode(bytes) {
  try { return decoder.decode(bytes); }
  catch { throw invalid('该文件不是 UTF-8 文本'); }
}

// DeepSeek Harness dsh-v0.2.2-rc.4 (MIT), skill-filesystem invocation controls.
function parseSkill(bytes) {
  if (!bytes || bytes.length > 64 * 1024) throw invalid('安装包需要一份 64 KiB 以内的 SKILL.md');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(decode(bytes));
  if (!match) throw invalid('SKILL.md 开头需要 YAML 元数据');
  let data;
  try { data = yaml.load(match[1], { schema: yaml.JSON_SCHEMA }); }
  catch { throw invalid('SKILL.md 的 YAML 元数据格式有误'); }
  const { name, description, compatibility = '' } = data || {};
  if (typeof name !== 'string' || name.length > 64 || !skillName.test(name)) throw invalid('Skill 名称须由小写字母、数字和单个连字符组成');
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) throw invalid('Skill 需要 1–1024 字的说明');
  if (typeof compatibility !== 'string' || compatibility.length > 500) throw invalid('Skill 运行要求须为 500 字以内的文本');
  const boolean = key => {
    const value = data[key];
    if (value !== undefined && typeof value !== 'boolean') throw invalid(key + ' 须为 true 或 false');
    return value;
  };
  const body = match[2].trim();
  if (!body) throw invalid('SKILL.md 缺少使用说明');
  return { name, description: description.trim(), compatibility, body,
    modelInvocable: boolean('disable-model-invocation') !== true, userInvocable: boolean('user-invocable') !== false };
}

async function bytesFrom(stream, sizeLimit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > sizeLimit) throw invalid('Skill 文件或安装包超过大小上限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function packageFiles(files) {
  if (files.length > limits.maxFiles) throw invalid('安装包文件数量超出上限');
  let size = 0;
  for (const file of files) {
    relativeName(file.path);
    if (file.bytes.length > limits.maxFileBytes || (size += file.bytes.length) > limits.maxBytes) {
      throw invalid('安装包超过 8 MiB 或单个文件超过 2 MiB');
    }
    file.size = file.bytes.length;
  }
  validateTree(files);
  return files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

async function readZip(file) {
  const source = readPlainFile(file, limits.maxBytes);
  return new Promise((resolve, reject) => {
    zip.fromBuffer(source, { lazyEntries: true, strictFileNames: true }, (error, archive) => {
      if (error) { reject(invalid('无法打开 ZIP 安装包')); return; }
      const fail = err => { archive.close(); reject(err instanceof StoreError ? err : invalid('ZIP 安装包损坏或包含不支持的条目')); };
      if (archive.entryCount > limits.maxFiles * 2) { fail(invalid('ZIP 条目数量超出上限')); return; }
      const files = [];
      let size = 0;
      archive.on('error', fail);
      archive.on('end', () => {
        try {
          const roots = files.filter(({ path: name }) => /^(?:[^/]+\/)?SKILL\.md$/.test(name));
          if (roots.length !== 1) throw invalid('ZIP 根目录或唯一外层目录需要包含一份 SKILL.md');
          const prefix = roots[0].path.slice(0, -'SKILL.md'.length);
          resolve(files.filter(item => item.path.startsWith(prefix)).map(item => ({ ...item, path: item.path.slice(prefix.length) })));
        } catch (err) { fail(err); }
      });
      archive.on('entry', async entry => {
        try {
          const directory = entry.fileName.endsWith('/');
          const name = relativeName(directory ? entry.fileName.slice(0, -1) : entry.fileName);
          const type = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (type && type !== (directory ? 0o040000 : 0o100000)) throw invalid('ZIP 不能包含链接或特殊文件');
          if (!directory) {
            if (entry.uncompressedSize > limits.maxFileBytes || (size += entry.uncompressedSize) > limits.maxBytes) {
              throw invalid('ZIP 解压后超过大小上限');
            }
            const stream = await new Promise((yes, no) => archive.openReadStream(entry, (err, value) => err ? no(err) : yes(value)));
            files.push({ path: name, bytes: await bytesFrom(stream, entry.uncompressedSize) });
          }
          archive.readEntry();
        } catch (err) { fail(err); }
      });
      archive.readEntry();
    });
  });
}

function githubDirectory(raw) {
  let url;
  try { url = new URL(raw); }
  catch { throw invalid('请输入公开的 GitHub 仓库或目录网址'); }
  const parts = url.pathname.replace(/\/$/, '').slice(1).split('/').map(part => {
    try { return decodeURIComponent(part); } catch { throw invalid('GitHub 地址编码无效'); }
  });
  const [owner, repo, kind, ref, ...folders] = parts;
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash
    || !/^[A-Za-z0-9-]+$/.test(owner || '') || !/^[A-Za-z0-9_.-]+$/.test(repo || '') || ['.', '..'].includes(repo)
    || (parts.length !== 2 && (kind !== 'tree' || !ref || ref.length > 255))) {
    throw invalid('使用公开的 github.com 仓库或 tree 目录网址');
  }
  for (const name of folders) {
    if (name.includes('/')) throw invalid('GitHub 目录无效');
    relativeName(name);
  }
  return { owner, repo, ref, prefix: folders.length ? folders.join('/') + '/' : '' };
}

async function readGitHub(raw, fetcher) {
  const { owner, repo, ref, prefix } = githubDirectory(raw);
  const base = 'https://api.github.com/repos/' + owner + '/' + repo;
  const signal = AbortSignal.timeout(45000);
  async function get(url, max) {
    const r = await fetcher(url, { signal, redirect: 'error', credentials: 'omit' });
    if (!r.ok || !r.body) throw invalid('无法读取公开 GitHub 目录（HTTP ' + r.status + '）');
    return bytesFrom(r.body, max);
  }
  const json = async (route, max) => JSON.parse(decode(await get(base + route, max)));
  const head = ref || (await json('', 128 * 1024)).default_branch;
  if (typeof head !== 'string' || !head) throw invalid('GitHub 仓库未提供默认分支');
  const commit = await json('/commits/' + encodeURIComponent(head), 2 * 1024 * 1024);
  const treeId = commit?.commit?.tree?.sha;
  const sha = /^[a-f0-9]{40}$/;
  if (!sha.test(commit?.sha || '') || !sha.test(treeId || '')) throw invalid('GitHub 未返回有效的提交');
  const { tree, truncated } = await json('/git/trees/' + treeId + '?recursive=1', limits.maxBytes);
  if (!Array.isArray(tree) || truncated) throw invalid('GitHub 仓库目录过大，无法完整读取');
  const chosen = tree.filter(item => item.path.startsWith(prefix) && item.type !== 'tree');
  if (!chosen.some(item => item.path === prefix + 'SKILL.md')) throw invalid('所选 GitHub 目录没有 SKILL.md');
  let size = 0;
  if (chosen.length > limits.maxFiles || chosen.some(item => {
    relativeName(item.path.slice(prefix.length));
    return item.type !== 'blob' || !['100644', '100755'].includes(item.mode) || !sha.test(item.sha)
      || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > limits.maxFileBytes || (size += item.size) > limits.maxBytes;
  })) throw invalid('GitHub 目录含有链接、子模块或超限文件');
  const content = 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + commit.sha + '/';
  const files = [];
  const download = async item => {
    const bytes = await get(content + item.path.split('/').map(encodeURIComponent).join('/'), item.size);
    const hash = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (bytes.length !== item.size || hash !== item.sha) throw invalid('GitHub 文件与固定提交不一致');
    return { path: item.path.slice(prefix.length), bytes };
  };
  for (let start = 0; start < chosen.length; start += 6) {
    files.push(...await Promise.all(chosen.slice(start, start + 6).map(download)));
  }
  return { files, source: { type: 'github', label: owner + '/' + repo + '/' + prefix, revision: commit.sha } };
}

async function importSkill(type, source, fetcher = globalThis.fetch) {
  if (typeof source !== 'string' || !source || source.length > 4096) throw invalid('请选择 Skill 来源');
  const imported = type === 'github' ? await readGitHub(source, fetcher)
    : { files: type === 'zip' ? await readZip(source) : readPlainTree(source, limits),
      source: { type, label: path.basename(source) } };
  const files = packageFiles(imported.files);
  return { files, source: imported.source, metadata: parseSkill(files.find(file => file.path === 'SKILL.md')?.bytes) };
}

module.exports = { decode, importSkill, parseSkill, skillName, limits };
