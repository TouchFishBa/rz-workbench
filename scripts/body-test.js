'use strict';
/**
 * P4 身体补齐测试门（纯 Node）
 * 覆盖：完整字段编辑（加/删/改字段、加枚举选项）预览/确认/审计撤销/数据兼容 ·
 *       内置模块锁定 · 确认模式不偷写 · UI 外观执行器白名单 · inspect_self focus=ui
 */
const assert = require('node:assert/strict');
const { createKernel, WBCore } = require('../core/modules');

const E = WBCore.Errors, U = WBCore.Util, T = WBCore.Tools, St = WBCore.Storage;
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
  logstore: k.logstore, cache: k.cache, actor: 'agent',
});
const fieldKeys = (k, id) => k.registry.get(id).schema.fields.map((f) => f.key);

async function run() {
  // ---- 1. 加字段：提案 → 预览 → 确认 → 落库 → 审计撤销 ----
  const k1 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k1.agent.setWriteMode('auto');
  const c1 = ctxOf(k1);
  const add = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'add_field', field: { key: 'gender', label: '性别', type: 'enum', options: ['公', '母', '未知'] } }, c1);
  assert.ok(add.success && add.data.__proposal === 'schema', '加字段产出 schema 提案');
  assert.equal(add.data.fieldOps[0].op, 'add_field');
  const pv1 = k1.agent._previewFromProposal({ kind: 'schema', data: add.data }, '加性别');
  assert.ok(pv1.title.includes('字段结构') && pv1.changes.length === 1, '预览展示字段结构变更');
  const d1 = await k1.agent.confirm({ token: pv1.token });
  assert.ok(d1.ok && d1.changeId, '确认落库并返回变更编号');
  assert.ok(fieldKeys(k1, 'memo').includes('gender'), '运行时 schema 新增字段');
  const w1 = k1.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '咪咪', content: '一只猫', gender: '母' } }, { actor: 'user' });
  assert.ok(w1.success, '新字段可写入');
  const u1 = T.execute('audit', { action: 'undo', changeId: d1.changeId }, c1);
  assert.ok(u1.success && !fieldKeys(k1, 'memo').includes('gender'), '审计撤销后字段移除');
  ok('加字段：提案/预览/确认/写入/审计撤销');

  // ---- 2. 改字段 + 删字段：数据兼容与危险预览 ----
  const k2 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k2.agent.setWriteMode('auto');
  const c2 = ctxOf(k2);
  const up = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'update_field', field_key: 'content', patch: { required: true, label: '内容详情' } }, c2);
  const d2 = await k2.agent.confirm({ token: k2.agent._previewFromProposal({ kind: 'schema', data: up.data }, '改必填').token });
  const cf = k2.registry.get('memo').schema.fields.find((f) => f.key === 'content');
  assert.ok(d2.ok && cf.required === true && cf.label === '内容详情', '改字段必填与标签生效');
  const add2 = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'add_field', field: { key: 'gender', label: '性别', type: 'enum', options: ['公', '母'] } }, c2);
  await k2.agent.confirm({ token: k2.agent._previewFromProposal({ kind: 'schema', data: add2.data }, 'x').token });
  k2.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '花花', content: '另一只猫', gender: '公' } }, { actor: 'user' });
  const rm = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'remove_field', field_key: 'gender' }, c2);
  const pvRm = k2.agent._previewFromProposal({ kind: 'schema', data: rm.data }, '删字段');
  assert.equal(pvRm.danger, true, '删字段预览标记危险');
  const dRm = await k2.agent.confirm({ token: pvRm.token });
  assert.ok(dRm.ok && !fieldKeys(k2, 'memo').includes('gender'), '删字段生效');
  const row = k2.registry.invoke('memo', 'query', { limit: 10 }, { actor: 'user' }).data.items.find((x) => x.title === '花花');
  assert.equal(row.gender, '公', '删字段不物理删除记录里的值');
  const primary0 = k2.registry.get('memo').schema.primary;
  const rmPrimary = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'remove_field', field_key: primary0 }, c2);
  assert.ok(rmPrimary.success, '主键字段可删（自动兜底）');
  const dP = await k2.agent.confirm({ token: k2.agent._previewFromProposal({ kind: 'schema', data: rmPrimary.data }, '删主键').token });
  assert.ok(dP.ok && k2.registry.get('memo').schema.primary !== primary0, '删主键后自动改用其余字段');
  const dup = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'add_field', field: { key: 'content', label: '重复', type: 'text' } }, c2);
  assert.ok(!dup.success, '重复 key 拒绝');
  ok('改字段/删字段：危险预览 / 数据保留 / 主键可删兜底 / 重复拒绝');

  // ---- 3. 内置模块开放修改 + 时间轴可删兜底 + 加枚举选项兼容 ----
  const k3 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k3.agent.setWriteMode('auto');
  const c3 = ctxOf(k3);
  const locked = T.execute('propose_module', { action: 'schema', module_id: 'ledger', op: 'add_field', field: { key: 'x', label: 'x', type: 'text' } }, c3);
  assert.ok(locked.success, '内置模块开放字段修改');
  const dLocked = await k3.agent.confirm({ token: k3.agent._previewFromProposal({ kind: 'schema', data: locked.data }, '内置加字段').token });
  assert.ok(dLocked.ok && k3.registry.manifest.modules.ledger.custom && k3.registry.manifest.modules.ledger.customDef, '内置模块转可编辑并持久化 customDef');
  const dateKey3 = k3.registry.get('ledger').schema.dateField;
  const rmDate = T.execute('propose_module', { action: 'schema', module_id: 'ledger', op: 'remove_field', field_key: dateKey3 }, c3);
  assert.ok(rmDate.success, '时间轴字段可删');
  const dDate = await k3.agent.confirm({ token: k3.agent._previewFromProposal({ kind: 'schema', data: rmDate.data }, '删时间轴').token });
  assert.ok(dDate.ok && k3.registry.get('ledger').schema.dateField === 'createdAt', '删时间轴后回退创建时间');
  const undo3 = T.execute('audit', { action: 'undo', changeId: dDate.changeId }, c3);
  assert.ok(undo3.success && k3.registry.get('ledger').schema.dateField === dateKey3, '审计撤销恢复时间轴字段');
  const todo = k3.generator.generate('待办清单模块，有状态');
  const todoId = todo.data.module.metadata.id;
  const enumField = k3.registry.get(todoId).schema.fields.find((f) => f.type === 'enum');
  assert.ok(enumField, '生成的待办模块有枚举字段');
  const opt = T.execute('propose_module', { action: 'schema', module_id: todoId, op: 'add_options', field_key: enumField.key, add_options: ['已归档'] }, c3);
  assert.ok(opt.success && opt.data.fieldOps[0].op === 'update_field', 'add_options 归一为 update_field');
  const dOpt = await k3.agent.confirm({ token: k3.agent._previewFromProposal({ kind: 'schema', data: opt.data }, '加状态').token });
  assert.ok(dOpt.ok && k3.registry.get(todoId).schema.fields.find((f) => f.key === enumField.key).options.some((o) => (o.value || o) === '已归档'), '加枚举选项生效');
  ok('内置开放修改 / 时间轴可删兜底 / 审计撤销 / add_options 兼容');

  // ---- 4. 确认模式：模型提案不偷写，确认后才生效 ----
  const k4 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k4.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 's1', name: 'propose_module', arguments: { action: 'schema', module_id: 'memo', op: 'add_field', field: { key: 'gender', label: '性别', type: 'enum', options: ['公', '母'] } } }] },
  ]);
  const chat4 = await k4.agent.chat({ message: '给备忘加个性别下拉' });
  assert.ok(chat4.needsConfirm && chat4.preview && !fieldKeys(k4, 'memo').includes('gender'), '确认模式先预览不落库');
  const d4 = await k4.agent.confirm({ token: chat4.preview.token });
  assert.ok(d4.ok && fieldKeys(k4, 'memo').includes('gender'), '确认后才加字段');
  ok('确认模式：字段编辑先预览后落库');

  // ---- 5. UI 外观执行器：白名单 / ack 往返 / 状态上报 ----
  const events5 = [];
  const k5 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false, onEvent: (type, payload) => events5.push({ type, payload }) });
  k5.agent.setWriteMode('auto'); // 本组验证执行器参数与回执；确认门控由 gating-test 验证。
  const c5 = ctxOf(k5);
  const UI5 = { views: ['memo', 'ledger', 'manager', 'settings'], currentView: 'agent', sidebarOrder: [], sidebarCollapsed: false, theme: 'light' };
  await WBCore.RPC.handle(k5, 'ui.report', UI5);
  const apP = T.execute('ui_command', { action: 'setAppearance', args: { fontSize: 'large', density: 'compact', sidebarWidth: 300 } }, c5);
  const apEvt = events5.filter((e) => e.type === 'ui-command' && e.payload.action === 'setAppearance').pop();
  assert.ok(apEvt, 'setAppearance 下行走事件总线');
  assert.deepEqual(apEvt.payload.args, { fontSize: 'large', density: 'compact', sidebarWidth: 300 }, '外观参数经白名单收敛');
  await WBCore.RPC.handle(k5, 'ui.ack', { id: apEvt.payload.id, ok: true, state: { ...UI5, fontSize: 'large', density: 'compact', sidebarWidth: 300 } });
  assert.ok((await apP).success, '外观命令 ack 往返');
  assert.equal(k5.uibridge.lastReport.fontSize, 'large', '上报保留字号');
  assert.equal(k5.uibridge.lastReport.sidebarWidth, 300, '上报保留侧栏宽');
  assert.equal((await T.execute('ui_command', { action: 'setAppearance', args: { fontSize: 'huge' } }, c5)).error.code, 'INVALID_PARAMS', '字号白名单');
  assert.equal((await T.execute('ui_command', { action: 'setAppearance', args: { sidebarWidth: 999 } }, c5)).error.code, 'INVALID_PARAMS', '侧栏宽范围');
  assert.equal((await T.execute('ui_command', { action: 'setAppearance', args: {} }, c5)).error.code, 'INVALID_PARAMS', '空外观拒绝');
  const rpcP = WBCore.RPC.handle(k5, 'ui.command', { action: 'setAppearance', args: { fontSize: 'small' } });
  const rpcEvt = events5.filter((e) => e.type === 'ui-command' && e.payload.action === 'setAppearance').pop();
  await WBCore.RPC.handle(k5, 'ui.ack', { id: rpcEvt.payload.id, ok: true, state: { ...UI5, fontSize: 'small' } });
  assert.ok((await rpcP).success, '用户通道 ui.command RPC 往返');
  ok('UI 外观执行器：白名单 / ack 往返 / 上报 / RPC');

  // ---- 6. settings 外观键 + settings→UI 桥接 + inspect_self focus=ui ----
  const k6 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false, onEvent: (type, payload) => events5.push({ type, payload }) });
  k6.agent.setWriteMode('auto');
  const c6 = ctxOf(k6);
  await WBCore.RPC.handle(k6, 'ui.report', UI5);
  assert.equal(k6.settings.get('ui.fontSize').data.value, 'medium', '字号默认 medium');
  const setP = T.execute('settings', { action: 'set', key: 'ui.density', value: 'compact' }, c6);
  assert.ok(setP.success, 'settings 设密度');
  const bridgeEvt = events5.filter((e) => e.type === 'ui-command' && e.payload.action === 'setAppearance').pop();
  assert.ok(bridgeEvt && bridgeEvt.payload.args.density === 'compact', 'settings set 顺手桥接 setAppearance');
  await WBCore.RPC.handle(k6, 'ui.ack', { id: bridgeEvt.payload.id, ok: true, state: { ...UI5, density: 'compact' } });
  assert.equal(k6.settings.get('ui.density').data.value, 'compact', '密度落盘');
  assert.equal(k6.settings.set('ui.fontSize', 'huge').success, false, 'settings 字号白名单');
  const selfUi = T.execute('inspect_self', { focus: 'ui' }, c6);
  assert.ok(selfUi.success && selfUi.data.ui.actions.includes('setAppearance'), 'focus=ui 列出外观动作');
  assert.ok(selfUi.data.ui.appearance.fontSize.includes('large'), 'focus=ui 暴露外观可选值');
  ok('settings 外观键 / 桥接 / inspect_self focus=ui');

  // ---- 7. 老数据缺宇宙节点：启动幂等补建后删除可用 ----
  const ad8 = new St.MemoryAdapter();
  const ka = createKernel({ adapter: ad8, seedSamples: false });
  const doc8 = St.readJson(ad8, 'universe', null);
  doc8.modules = doc8.modules.filter((m) => m.refId !== 'memo');
  St.writeJson(ad8, 'universe', doc8);
  ka.destroy();
  const k8 = createKernel({ adapter: ad8, seedSamples: false });
  assert.ok(k8.universe.resolveId('memo').success, '启动补建缺失的 memo 宇宙节点');
  k8.agent.setWriteMode('auto');
  const del8 = T.execute('module_admin', { action: 'delete', id: 'memo', reason: '用户要删' }, ctxOf(k8));
  assert.ok(del8.success, '补建后删除业务模块成功');
  assert.equal(k8.registry.get('memo').state, 'disabled', '删除后侧边栏停用');
  k8.destroy();
  ok('老数据缺节点：启动幂等补建 / 删除恢复可用');

  // ---- 8. 注册防漂移：外观执行器三端齐全 ----
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const shellSrc = fs.readFileSync(path.join(root, 'renderer', 'shell.js'), 'utf8');
  assert.ok(shellSrc.includes("case 'setAppearance'") && shellSrc.includes('applyAppearance'), 'shell 处理 setAppearance');
  const shellCss = fs.readFileSync(path.join(root, 'renderer', 'shell.css'), 'utf8');
  assert.ok(shellCss.includes('--sidebar-width') && shellCss.includes('data-font-size'), 'shell.css 有外观变量');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  assert.ok(html.includes('shell.css'), 'index.html 加载 shell.css');
  const settingsSrc = fs.readFileSync(path.join(root, 'core', 'modules', 'settings.js'), 'utf8');
  assert.ok(settingsSrc.includes("'ui.fontSize'") && settingsSrc.includes("'ui.sidebarWidth'"), 'settings 白名单含外观键');
  ok('注册防漂移：外观执行器 kernel/shell/css/settings 齐全');

  // ---- 9. 回合时限：工具已执行但模型收尾挂起 → 到点返回诚实部分回复，不卡 UI ----
  const k9 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k9.agent.setWriteMode('auto');
  let calls9 = 0;
  k9.agent.llm = {
    config: { maxToolRounds: 6 }, isConfigured: () => true,
    describe: () => ({ provider: 'openai', providerLabel: 'Mock', configured: true, model: 'm', toolCalling: true, maxToolRounds: 6 }),
    async chat() {
      calls9 += 1;
      if (calls9 === 1) {
        await new Promise((r) => setTimeout(r, 1600)); // 耗尽 1.5s 回合预算
        return { ok: true, text: '', toolCalls: [{ id: 'd1', name: 'module_admin', arguments: { action: 'delete', id: 'memo' } }] };
      }
      return new Promise(() => {}); // 收尾轮永久挂起：不应被调用到
    },
  };
  const t9 = Date.now();
  const r9 = await k9.agent.chat({ message: '删除 随手备忘 模块', turnBudgetMs: 1500 });
  assert.ok(Date.now() - t9 < 5000, '挂起收尾轮不会无限卡住整轮');
  assert.equal(calls9, 1, '超时限后不再发起收尾调用');
  assert.ok(r9.toolTrace.length === 1 && r9.toolTrace[0].ok, '已执行的删除保留在工具轨迹');
  assert.equal(k9.registry.get('memo').state, 'disabled', '删除已生效');
  assert.ok(r9.reply.includes('已执行') && r9.notice && r9.notice.includes('时限'), '返回诚实部分回复+时限说明');
  k9.destroy();
  ok('回合时限：收尾挂起到点返回 / 已执行操作如实告知');

  // ---- 10. 默认回合预算回归：U.num 空值必须走 fallback，120s 默认不能被吞成 1s ----
  assert.equal(U.num(undefined, 120000), 120000, 'U.num 缺失值走 fallback');
  assert.equal(U.num('', 6), 6, 'U.num 空串走 fallback');
  assert.equal(U.num('42', 6), 42, 'U.num 数字串正常解析');
  const k10 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  let calls10 = 0;
  k10.agent.llm = {
    config: {}, isConfigured: () => true,
    describe: () => ({ provider: 'openai', providerLabel: 'Mock', configured: true, model: 'm', toolCalling: true, maxToolRounds: 6 }),
    async chat() {
      calls10 += 1;
      await new Promise((r) => setTimeout(r, 1200)); // 超过旧版被吞成的 1s 默认预算
      if (calls10 === 1) return { ok: true, text: '', toolCalls: [{ id: 'q1', name: 'list_modules', arguments: {} }] };
      return { ok: true, text: '一切正常。', toolCalls: [] };
    },
  };
  const r10 = await k10.agent.chat({ message: '工作台怎么样？' });
  assert.equal(calls10, 2, '默认预算支撑多轮工具循环');
  assert.ok(!r10.notice, '不误报 1 秒时限');
  assert.equal(r10.reply, '一切正常。');
  k10.destroy();
  ok('默认回合预算回归：空值回退 / 120s 不被吞');

  // ---- 11. image 字段：加字段 / 写入 / 校验 / 检索 ----
  const k11 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k11.agent.setWriteMode('auto');
  const c11 = ctxOf(k11);
  const addImg = T.execute('propose_module', { action: 'schema', module_id: 'memo', op: 'add_field', field: { key: 'photo', label: '照片', type: 'image' } }, c11);
  assert.ok(addImg.success, 'image 类型通过工具白名单');
  await k11.agent.confirm({ token: k11.agent._previewFromProposal({ kind: 'schema', data: addImg.data }, '加照片').token });
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const wImg = k11.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '咪咪', content: '一只猫', photo: png } }, { actor: 'user' });
  assert.ok(wImg.success && wImg.data.photo === png, '照片 dataURL 可写入');
  const badImg = k11.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '坏', content: 'x', photo: 'not-an-image' } }, { actor: 'user' });
  assert.ok(!badImg.success, '非图片值被拒绝');
  const qImg = k11.datalayer.query({ moduleId: 'memo', params: { search: '咪咪' }, context: { actor: 'agent' } });
  assert.ok(qImg.data.items.some((x) => x.photo === png), '带照片记录可检索');
  k11.destroy();
  ok('image 字段：加字段/写入/校验/检索');

  // ---- 12. 检查点：业务快照可沿增量链恢复 ----
  const k12 = createKernel({ adapter: new St.MemoryAdapter(), seedSamples: false });
  k12.agent.setWriteMode('auto');
  const ck = k12.checkpoint;
  assert.ok(ck, '内核装配检查点服务');
  const rowsOf = (id) => k12.registry.invoke(id, 'query', { limit: 100 }, { actor: 'user' }).data.items;
  const ckA = ck.capture('msg-1');
  k12.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '回撤前', content: 'x' } }, { actor: 'user' });
  const ckB = ck.capture('msg-2');
  k12.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '回撤后', content: 'y' } }, { actor: 'user' });
  const gen12 = k12.generator.generate('回撤临时模块，包含名称');
  const tmpId = gen12.data.module.metadata.id;
  const histBefore = k12.agent.history(100).length;
  const rb1 = ck.rollbackTo(ckB);
  assert.ok(E.isOk(rb1), '恢复 msg-2 的业务快照');
  assert.ok(!rowsOf('memo').some((x) => x.title === '回撤后'), 'msg-2 之后新增记录被撤销');
  assert.ok(rowsOf('memo').some((x) => x.title === '回撤前'), 'msg-2 之前的记录保留');
  assert.ok(!k12.registry.get(tmpId), 'msg-2 之后新建模块被移除');
  assert.equal(k12.agent.history(100).length, histBefore, '仅恢复业务快照时保留对话历史');
  const rb2 = ck.rollbackTo(ckA);
  assert.ok(E.isOk(rb2) && !rowsOf('memo').some((x) => x.title === '回撤前'), '恢复 msg-1 的业务快照');
  const rb3 = ck.rollbackTo(ckB);
  assert.ok(E.isOk(rb3) && rowsOf('memo').some((x) => x.title === '回撤前') && !rowsOf('memo').some((x) => x.title === '回撤后'), '仍可从增量链恢复更晚的业务快照');
  assert.ok(!E.isOk(ck.rollbackTo('ck_missing')), '未知检查点报错');
  k12.destroy();
  ok('检查点：恢复业务记录和模块');

  // ---- 13. 对话回撤：截断消息，回填原文，允许建立新分支 ----
  const adapter = new St.MemoryAdapter(), controlAdapter = new St.MemoryAdapter();
  const k13 = createKernel({ adapter, controlAdapter, seedSamples: false });
  const rpc = (method, data) => WBCore.RPC.handle(k13, method, data);
  const previewText = { ok: true, text: '', toolCalls: [
    { id: 'memo', name: 'propose_change', arguments: { module_id: 'memo', payload: { title: '待确认', content: 'x' } } },
  ] };
  const send = async (message) => {
    k13.agent.llm = new MockBrain([previewText]);
    const result = await rpc('agent.chat', { message });
    assert.ok(result.success && result.data.preview);
    return result.data;
  };
  const first = await send('先讨论一下');
  const earlierHistory = (await rpc('agent.history')).data.items;
  const addRecord = (title) => k13.registry.invoke('memo', 'mutate', { action: 'create', payload: { title, content: 'x' } }, { actor: 'user' });
  assert.ok(addRecord('选中的消息前').success);
  const selected = await send('动手吧\n保留这段换行');
  assert.ok(addRecord('选中的消息后').success);
  const later = await send('下一条消息');
  const rewind = { id: selected.ckptId };
  const fullHistory = adapter.get('data_agent');
  const fullMemo = adapter.get('data_memo');
  const beforeIndex = controlAdapter.get(WBCore.Checkpoint.INDEX);
  const set = controlAdapter.set.bind(controlAdapter);
  controlAdapter.set = (key, value) => {
    if (key === WBCore.Checkpoint.INDEX) throw new Error('模拟检查点写入失败');
    set(key, value);
  };
  assert.equal((await rpc('agent.rollbackTo', rewind)).error.code, 'ROLLBACK_FAILED');
  controlAdapter.set = set;
  assert.equal(adapter.get('data_agent'), fullHistory);
  assert.equal(adapter.get('data_memo'), fullMemo);
  assert.equal(controlAdapter.get(WBCore.Checkpoint.INDEX), beforeIndex);

  let finishChat, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  k13.agent.llm.chat = () => new Promise(resolve => { finishChat = resolve; markStarted(); });
  const inFlight = rpc('agent.chat', { message: '当前还在生成回复' });
  await Promise.race([started, inFlight.then(() => assert.fail('应进入等待中的模型请求'))]);
  assert.equal((await rpc('agent.rollbackTo', rewind)).error.code, 'CONFLICT');
  finishChat({ ok: true, text: '这条回复也应移除', toolCalls: [] });
  await inFlight;
  assert.equal((await rpc('agent.rollbackTo', { ...rewind, actor: 'agent' })).error.code, 'PERMISSION_DENIED');

  const rewound = await rpc('agent.rollbackTo', rewind);
  assert.ok(rewound.success, rewound.error?.message);
  assert.equal(rewound.data.draft, '动手吧\n保留这段换行');
  assert.equal(rewound.data.messageId, selected.userMsgId);
  assert.deepEqual((await rpc('agent.history')).data.items, earlierHistory);
  assert.deepEqual((await rpc('agent.checkpoints')).data.list.map(checkpoint => checkpoint.id), [first.ckptId]);
  assert.equal((await rpc('agent.rollbackTo', { id: later.ckptId })).error.code, 'CHANGE_NOT_FOUND');
  assert.ok(k13.agent.pending.has(first.preview.token));
  assert.ok(!k13.agent.pending.has(selected.preview.token) && !k13.agent.pending.has(later.preview.token));
  assert.deepEqual(JSON.parse(adapter.get('data_memo')).map(row => row.title), ['选中的消息前']);
  const resent = await send('编辑后重新发送');
  k13.destroy();
  const reopened = createKernel({ adapter, controlAdapter, seedSamples: false });
  assert.deepEqual(reopened.agent.history().slice(0, 2), earlierHistory);
  assert.deepEqual(reopened.agent.history().filter(row => row.role === 'user').map(row => row.content), ['先讨论一下', '编辑后重新发送']);
  assert.deepEqual(reopened.checkpoint.list().map(checkpoint => checkpoint.id), [first.ckptId, resent.ckptId]);
  reopened.destroy();
  ok('对话回撤：保留前文、清除后续消息和预览、回填原文、重发并持久化');

  console.log(`\n全部通过：${passed} 组断言（body-test）`);
}

run().catch((err) => { console.error(err); process.exit(1); });
