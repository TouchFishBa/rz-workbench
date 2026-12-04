'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { StoreError } = require('./store');
const { hasKeys, finite, summarize } = require('./engineering-acceptance');
const { validatePath } = require('./modules/workspace');

const READY = '{"type":"ready"}';

function invalid(message) { throw new StoreError(message, 'INVALID_PARAMS'); }

function parseStartup(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 36000) invalid('请填写启动验收 JSON，最大 36 KB');
  let data;
  try { data = JSON.parse(source); } catch { invalid('启动验收 JSON 格式无效'); }
  if (!hasKeys(data, ['entry', 'cases'])) invalid('启动验收 JSON 需要 entry 和 cases');
  const { entry, cases } = data;
  const safe = typeof entry === 'string' && validatePath(entry, { protectWorkbenchData: false });
  if (!safe?.success || safe.data !== entry || /%(?:2e|2f|5c|25|3a)|~\d/i.test(entry)) {
    throw new StoreError('启动入口须为安全的候选相对路径', 'PATH_ESCAPE_DENIED');
  }
  if (!/\.(?:js|mjs|cjs)$/i.test(entry)) invalid('启动入口须为 JavaScript 文件');
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 5) invalid('请填写 1 至 5 条启动验收用例');
  for (const item of cases) {
    if (!hasKeys(item, ['request', 'expected']) || !finite(item) || [item.request, item.expected]
      .some((value) => Buffer.byteLength(JSON.stringify(value)) > 3072)) invalid('每条用例需要 request 和 expected，分别最多 3 KiB');
  }
  return { entry, cases, startupId: createHash('sha256').update(JSON.stringify({ entry, cases })).digest('hex') };
}

function startupInputs(definition) {
  return definition.cases.map(({ request }) => JSON.stringify({ type: 'request', id: randomUUID(), request }));
}

function assessStartup(definition, inputs, result, describeRequest) {
  const failed = (detail) => ({ state: 'failed', checked: 0, failed: 0, issues: [], detail, exitCode: result.exitCode });
  if (result.timedOut) return failed('候选启动或行为探测超时，进程已回收');
  if (typeof result.stdout !== 'string' || Buffer.byteLength(result.stdout) > 24000) return failed('候选输出无效或超出上限');
  const lines = result.stdout.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines[0] !== READY) return failed('候选进程未报告就绪');
  if (result.startupExchanged !== true || lines.length !== inputs.length + 1) return failed('候选进程未完整完成行为探测');
  if (result.exitCode !== 0) return failed('候选进程未正常退出');
  const issues = [];
  for (const [index, input] of inputs.entries()) {
    let observation;
    try { observation = JSON.parse(lines[index + 1]); }
    catch { return failed(`用例 ${index + 1} 的候选响应不是有效 JSON`); }
    if (!hasKeys(observation, ['type', 'id', 'value']) || observation.type !== 'response' ||
      observation.id !== JSON.parse(input).id || !finite(observation.value)) {
      return failed(`用例 ${index + 1} 的候选响应与请求不匹配`);
    }
    const expected = definition.cases[index].expected;
    if (!isDeepStrictEqual(observation.value, expected)) {
      const request = describeRequest ? ` (${describeRequest(definition.cases[index].request)})` : '';
      issues.push({ path: definition.entry,
        message: `用例 ${index + 1}${request}：期望 ${summarize(expected)}，实际 ${summarize(observation.value)}` });
    }
  }
  return { state: issues.length ? 'failed' : 'passed', checked: inputs.length, failed: issues.length, issues, exitCode: 0 };
}

module.exports = { parseStartup, startupInputs, assessStartup };
