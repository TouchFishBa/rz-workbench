'use strict';
/**
 * P2 日志与检索测试门（纯 Node，无需 Electron / 网络）
 * 覆盖：判级下沉 parity · JSONL 落盘/滚动/保留期/重启接续 · Demo 内存降级 ·
 *       Journal 捕获（工具/确认/提醒） · query_logs 过滤 · search scope:all ·
 *       memo 兜底模块 CRUD 与模型路由 · 注册防漂移
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createKernel, WBCore } = require('../core/modules');
const { Workbench } = require('../core');

const E = WBCore.Errors, U = WBCore.Util, T = WBCore.Tools, St = WBCore.Storage;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-logs-'));
let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

const MockBrain = class {
  constructor(plan) { this.plan = plan; this.n = 0; this.config = { maxToolRounds: 6 }; }
  isConfigured() { return true; }
  describe() { return { provider: 'openai', providerLabel: 'Mock', configured: true, model: 'mock-1', toolCalling: true, maxToolRounds: 6 }; }
  async chat() { const v = this.plan[Math.min(this.n, this.plan.length - 1)]; this.n++; return v; }
};
const ctxOf = (k) => ({
  registry: k.registry, datalayer: k.datalayer, generator: k.generator,
  universe: k.universe, audit: k.audit, permission: k.permission, guard: k.guard,
  agent: k.agent, settings: k.settings, uibridge: k.uibridge, selfmodel: k.selfmodel,
  logstore: k.logstore, actor: 'agent',
});
const stubSettings = (over) => ({ get: (key) => ({ success: true, data: { value: over[key] } }) });

async function run() {
  // ---- 1. 判级下沉：shim 与内核同一份 API，逐样本 parity ----
  const LL = require('../renderer/log-level.js');
  assert.equal(LL, WBCore.LogLevel, 'renderer shim 就是内核 LogLevel');
  const samples = [
    [{ stream: 'stderr', text: '0.45.628.145 I slot print_timing: id 0 | task 134 | prompt eval time = 93.35 ms' }, undefined, 'info'],
    [{ stream: 'stderr', text: 'INFO:     127.0.0.1 - "GET /health" 200 OK' }, undefined, 'info'],
    [{ stream: 'stderr', text: 'WARN  deprecated config option' }, undefined, 'warn'],
    [{ stream: 'stderr', text: 'npm ERR! missing script: dev' }, undefined, 'error'],
    [{ stream: 'stderr', text: 'ModuleNotFoundError: No module named PIL' }, undefined, 'error'],
    [{ stream: 'stdout', text: '0 errors, 0 warnings' }, undefined, 'info'],
    [{ stream: 'system', text: '$ npm run dev' }, undefined, 'sys'],
    [{ stream: 'system', text: '⚠ 进程已退出（code=1）' }, undefined, 'error'],
    [{ stream: 'stderr', text: '  File "cli.py", line 12, in <module>' }, 'error', 'error'],
    [{ stream: 'stderr', text: '    from PIL import Image' }, 'error', 'error'],
    [{ stream: 'stdout', text: ' listening on 3000' }, 'error', 'info'],
    [{ stream: 'stdout', text: '连接超时，重试中' }, undefined, 'warn'],
    [{ stream: 'stderr', text: 'Error: ENOENT no such file' }, undefined, 'error'],
    [{ stream: 'stdout', text: '没有错误' }, undefined, 'info'],
    [{ level: 'warn', text: 'ERROR something' }, undefined, 'warn'],
    [null, undefined, 'info'],
  ];
  for (const [line, prev, want] of samples) {
    assert.equal(WBCore.LogLevel.levelOf(line, prev), want, `判级 parity：${line ? line.text : 'null'}`);
  }
  const tb = [
    { stream: 'stderr', text: 'Traceback (most recent call last):' },
    { stream: 'stderr', text: '  File "cli.py", line 12, in <module>' },
    { stream: 'stderr', text: "ModuleNotFoundError: No module named 'PIL'" },
    { stream: 'stderr', text: '0.45.628.174 I slot print_timing: total time = 419 ms' },
  ];
  WBCore.LogLevel.decorate(tb);
  assert.deepEqual(tb.map((x) => x.level), ['error', 'error', 'error', 'info'], 'traceback 整段标红不串色');
  ok('判级下沉：shim 同源 / 16 样本 parity / traceback 上下文');

  // ---- 2. 真实宿主：进程日志落 JSONL，RPC 可查，重启仍在 ----
  const wb = new Workbench({ dataFile: path.join(tmp, 'data', 'bench.json'), controlRoot: path.join(tmp, 'control') });
  const now = Date.now();
  wb.pm._push('proj_a', 'stderr', 'npm ERR! missing script: dev');
  wb.pm._push('proj_a', 'stdout', 'listening on 3000');
  wb.pm._push('proj_b', 'system', '$ npm run dev');
  const logsDir = path.join(tmp, 'data', 'logs');
  const day = WBCore.LogStore.dayKey(now);
  assert.ok(fs.existsSync(path.join(logsDir, 'proj_a', `${day}.jsonl`)), '项目日志真实落盘');
  const qErr = await WBCore.RPC.handle(wb.kernel, 'logs.query', { level: 'error' });
  assert.ok(qErr.success && qErr.data.total === 1 && qErr.data.items[0].projectId === 'proj_a', 'RPC logs.query 按级别查报错');
  assert.equal(qErr.data.items[0].level, 'error', '落盘前已判级');
  const qProj = await WBCore.RPC.handle(wb.kernel, 'logs.query', { projectId: 'proj_b' });
  assert.ok(qProj.data.total === 1 && qProj.data.items[0].level === 'sys', '按项目过滤');
  const stats = await WBCore.RPC.handle(wb.kernel, 'logs.stats', {});
  assert.ok(stats.data.supported && stats.data.projects.includes('proj_a'), 'logs.stats');
  // 重启接续：新 Workbench 同数据目录，旧日志可查，新日志续写不覆盖
  const wb2 = new Workbench({ dataFile: path.join(tmp, 'data', 'bench.json'), controlRoot: path.join(tmp, 'control') });
  wb2.pm._push('proj_a', 'stdout', 'after restart');
  const qRestart = await WBCore.RPC.handle(wb2.kernel, 'logs.query', { projectId: 'proj_a' });
  assert.equal(qRestart.data.total, 3, '重启后旧日志仍在且续写');
  assert.ok(qRestart.data.items.some((x) => x.text === 'after restart'));
  ok('真实宿主：pm 日志落 JSONL / RPC 查询 / 重启接续');

  // ---- 3. 滚动与保留期（真实 fs + 小阈值桩配置） ----
  const io = wb2._logIO();
  const roller = new WBCore.LogStore.LogStore({ logIO: io, settings: stubSettings({ 'logs.maxFileBytes': 200, 'logs.retentionDays': 30, 'data.logBufferSize': 2000 }) });
  for (let i = 0; i < 10; i++) roller.appendLog('proj_roll', { ts: now, stream: 'stdout', text: 'x'.repeat(80) });
  const rollFiles = fs.readdirSync(path.join(logsDir, 'proj_roll'));
  assert.ok(rollFiles.length > 1, `超过阈值滚动新文件（${rollFiles.length} 个）`);
  assert.equal(roller.query({ projectId: 'proj_roll' }).data.total, 10, '滚动后跨文件聚合查询');
  // 保留期：预置过期文件，下一次写入触发清理
  const oldDir = path.join(logsDir, 'proj_roll');
  fs.writeFileSync(path.join(oldDir, '2020-01-01.jsonl'), JSON.stringify({ at: 1577836800000, stream: 'stdout', text: 'old', level: 'info' }) + '\n');
  const cleaner = new WBCore.LogStore.LogStore({ logIO: io, settings: stubSettings({ 'logs.maxFileBytes': 1000000, 'logs.retentionDays': 1, 'data.logBufferSize': 2000 }) });
  cleaner.appendLog('proj_roll', { ts: now, stream: 'stdout', text: 'trigger cleanup' });
  assert.ok(!fs.existsSync(path.join(oldDir, '2020-01-01.jsonl')), '过期日志文件被清理');
  assert.ok(fs.existsSync(path.join(oldDir, `${day}.jsonl`)), '近期日志保留');
  wb.kernel.destroy(); wb2.kernel.destroy();
  ok('滚动与保留期：阈值滚动 / 跨文件查询 / 过期清理');

  // ---- 4. Demo 降级：内存环形 + 诚实声明 ----
  const kd = createKernel({ adapter: new St.MemoryAdapter() });
  assert.equal(kd.logstore.supported, false, '无 logIO 诚实降级');
  for (let i = 0; i < 30; i++) kd.logstore.appendLog('p', { ts: now + i, stream: 'stdout', text: `line ${i}` });
  kd.settings.set('data.logBufferSize', 100);
  for (let i = 0; i < 200; i++) kd.logstore.appendLog('p', { ts: now + i, stream: 'stdout', text: `flood ${i}` });
  assert.ok(kd.logstore.memLogs.length <= 100, '内存环形有上限');
  const dq = kd.logstore.query({ search: 'flood' });
  assert.ok(dq.data.total > 0 && dq.data.notice, 'Demo 可查但明说不持久');
  kd.destroy();
  ok('Demo 降级：内存环形上限 / 查询可用 / 诚实声明');

  // ---- 5. Journal 捕获：工具调用 / 写入确认 / 到点提醒 ----
  const k5 = createKernel({ adapter: new St.MemoryAdapter() });
  k5.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'q1', name: 'query_module', arguments: { module_id: 'memo' } }] },
    { ok: true, text: '备忘现在是空的。', toolCalls: [] },
  ]);
  await k5.agent.chat({ message: '备忘里有什么' });
  const jTool = k5.logstore.query({ scope: 'journal', search: 'query_module' });
  assert.ok(jTool.data.total >= 1 && jTool.data.items[0].kind === 'tool', '工具调用入 journal');
  k5.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'w1', name: 'propose_write', arguments: { module_id: 'memo', payload: { title: '测试备忘', content: '斑马线观察记录' }, reason: '用户要存' } }] },
  ]);
  const r5 = await k5.agent.chat({ message: '存一下这个：斑马线观察记录' });
  assert.ok(r5.needsConfirm, 'memo 写入走预览确认');
  const c5 = await k5.agent.confirm({ token: r5.preview.token });
  assert.ok(c5.ok);
  const jConfirm = k5.logstore.query({ scope: 'journal', search: 'memo.create' });
  assert.ok(jConfirm.data.total >= 1 && jConfirm.data.items[0].ok === true, '确认落库入 journal');
  k5.emit('reminder', { items: [{ title: '测试提醒' }], at: now });
  const jRemind = k5.logstore.query({ scope: 'journal', search: '测试提醒' });
  assert.ok(jRemind.data.total >= 1 && jRemind.data.items[0].kind === 'reminder', '提醒入 journal');
  ok('Journal：工具 / 确认 / 提醒三类流水捕获');

  // ---- 6. query_logs 工具：各过滤项 ----
  const ctx5 = ctxOf(k5);
  k5.logstore.appendLog('p1', { ts: now - 2 * 86400000, stream: 'stderr', text: '上周三的报错 Connection refused' });
  k5.logstore.appendLog('p1', { ts: now, stream: 'stdout', text: '今天正常' });
  k5.logstore.appendLog('p2', { ts: now, stream: 'stderr', text: '另一个项目 Timeout' });
  const tAll = T.execute('query_logs', {}, ctx5);
  assert.ok(tAll.success && tAll.data.total === 3, 'query_logs 默认跨项目');
  const tErr = T.execute('query_logs', { level: 'error' }, ctx5);
  assert.equal(tErr.data.total, 1, 'level 过滤（Timeout 按内容判 warn 而非 error）');
  assert.equal(T.execute('query_logs', { level: 'warn' }, ctx5).data.total, 1, 'warn 级别过滤');
  const tDay = T.execute('query_logs', { from: U.fmtDate(now - 2 * 86400000, 'date'), to: U.fmtDate(now - 2 * 86400000, 'date') }, ctx5);
  assert.equal(tDay.data.total, 1, 'from/to 日期字符串过滤');
  assert.ok(tDay.data.items[0].text.includes('Connection refused'));
  const tSearch = T.execute('query_logs', { search: 'timeout' }, ctx5);
  assert.equal(tSearch.data.total, 1, 'search 大小写不敏感');
  const tProj = T.execute('query_logs', { projectId: 'p2' }, ctx5);
  assert.equal(tProj.data.total, 1, 'projectId 过滤');
  const tLimit = T.execute('query_logs', { limit: 1 }, ctx5);
  assert.equal(tLimit.data.items.length, 1, 'limit 截断');
  assert.ok(tLimit.data.total === 3, 'total 仍是全量命中数');
  ok('query_logs：跨项目 / level / 日期 / search / projectId / limit');

  // ---- 7. search_workbench scope:all 聚合 ----
  k5.settings.set('ui.theme', 'dark');
  k5.logstore.appendLog('p3', { ts: now, stream: 'stdout', text: '斑马线日志命中' });
  k5.logstore.journal({ kind: 'tool', actor: 'agent', name: '斑马线工具', ok: true, summary: '测试' });
  const uniCreate = await WBCore.RPC.handle(k5, 'universe.call', { tool: 'create_module', args: { kind: 'data', name: '斑马线模块' } });
  assert.ok(uniCreate.success, '宇宙建模块');
  const all = T.execute('search_workbench', { query: '斑马线', scope: 'all' }, ctx5);
  assert.ok(all.success);
  const sources = all.data.hits.map((h) => h.source || h.moduleId);
  assert.ok(sources.includes('memo'), '业务模块命中');
  assert.ok(sources.includes('logs'), '日志命中');
  assert.ok(sources.includes('journal'), 'journal 命中');
  assert.ok(sources.includes('universe'), '宇宙命中');
  const allDark = T.execute('search_workbench', { query: 'dark', scope: 'all' }, ctx5);
  assert.ok(allDark.data.hits.some((h) => h.source === 'settings'), '配置命中');
  const defOnly = T.execute('search_workbench', { query: '斑马线' }, ctx5);
  assert.ok(defOnly.data.hits.every((h) => !h.source), '默认 scope 行为不变（只搜业务模块）');
  ok('search scope:all：模块/配置/日志/journal/宇宙聚合，默认行为不变');

  // ---- 8. memo 兜底模块：CRUD + 检索 ----
  const m = k5.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '灵感', content: '做一个本地-first 的工作台', tags: ['想法'], source: '用户原话' } }, { actor: 'user' });
  assert.ok(m.success && m.data.id && m.data.createdAt, 'memo 新增');
  assert.equal(k5.registry.invoke('memo', 'query', { search: '本地-first' }, { actor: 'user' }).data.total, 1, 'memo 全文检索');
  assert.ok(k5.registry.invoke('memo', 'query', { tags: '想法' }, { actor: 'user' }).data.total >= 1, 'memo 标签筛选');
  const mu = k5.registry.invoke('memo', 'mutate', { action: 'update', payload: { id: m.data.id, patch: { content: '改过的内容' } } }, { actor: 'user' });
  assert.ok(mu.success && mu.data.content === '改过的内容', 'memo 编辑');
  assert.ok(k5.registry.invoke('memo', 'mutate', { action: 'delete', payload: { id: m.data.id } }, { actor: 'user' }).success, 'memo 删除');
  const bad = k5.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '缺内容' } }, { actor: 'user' });
  assert.equal(bad.error.code, 'VALIDATION_ERROR', 'memo 必填校验');
  k5.destroy();
  ok('memo：CRUD / 检索 / 标签 / 必填校验');

  // ---- 9. 注册防漂移 ----
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  for (const f of ['loglevel.js', 'logstore.js', 'defs/memo.js']) {
    assert.ok(html.includes(`../core/modules/${f}`), `index.html 加载 ${f}`);
  }
  const kernelIndex = fs.readFileSync(path.join(root, 'core', 'modules', 'index.js'), 'utf8');
  for (const f of ['loglevel', 'logstore', 'defs/memo']) {
    assert.ok(kernelIndex.includes(`'${f}'`), `core/modules/index.js 加载 ${f}`);
  }
  const legacy = fs.readFileSync(path.join(root, 'renderer', 'legacy.html'), 'utf8');
  assert.ok(legacy.indexOf('../core/modules/loglevel.js') < legacy.indexOf('src="log-level.js"'), 'legacy 先加载内核判级再加载 shim');
  ok('注册防漂移：双加载列表 / legacy shim 顺序');

  console.log(`\n全部通过：${passed} 组断言（logs-test）`);
}

run().catch((err) => { console.error(err); process.exit(1); });
