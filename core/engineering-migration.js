'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { StoreError } = require('./store');
const { hasKeys, finite } = require('./engineering-acceptance');
const { validatePath } = require('./modules/workspace');

const BACKEND = 'windows-appcontainer';
const MAX_CONTRACT_BYTES = 36000;
const MAX_SAMPLE_BYTES = 3072;
const MAX_LINE_BYTES = 4096;
const SAMPLE_ID = '00000000-0000-0000-0000-000000000000';

function invalid(message) { throw new StoreError(message, 'INVALID_PARAMS'); }

function validateEntry(entry) {
  const safe = typeof entry === 'string' && validatePath(entry, { protectWorkbenchData: false });
  if (!safe?.success || safe.data !== entry || /%(?:2e|2f|5c|25|3a)|~\d/i.test(entry)) {
    throw new StoreError('迁移入口和旧版读取入口须为安全的候选相对路径', 'PATH_ESCAPE_DENIED');
  }
  if (!/\.(?:js|mjs|cjs)$/i.test(entry)) invalid('迁移入口和旧版读取入口须为 JavaScript 文件');
}

function rehearsal(definition) {
  // The two migration runs start with independent copies of the host-held backup bytes.
  const backup = JSON.stringify(definition.legacy);
  const legacy = () => JSON.parse(backup);
  return [
    { label: '迁移样本', entry: definition.entry, capture: true,
      request: { operation: 'migrate', data: legacy() }, expected: { status: 'migrated', data: structuredClone(definition.expected) } },
    { label: '注入故障与回退', entry: definition.entry, capture: true,
      request: { operation: 'migrate', data: legacy(), failAfterWrite: true }, expected: { status: 'failed', data: legacy() } },
    { label: '旧版读取恢复数据', entry: definition.legacyEntry, capture: false,
      request: { operation: 'load', data: legacy() }, expected: { status: 'loaded', data: legacy() } },
  ];
}

function parseMigration(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > MAX_CONTRACT_BYTES) invalid('请填写迁移验收 JSON，最大 36 KB');
  let data;
  try { data = JSON.parse(source); } catch { invalid('迁移验收 JSON 格式无效'); }
  if (!hasKeys(data, ['entry', 'legacyEntry', 'legacy', 'expected'])) invalid('迁移验收 JSON 需要 entry、legacyEntry、legacy 和 expected');
  const { entry, legacyEntry, legacy, expected } = data;
  validateEntry(entry);
  validateEntry(legacyEntry);
  if ([legacy, expected].some((value) => !finite(value) || Buffer.byteLength(JSON.stringify(value)) > MAX_SAMPLE_BYTES)) {
    invalid('旧版和迁移预期 JSON 样本分别最多 3 KiB，嵌套须在支持范围内');
  }
  const definition = { entry, legacyEntry, legacy, expected };
  for (const { request, expected: value } of rehearsal(definition)) {
    if ([{ type: 'request', id: SAMPLE_ID, request }, { type: 'response', id: SAMPLE_ID, value }]
      .some((line) => Buffer.byteLength(JSON.stringify(line)) > MAX_LINE_BYTES)) {
      invalid('迁移验收请求和响应行分别最多 4 KiB');
    }
  }
  return { ...definition, migrationId: createHash('sha256').update(JSON.stringify(definition)).digest('hex') };
}

async function runMigration(definition, run, { signal } = {}) {
  const report = { backend: BACKEND, state: 'passed', checked: 0, failed: 0, issues: [], migrationChecks: [] };
  const cancel = () => ({ ...report, state: 'cancelled', detail: '迁移演练已取消' });
  let restored;
  for (const { label, entry, request, expected, capture } of rehearsal(definition)) {
    if (signal?.aborted) return cancel();
    let outcome;
    if (!capture && restored === undefined) {
      outcome = { backend: BACKEND, state: 'skipped', checked: 0, failed: 0, detail: '未验证恢复文件，未运行旧版读取' };
    } else {
      if (!capture) request.data = structuredClone(restored);
      try { outcome = await run({ entry, cases: [{ request, expected }] }, { captureMigrationData: capture }); }
      catch { outcome = { backend: BACKEND, state: 'failed', checked: 0, failed: 0, detail: '无法完成隔离迁移步骤' }; }
    }
    if (signal?.aborted || outcome?.state === 'cancelled') return cancel();

    if (outcome?.backend !== BACKEND || !['passed', 'failed', 'skipped'].includes(outcome?.state) ||
        (outcome.state === 'passed' && (outcome.checked !== 1 || outcome.failed !== 0))) {
      outcome = { state: 'failed', checked: 0, failed: 0, detail: '迁移步骤未取得有效的 Windows 隔离结果' };
    }
    const expectedData = request.failAfterWrite ? definition.legacy : definition.expected;
    if (capture && outcome.state === 'passed') {
      if (!Object.hasOwn(outcome, 'migrationData') || !isDeepStrictEqual(outcome.migrationData, expectedData)) {
        outcome = { state: 'failed', checked: 1, failed: 1, detail: '隔离数据文件缺失，或内容与此步骤预期不一致' };
      } else if (request.failAfterWrite) {
        // The host verified these bytes after the migration sandbox exited, then hands their
        // parsed value to a fresh sandbox with the old reader.
        restored = structuredClone(outcome.migrationData);
      }
    }
    const { state, checked, failed, detail } = outcome;
    const step = { label, state, checked: checked === 1 ? 1 : 0, failed: failed === 1 ? 1 : 0 };
    if (typeof detail === 'string' && detail) step.detail = detail.slice(0, 240);
    report.migrationChecks.push(step);
    report.checked += step.checked;
    report.failed += step.failed;
    if (state !== 'passed') {
      if (state === 'failed' || report.state === 'passed') report.state = state;
      // Keep reports bounded and avoid persisting the old data or echoed migration values in diagnostics.
      report.issues.push({ path: entry, message: `${label}：${step.detail || '候选响应与验收预期不一致'}` });
    }
  }
  return report;
}

module.exports = { parseMigration, runMigration };
