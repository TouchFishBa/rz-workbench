'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { StoreError } = require('./store');
require('./modules/errors');
require('./modules/util');
const { validatePath } = require('./modules/workspace');

const MAX_CONTRACT_BYTES = 36000;
const MAX_VALUE_BYTES = 3072;

function invalid(message) { throw new StoreError(message, 'INVALID_PARAMS'); }

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function finite(value, depth = 0) {
  if (depth > 32) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  return value === null || typeof value !== 'object' || Object.values(value).every((item) => finite(item, depth + 1));
}

function summarize(value) {
  const text = JSON.stringify(value);
  return text.length > 400 ? text.slice(0, 400) + '…' : text;
}

function parseAcceptance(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > MAX_CONTRACT_BYTES) invalid('请填写验收 JSON，最大 36 KB');
  let data;
  try { data = JSON.parse(source); } catch { invalid('验收 JSON 格式无效'); }
  if (!hasKeys(data, ['entry', 'exportName', 'cases'])) invalid('验收 JSON 需要 entry、exportName 和 cases');
  const { entry, exportName, cases } = data;
  const safe = typeof entry === 'string' ? validatePath(entry, { protectWorkbenchData: false }) : null;
  if (!safe?.success || safe.data !== entry || /%(?:2e|2f|5c|25|3a)/i.test(entry)) {
    throw new StoreError('验收入口必须是安全的候选相对路径', 'PATH_ESCAPE_DENIED');
  }
  if (!/\.(?:js|mjs|cjs)$/i.test(entry) || typeof exportName !== 'string' || !/^[\w$]{1,100}$/.test(exportName)) {
    invalid('验收入口须为 JavaScript 文件，exportName 须为函数名或 default');
  }
  if (!Array.isArray(cases) || !cases.length || cases.length > 5) invalid('请填写 1 至 5 条验收用例');
  for (const item of cases) {
    if (!hasKeys(item, ['args', 'expected']) || !Array.isArray(item.args) || !finite(item) ||
        [item.args, item.expected].some((value) => Buffer.byteLength(JSON.stringify(value)) > MAX_VALUE_BYTES)) {
      invalid('每条用例需包含 args 数组与 expected JSON 值，分别最多 3 KiB');
    }
  }
  const acceptanceId = createHash('sha256').update(JSON.stringify({ entry, exportName, cases })).digest('hex');
  return { acceptanceId, request: { entry, exportName, inputs: cases.map((item) => item.args) }, expected: cases.map((item) => item.expected) };
}

function compareObservations(acceptance, observations) {
  if (!Array.isArray(observations) || observations.length !== acceptance.expected.length || observations.some((value) =>
    !(hasKeys(value, ['returned', 'value']) && value.returned === true && finite(value.value)) &&
    !(hasKeys(value, ['returned', 'reason']) && value.returned === false && typeof value.reason === 'string' && value.reason.length <= 240))) {
    return { state: 'skipped', checked: 0, failed: 0, issues: [], detail: '候选进程未返回完整的观测结果' };
  }
  const issues = [];
  for (const [index, value] of observations.entries()) {
    const expected = acceptance.expected[index];
    if (value.returned && isDeepStrictEqual(value.value, expected)) continue;
    issues.push({ path: acceptance.request.entry, message: value.returned
      ? `用例 ${index + 1}：期望 ${summarize(expected)}，实际 ${summarize(value.value)}`
      : `用例 ${index + 1}：没有取得返回值（${value.reason}）` });
  }
  return { state: issues.length ? 'failed' : 'passed', checked: observations.length, failed: issues.length, issues };
}

module.exports = { parseAcceptance, compareObservations, hasKeys, finite, summarize };
