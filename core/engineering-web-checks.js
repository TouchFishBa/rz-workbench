'use strict';

const { createHash } = require('node:crypto');
const { StoreError } = require('./store');
const { hasKeys, finite, summarize } = require('./engineering-acceptance');
const { validatePath } = require('./modules/workspace');

const invalid = (message) => { throw new StoreError(message, 'INVALID_PARAMS'); };
const httpMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const exampleId = '00000000-0000-0000-0000-000000000000';

function parseWebCheck(kind, source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 36000) invalid('验收 JSON 最大 36 KB');
  let definition;
  try { definition = JSON.parse(source); } catch { invalid('验收 JSON 格式无效'); }
  const fields = kind === 'http' ? ['entry', 'cases'] : ['entry', 'steps'];
  const keys = kind === 'http' && Object.hasOwn(definition || {}, 'exportName') ? [...fields, 'exportName'] : fields;
  if (!hasKeys(definition, keys)) invalid(`验收 JSON 需要 ${fields.join(' 和 ')}`);
  const { entry } = definition;
  const safe = typeof entry === 'string' && validatePath(entry, { protectWorkbenchData: false });
  if (!safe?.success || safe.data !== entry || /%(?:2e|2f|5c|25|3a)|~\d/i.test(entry)) {
    throw new StoreError('验收入口须为安全的候选相对路径', 'PATH_ESCAPE_DENIED');
  }
  if (kind === 'http') validateHttp(definition);
  else if (kind === 'browser') validateBrowser(definition);
  else invalid('不支持的 Web 验收类型');
  const webCheckId = createHash('sha256').update(JSON.stringify({ kind, ...definition })).digest('hex');
  return { ...definition, webCheckId };
}

function validateHttp({ entry, exportName = 'default', cases }) {
  if (!/\.(?:js|mjs|cjs)$/i.test(entry) || typeof exportName !== 'string' || !/^[\w$]{1,100}$/.test(exportName)) {
    invalid('HTTP 入口须为 JavaScript 文件，exportName 须为处理函数名或 default');
  }
  if (!Array.isArray(cases) || !cases.length || cases.length > 5) invalid('请填写 1 至 5 条 HTTP 用例');
  for (const item of cases) {
    const keys = Object.hasOwn(item || {}, 'body') ? ['method', 'path', 'body', 'expected'] : ['method', 'path', 'expected'];
    if (!hasKeys(item, keys) || !httpMethods.has(item.method) || typeof item.path !== 'string' ||
        item.path.length > 512 || !/^\/(?!\/)[\x21-\x7e]*$/.test(item.path) || /[#\\]/.test(item.path)) {
      invalid('HTTP 用例需要受支持的 method 和以单个 / 开头的相对请求路径');
    }
    const expected = item.expected;
    if (!hasKeys(expected, ['status', 'body']) || !Number.isInteger(expected.status) ||
        expected.status < 200 || expected.status > 599 || typeof expected.body !== 'string' ||
        Buffer.byteLength(expected.body) > 2048) invalid('期望值需要 HTTP 状态码和最多 2 KiB 的响应正文');
    if (Buffer.byteLength(JSON.stringify({ type: 'response', id: exampleId, value: expected })) > 4096) {
      invalid('期望响应编码为 JSON 后不能超过 4 KiB');
    }
    if (expected.body && (item.method === 'HEAD' || expected.status === 204 || expected.status === 304)) {
      invalid('HEAD、204 和 304 响应的期望正文必须为空');
    }
    if (Object.hasOwn(item, 'body') && (!finite(item.body) || Buffer.byteLength(JSON.stringify(item.body)) > 2048)) {
      invalid('请求正文须为最多 2 KiB 的 JSON 值');
    }
  }
}

function validateBrowser({ entry, steps }) {
  if (!/\.html?$/i.test(entry)) invalid('浏览器验收入口须为 HTML 文件');
  if (!Array.isArray(steps) || !steps.length || steps.length > 10) invalid('请填写 1 至 10 个浏览器步骤');
  let assertions = 0;
  for (const step of steps) {
    const action = step?.action;
    const assertion = action === 'text' || action === 'value';
    const keys = ['action', 'selector'];
    if (assertion) keys.push('expected');
    else if (action === 'fill') keys.push('value');
    if (!(assertion || action === 'click' || action === 'fill') || !hasKeys(step, keys) ||
        typeof step.selector !== 'string' || !step.selector.trim() || step.selector.length > 240 ||
        (assertion && (typeof step.expected !== 'string' || step.expected.length > 2000)) ||
        (action === 'fill' && (typeof step.value !== 'string' || step.value.length > 1000))) {
      invalid('浏览器步骤需要 action 和 selector，text/value 需要 expected，fill 需要 value');
    }
    if (assertion) assertions++;
  }
  if (!assertions) invalid('浏览器验收至少需要一个 text 或 value 断言');
}

function httpStartup(definition) {
  return { entry: definition.entry, cases: definition.cases.map(({ expected, ...request }) => ({ request, expected })) };
}

function compareBrowser(definition, response) {
  const { observations } = response || {};
  if (response?.backend !== 'electron-chromium' || !Array.isArray(observations) ||
      observations.length !== definition.steps.length) {
    return { state: 'failed', checked: 0, failed: 0, issues: [], detail: '浏览器未完成所有验收步骤' };
  }
  const issues = [];
  definition.steps.forEach((step, i) => {
    const observation = observations[i];
    let message;
    if (observation?.ok !== true) message = typeof observation?.detail === 'string' ? observation.detail.slice(0, 400) : '浏览器操作失败';
    else if (Object.hasOwn(step, 'expected') && observation.value !== step.expected) {
      const actual = typeof observation.value === 'string' ? summarize(observation.value) : '没有取得结果';
      message = `期望 ${summarize(step.expected)}，实际 ${actual}`;
    }
    if (message) issues.push({ path: definition.entry, message: `步骤 ${i + 1}：${message}` });
  });
  return { backend: response.backend, state: issues.length ? 'failed' : 'passed', checked: observations.length, failed: issues.length, issues };
}

module.exports = { parseWebCheck, httpStartup, compareBrowser };
