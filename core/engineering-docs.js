'use strict';

const { createHash } = require('node:crypto');
const { dirname } = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const { hasKeys } = require('./engineering-acceptance');
const { pathKey, validatePath } = require('./modules/workspace');
const { StoreError } = require('./store');

const markdown = new MarkdownIt('commonmark').enable('table');
// Only inspect tokens. Preserve all link schemes so invalid local links can be diagnosed.
markdown.validateLink = () => true;
const decoder = new TextDecoder('utf-8', { fatal: true });
const markdownFile = /\.(?:md|markdown)$/i;
const exampleModes = new Map([['js', 'cjs'], ['javascript', 'cjs'], ['cjs', 'cjs'], ['mjs', 'mjs']]);
const maxLinks = 200;
const maxIssues = 60;
const maxDocumentBytes = 256 * 1024;
const invalid = (message) => { throw new StoreError(message, 'INVALID_PARAMS'); };

function parseDocs(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 36000) invalid('文档验收 JSON 最大 36 KB');
  let data;
  try { data = JSON.parse(source); } catch { invalid('文档验收 JSON 格式无效'); }
  const withExamples = !!data && Object.hasOwn(data, 'examples');
  if (!hasKeys(data, withExamples ? ['files', 'examples'] : ['files']) || !Array.isArray(data.files) ||
      data.files.length < 1 || data.files.length > 16 ||
      (withExamples && (!Array.isArray(data.examples) || data.examples.length > 5))) {
    invalid('请选择 1 至 16 份 Markdown 文档，可指定至多 5 个示例');
  }
  const files = new Set();
  for (const name of data.files) {
    if (typeof name !== 'string' || !markdownFile.test(name)) invalid('文档必须是 .md 或 .markdown 文件');
    const safe = validatePath(name, { protectWorkbenchData: false });
    if (!safe.success || safe.data !== name || name.includes('\\') || /%(?:2e|2f|5c|25|3a)|~\d/i.test(name)) {
      throw new StoreError('文档须为安全的候选相对路径', 'PATH_ESCAPE_DENIED');
    }
    const key = pathKey(name);
    if (files.has(key)) invalid('文档列表包含重复路径');
    files.add(key);
  }
  const examples = data.examples || [];
  const locations = new Set();
  for (const example of examples) {
    const hasOutput = example != null && Object.hasOwn(example, 'stdout');
    if (!hasKeys(example, hasOutput ? ['path', 'line', 'stdout'] : ['path', 'line']) || !data.files.includes(example.path) ||
        !Number.isSafeInteger(example.line) || example.line < 1 ||
        (hasOutput && (typeof example.stdout !== 'string' || Buffer.byteLength(example.stdout) > 4096))) {
      invalid('示例须指定所选文档、代码围栏起始行，标准输出期望值最多 4 KiB');
    }
    const key = `${example.path}:${example.line}`;
    if (locations.has(key)) invalid('示例位置重复');
    locations.add(key);
  }
  const definition = { files: data.files, examples };
  return { ...definition, resourceCheckId: createHash('sha256').update(JSON.stringify(definition)).digest('hex') };
}

function relativeTarget(doc, urlPath) {
  if (!urlPath) return doc;
  // Split the URL before decoding. Encoded separators must never become usable path separators.
  if (/%(?:2f|5c)|\\/i.test(urlPath)) throw new Error();
  const decoded = decodeURIComponent(urlPath);
  const directory = dirname(doc);
  const parts = decoded.startsWith('/') || directory === '.' ? [] : directory.split('/');
  for (const part of decoded.replace(/^\//, '').replace(/\/$/, '').split('/')) {
    if (part === '..') {
      if (!parts.length) throw new Error();
      parts.pop();
    } else if (part && part !== '.') parts.push(part);
  }
  const target = parts.join('/');
  if (!target) return target;
  const safe = validatePath(target, { protectWorkbenchData: false });
  if (!safe.success || safe.data !== target) throw new Error();
  return target;
}

function plainText(tokens) {
  return tokens.map((token) => token.type === 'text' || token.type === 'code_inline' ? token.content
    : token.children ? plainText(token.children) : '').join('');
}

function headings(tokens) {
  const names = new Set();
  const suffixes = new Map();
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].type !== 'heading_open') continue;
    const base = plainText(tokens[index + 1].children || []).toLowerCase().trim()
      .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').replaceAll(' ', '-');
    let name = base;
    let suffix = suffixes.get(base) || 1;
    if (names.has(name)) {
      do { name = `${base}-${suffix++}`; } while (names.has(name));
      suffixes.set(base, suffix);
    }
    names.add(name);
  }
  return names;
}

function* links(tokens) {
  for (const token of tokens) {
    if (token.type === 'link_open') yield token.attrGet('href');
    if (token.type === 'image') yield token.attrGet('src');
    else if (token.children) yield* links(token.children);
  }
}

function inspectLink(doc, url, paths, directories, getDoc) {
  if (/^(?:https?:|mailto:|tel:|\/\/)/i.test(url)) return { external: true };
  const [, urlPath, fragment] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(url) || [];
  let target;
  let anchor;
  try {
    if (urlPath === undefined || /^[a-z][a-z\d+.-]*:/i.test(url)) throw new Error();
    target = relativeTarget(doc, urlPath);
    anchor = fragment ? decodeURIComponent(fragment) : '';
    if (/[\x00-\x1f]/.test(anchor)) throw new Error();
  } catch { return { message: '本地引用路径或锚点不安全' }; }
  if (!urlPath.endsWith('/') && paths.has(target)) {
    if (!anchor || !markdownFile.test(target)) return {};
    const referenced = getDoc(target);
    if (referenced.error) return { message: `无法核对锚点，${target} ${referenced.error}` };
    return referenced.anchors.has(anchor) ? {} : { message: `找不到标题锚点 ${target}#${anchor}` };
  }
  if (!anchor && directories.has(target)) return {};
  return { message: `找不到候选引用 ${target || '/'}` };
}

async function checkDocs(candidate, definition, runExample, { signal } = {}) {
  const paths = new Map(candidate.files.map((file) => [file.path, file.bytes]));
  const directories = new Set(['']);
  for (const name of paths.keys()) {
    for (let dir = dirname(name); dir !== '.' && !directories.has(dir); dir = dirname(dir)) directories.add(dir);
  }
  const cache = new Map();
  const selected = new Set(definition.files);
  function getDoc(name) {
    if (cache.has(name)) return cache.get(name);
    const bytes = paths.get(name);
    let doc;
    if (!bytes) doc = { error: '在候选修订中不存在' };
    else if (bytes.length > maxDocumentBytes) doc = { error: '超过 256 KiB' };
    else {
      try {
        const tokens = markdown.parse(decoder.decode(bytes), {});
        doc = { anchors: headings(tokens), ...(selected.has(name) ? { tokens } : {}) };
      }
      catch { doc = { error: '无法按 UTF-8 Markdown 读取' }; }
    }
    cache.set(name, doc);
    return doc;
  }

  const failedFiles = new Set();
  const issues = [];
  const docExamples = [];
  let issueCount = 0;
  let linkCount = 0;
  let externalLinkCount = 0;
  const issue = (path, message) => {
    failedFiles.add(path);
    issueCount++;
    if (issues.length < maxIssues) issues.push({ path, message: message.slice(0, 440) });
  };
  for (const name of definition.files) {
    const doc = getDoc(name);
    if (doc.error) { issue(name, doc.error); continue; }
    let count = 0;
    let line = 1;
    for (const token of doc.tokens) {
      if (token.map) line = token.map[0] + 1;
      if (token.type !== 'inline') continue;
      for (const url of links([token])) {
        if (++count > maxLinks) break;
        const result = inspectLink(name, url, paths, directories, getDoc);
        if (result.external) externalLinkCount++;
        else linkCount++;
        if (result.message) issue(name, `第 ${line} 行起：${result.message}`);
      }
      if (count > maxLinks) { issue(name, `引用数超过每份文档 ${maxLinks} 条的检查上限`); break; }
    }
  }

  for (const { path, line, stdout } of definition.examples) {
    if (signal?.aborted) break;
    const fence = getDoc(path).tokens?.find((token) => token.type === 'fence' && token.map[0] === line - 1);
    const mode = exampleModes.get(fence?.info.trim().split(/\s+/, 1)[0].toLowerCase());
    const code = fence?.content;
    const closed = fence && fence.map[1] - fence.map[0] === code.split('\n').length + 1;
    const row = { path, line, state: 'skipped' };
    docExamples.push(row);
    if (!mode || !closed || !code.trim() || Buffer.byteLength(code) > 16384) {
      row.state = 'failed';
      issue(path, `第 ${line} 行：请选择完整且不超过 16 KiB 的 JavaScript 代码围栏`);
      continue;
    }
    if (!runExample) {
      row.detail = '示例执行需要 Windows AppContainer';
      continue;
    }
    let result;
    try { result = await runExample({ path, line, extension: mode, code }); }
    catch (err) { row.detail = err instanceof StoreError ? err.message : '无法启动隔离示例'; continue; }
    if (signal?.aborted || result?.cancelled) { row.state = 'cancelled'; break; }
    if (result?.backend !== 'windows-appcontainer') { row.detail = '无法确认 Windows AppContainer 隔离'; continue; }
    row.backend = result.backend;
    row.exitCode = result.exitCode;
    const failure = result.timedOut ? '示例执行超时' : result.exitCode !== 0 ? `示例退出码 ${result.exitCode}`
      : typeof result.stdout !== 'string' || Buffer.byteLength(result.stdout) >= 32768 ? '标准输出无效或超过上限'
        : stdout !== undefined && result.stdout.replaceAll('\r\n', '\n') !== stdout.replaceAll('\r\n', '\n')
          ? '标准输出与期望不匹配' : '';
    row.state = failure ? 'failed' : 'passed';
    if (failure) issue(path, `第 ${line} 行：${failure}`);
  }
  const state = signal?.aborted || docExamples.some((row) => row.state === 'cancelled') ? 'cancelled'
    : failedFiles.size ? 'failed' : docExamples.some((row) => row.state === 'skipped') ? 'skipped' : 'passed';
  return { backend: 'host-markdown', state, checked: definition.files.length, failed: failedFiles.size,
    linkCount, externalLinkCount, docExamples, issueCount, issues };
}

module.exports = { parseDocs, checkDocs };
