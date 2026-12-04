'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { StoreError } = require('./store');
const { hasKeys, finite, summarize } = require('./engineering-acceptance');
const { validatePath } = require('./modules/workspace');

const configTypes = new Set(['object', 'array', 'string', 'boolean', 'number', 'integer', 'null']);
const decoder = new TextDecoder('utf-8', { fatal: true });
const matchesImage = /\.(?:png|jpe?g|webp|gif|ico|avif)$/i;
const invalid = (message) => { throw new StoreError(message, 'INVALID_PARAMS'); };
const dimension = (number) => Number.isSafeInteger(number) && number > 0 && number <= 32768;

function parseResources(kind, source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 36000) invalid('验收 JSON 最大 36 KB');
  let definition;
  try { definition = JSON.parse(source); } catch { invalid('验收 JSON 格式无效'); }
  if (!['config', 'images'].includes(kind) || !hasKeys(definition, ['files']) ||
      !Array.isArray(definition.files) || definition.files.length < 1 || definition.files.length > 16) {
    invalid('请在 files 中填写 1 至 16 个候选文件');
  }
  const seen = new Set();
  for (const entry of definition.files) {
    const name = entry?.path;
    const safe = typeof name === 'string' && validatePath(name, { protectWorkbenchData: false });
    if (!safe?.success || safe.data !== name || /%(?:2e|2f|5c|25|3a)|~\d/i.test(name)) {
      throw new StoreError('资源须为安全的候选相对路径', 'PATH_ESCAPE_DENIED');
    }
    if (seen.has(name.toLowerCase())) invalid('文件列表包含重复路径');
    seen.add(name.toLowerCase());
    if (kind === 'config') validateConfig(entry);
    else validateImage(entry);
  }
  const resourceCheckId = createHash('sha256').update(JSON.stringify({ kind, ...definition })).digest('hex');
  return { ...definition, resourceCheckId };
}

function validateConfig(entry) {
  const checks = Object.hasOwn(entry, 'checks');
  if (!hasKeys(entry, checks ? ['path', 'checks'] : ['path']) || !/\.json$/i.test(entry.path) ||
      (checks && (!Array.isArray(entry.checks) || entry.checks.length > 12))) invalid('配置验收需要 JSON 文件，每个文件最多 12 条断言');
  for (const rule of entry.checks || []) {
    const type = rule !== null && typeof rule === 'object' && Object.hasOwn(rule, 'type');
    const expected = rule !== null && typeof rule === 'object' && Object.hasOwn(rule, 'expected');
    const keys = ['pointer', ...(type ? ['type'] : []), ...(expected ? ['expected'] : [])];
    if (!hasKeys(rule, keys) || !(type || expected) || typeof rule.pointer !== 'string' || rule.pointer.length > 240 ||
        (rule.pointer !== '' && !rule.pointer.startsWith('/')) || /~(?![01])/.test(rule.pointer) ||
        (type && !configTypes.has(rule.type)) || (expected && !finite(rule.expected))) {
      invalid('配置断言需要合法 JSON Pointer 和 type 或 expected');
    }
  }
}

function validateImage(entry) {
  const keys = ['path', ...['width', 'height'].filter((key) => Object.hasOwn(entry, key))];
  if (!hasKeys(entry, keys) || !matchesImage.test(entry.path) ||
      keys.slice(1).some((key) => !dimension(entry[key]))) {
    invalid('图片须为 PNG、JPEG、WebP、GIF、ICO 或 AVIF；可填写有效的期望宽度和高度');
  }
}

function atPointer(data, pointer) {
  let value = data;
  for (const raw of pointer === '' ? [] : pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key)) ||
        !Object.hasOwn(value, key)) return { found: false };
    value = value[key];
  }
  return { found: true, value };
}

function matchesType(value, type) {
  if (type === 'integer') return Number.isSafeInteger(value);
  if (value === null) return type === 'null';
  return Array.isArray(value) ? type === 'array' : typeof value === type;
}

function summarizeResult(backend, results) {
  const failed = results.filter((row) => !row.ok).length;
  return { backend, state: failed ? 'failed' : 'passed', checked: results.length, failed, resources: results,
    issues: results.flatMap(({ path, messages }) => messages.map((message) => ({ path, message }))) };
}

function checkConfigs(candidate, definition) {
  const files = new Map(candidate.files.map((file) => [file.path, file.bytes]));
  const results = definition.files.map(({ path, checks = [] }) => {
    const bytes = files.get(path);
    const messages = [];
    let data;
    if (!bytes) messages.push('候选修订中没有此配置');
    else if (bytes.length > 1024 * 1024) messages.push('配置超过 1 MiB');
    else {
      try {
        data = JSON.parse(decoder.decode(bytes));
        if (!finite(data)) messages.push('配置包含非有限数值或嵌套过深');
      } catch { messages.push('配置须为有效的 UTF-8 JSON'); }
    }
    if (!messages.length) for (const rule of checks) {
      const { found, value } = atPointer(data, rule.pointer);
      const label = rule.pointer || '根值';
      if (!found) messages.push(label + ' 不存在');
      else if (rule.type && !matchesType(value, rule.type)) messages.push(label + ' 的值应为 ' + rule.type);
      else if (Object.hasOwn(rule, 'expected') && !isDeepStrictEqual(value, rule.expected)) messages.push(label + ' 的值与期望不匹配');
    }
    return { path, ok: !messages.length, messages };
  });
  return summarizeResult('host-json', results);
}

function checkImages(definition, response) {
  if (response?.backend !== 'electron-chromium' || !Array.isArray(response.observations) ||
      response.observations.length !== definition.files.length) {
    return { state: 'failed', checked: 0, failed: 0, issues: [], detail: '图片解码报告不完整' };
  }
  return summarizeResult(response.backend, definition.files.map(({ path, width, height }, index) => {
    const actual = response.observations[index];
    if (actual?.ok !== true || !dimension(actual.width) || !dimension(actual.height)) {
      return { path, ok: false, messages: [typeof actual?.detail === 'string' ? actual.detail.slice(0, 240) : '没有取得有效的解码结果'] };
    }
    const messages = [];
    if ((width !== undefined && actual.width !== width) || (height !== undefined && actual.height !== height)) {
      messages.push('图片尺寸与期望不匹配，解码结果 ' + summarize([actual.width, actual.height]));
    }
    return { path, ok: !messages.length, width: actual.width, height: actual.height, messages };
  }));
}

module.exports = { parseResources, checkConfigs, checkImages };
