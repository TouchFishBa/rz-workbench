'use strict';
/**
 * P1 中枢控制器测试门（纯 Node，无需 Electron / 网络）
 * 覆盖：SettingsService 白名单/校验/桥接/快照掩码 · 记录 update/delete 预览确认与竞态中止 ·
 *       UiBridge 命令往返/超时/降级/重启存活 · SelfModel 五源感知与声明幂等 ·
 *       双加载列表与三处事件转发注册（防漂移）
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createKernel, WBCore } = require('../core/modules');

const E = WBCore.Errors, U = WBCore.Util, T = WBCore.Tools, St = WBCore.Storage;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-controller-'));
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
  agent: k.agent, settings: k.settings, uibridge: k.uibridge, selfmodel: k.selfmodel, actor: 'agent',
});

const UI_STATE = {
  views: ['agent', 'ledger', 'life', 'memo', 'navigation', 'projects', 'manager', 'universe', 'settings'],
  currentView: 'agent', sidebarOrder: [], sidebarCollapsed: false, theme: 'light',
};

async function run() {
  // ---- 1. SettingsService：白名单 / 校验 / 桥接 / 快照 ----
  const hostSettings = { theme: 'light', logBufferSize: 2000 };
  const backupDir = path.join(tmp, 'backups');
  const host = {
    getSettings: () => ({ ...hostSettings }),
    updateSettings: (patch) => { Object.assign(hostSettings, patch); },
    backupIO: {
      write(name, text) {
        if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error('非法备份文件名');
        fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(path.join(backupDir, name), text, 'utf8');
        return true;
      },
      read(name) { return fs.readFileSync(path.join(backupDir, name), 'utf8'); },
      list(prefix) { try { return fs.readdirSync(backupDir).filter((n) => n.startsWith(prefix)); } catch { return []; } },
    },
    runtimeInfo: () => ({ supported: true, platform: 'test', pendingProposals: 0 }),
  };
  const k1 = createKernel({ adapter: new St.MemoryAdapter(), host });
  const S = k1.settings;
  assert.equal(S.get('ui.theme').data.value, 'light', '默认值');
  assert.equal(S.get('logs.retentionDays').data.value, 30, '新键默认值');
  assert.equal(S.get('nope').error.code, 'INVALID_PARAMS', '白名单外读取拒绝');
  assert.equal(S.set('nope', 1).error.code, 'INVALID_PARAMS', '白名单外写入拒绝');
  assert.equal(S.set('ui.theme', 'blue').error.code, 'VALIDATION_ERROR', '枚举校验');
  assert.equal(S.set('logs.retentionDays', 0).error.code, 'VALIDATION_ERROR', '整数下界');
  assert.equal(S.set('logs.retentionDays', 366).error.code, 'VALIDATION_ERROR', '整数上界');
  assert.equal(S.set('ui.sidebarCollapsed', 'yes').error.code, 'VALIDATION_ERROR', '布尔校验');
  assert.equal(S.set('ui.sidebarOrder', 'ledger').error.code, 'VALIDATION_ERROR', 'idList 校验');
  assert.equal(S.set('agent.identity', { name: '' }).error.code, 'VALIDATION_ERROR', '身份名字非空');
  assert.equal(S.set('ui.sidebarCollapsed', 'true').data.value, true, '模型给的字符串宽容收敛');
  assert.equal(S.set('logs.retentionDays', '45').data.value, 45, '数字字符串宽容收敛');

  S.set('ui.theme', 'dark');
  assert.equal(hostSettings.theme, 'dark', 'host 归属方是真相源');
  assert.equal(S.get('ui.theme').data.value, 'dark');
  const again = S.set('ui.theme', 'dark');
  assert.ok(again.success && again.data.before === 'dark' && S.get('ui.theme').data.value === 'dark', '同值重设幂等');
  S.set('ui.theme', 'kawaii');
  assert.equal(hostSettings.theme, 'kawaii', '皮肤主题写入 host 真相源');
  assert.equal(S.get('ui.theme').data.value, 'kawaii');
  S.set('ui.theme', 'wild');
  assert.equal(S.get('ui.theme').data.value, 'wild', '第二套皮肤同样通过枚举校验');
  S.set('ui.theme', 'dark');
  S.set('data.seedSamples', true);
  assert.equal(k1.registry.manifest.settings.seedSamples, true, 'registry 桥接');
  S.set('agent.writeMode', 'auto');
  assert.equal(k1.agent.writeMode(), 'auto', 'agent 桥接');
  S.set('agent.writeMode', 'confirm');
  k1.agent.setIdentity({ avatarData: 'data:image/png;base64,AAAA' });
  S.set('agent.identity', { name: '测试秘书', avatar: '测', avatarColor: 'c2' });
  assert.equal(k1.agent.identity().name, '测试秘书');
  assert.equal(k1.agent.identity().avatarData, 'data:image/png;base64,AAAA', '头像图片不走配置服务，原样保留');
  const idn = S.get('agent.identity').data.value;
  assert.deepEqual(Object.keys(idn).sort(), ['avatar', 'avatarColor', 'name'], '配置里的身份不含头像 base64');

  let fired = null;
  const off = S.onChange((e) => { fired = e; });
  S.set('logs.maxFileBytes', 2000000, { actor: 'agent' });
  assert.equal(fired.key, 'logs.maxFileBytes', 'onChange 通知');
  assert.equal(fired.actor, 'agent');
  off();
  const seed1 = S.seed('ui.sidebarCollapsed', false);
  assert.equal(seed1.data.seeded, false, '已设置过的键不播种');
  assert.equal(seed1.data.value, true, '播种不覆盖现有值');
  assert.equal(S.seed('ui.theme', 'dark').error.code, 'INVALID_PARAMS', '非 workbench 键不能播种');

  k1.agent.saveProfile('测试模型', { provider: 'openai', baseUrl: 'https://api.test.com', model: 'gpt-test', apiKey: 'sk-secret-1234567890abcdef' });
  const snapText = JSON.stringify(S.snapshot());
  assert.ok(!snapText.includes('sk-secret'), '快照掩码： apiKey 明文不进快照');
  assert.ok(!snapText.includes('avatarData'), '快照不含头像 base64');
  const saved = S.saveSnapshot('测试快照');
  assert.ok(saved.success && saved.data.storage === 'file', '宿主在线时快照落盘');
  const snapFile = path.join(backupDir, `${saved.data.id}.json`);
  assert.ok(fs.existsSync(snapFile), '快照文件真实存在');
  const snapDoc = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  assert.equal(snapDoc.label, '测试快照');
  assert.equal(snapDoc.data.settings['ui.theme'], 'dark');
  const listed = S.listSnapshots();
  assert.ok(listed.success && listed.data.items.some((x) => x.id === saved.data.id), '快照列表');

  const rpcGet = await WBCore.RPC.handle(k1, 'settings.get', { key: 'ui.theme' });
  assert.ok(rpcGet.success && rpcGet.data.value === 'dark', 'RPC settings.get');
  const rpcSet = await WBCore.RPC.handle(k1, 'settings.set', { key: 'logs.retentionDays', value: 60 });
  assert.ok(rpcSet.success && S.get('logs.retentionDays').data.value === 60, 'RPC settings.set');
  const rpcSchema = await WBCore.RPC.handle(k1, 'settings.schema', {});
  assert.ok(rpcSchema.success && rpcSchema.data.keys.length === 13, 'RPC settings.schema');
  const rpcSnap = await WBCore.RPC.handle(k1, 'settings.snapshot.save', { label: 'RPC 快照' });
  assert.ok(rpcSnap.success && rpcSnap.data.storage === 'file', 'RPC settings.snapshot.save');
  k1.agent.setWriteMode('auto');   // 工具 set 立即生效路径（confirm 门控由 gating-test 覆盖）
  const toolSet = T.execute('settings', { action: 'set', key: 'logs.maxFileBytes', value: 3000000 }, ctxOf(k1));
  assert.ok(toolSet.success && S.get('logs.maxFileBytes').data.value === 3000000, 'settings 工具 set');
  const toolSnapList = T.execute('settings', { action: 'snapshot_list' }, ctxOf(k1));
  assert.ok(toolSnapList.success && toolSnapList.data.items.length >= 2, 'settings 工具 snapshot_list');
  k1.destroy();
  ok('SettingsService：白名单 / 校验 / 三方桥接幂等 / onChange / 播种 / 快照掩码与落盘 / RPC+工具');

  // ---- 2. Demo 降级：无宿主时快照落适配器，且只保留最近 20 份 ----
  const k2 = createKernel({ adapter: new St.MemoryAdapter() });
  for (let i = 0; i < 25; i++) St.writeJson(k2.adapter, `settings_snap_settings-${1000 + i}`, { id: `settings-${1000 + i}`, at: 1000 + i, label: '', data: {} });
  const demoSnap = k2.settings.saveSnapshot('Demo 快照');
  assert.ok(demoSnap.success && demoSnap.data.storage === 'adapter', 'Demo 快照落适配器');
  const snapKeys = k2.adapter.keys().filter((k) => k.startsWith('settings_snap_'));
  assert.ok(snapKeys.length <= 20, '适配器快照只留最近 20 份');
  assert.ok(k2.settings.listSnapshots().data.items.some((x) => x.label === 'Demo 快照'), 'Demo 快照可列出');
  k2.destroy();
  ok('SettingsService Demo 降级：适配器快照 + 数量裁剪');

  // ---- 3. 记录 update/delete：提案 → before→after 预览 → 确认落库 ----
  const k3 = createKernel({ adapter: new St.MemoryAdapter() });
  const created = k3.registry.invoke('ledger', 'mutate', {
    action: 'create', payload: { amount: 50, type: 'expense', category: '餐饮', note: '午饭' },
  }, { actor: 'user' });
  assert.ok(created.success);
  const recId = created.data.id;
  const ctx3 = ctxOf(k3);

  const up = T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: recId, patch: { amount: 88.5 }, reason: '改金额' }, ctx3);
  assert.ok(up.success && up.data.__proposal === 'write' && up.data.action === 'update', 'update 提案');
  assert.equal(up.data.current.amount, 50, '提案携带当前记录');
  const pv = k3.agent._previewFromProposal({ kind: 'write', data: up.data }, '把金额改成 88.5');
  assert.equal(pv.kind, 'mutate');
  assert.equal(pv.action, 'update');
  const amountChange = pv.changes.find((c) => c.key === 'amount');
  assert.equal(amountChange.before, 50, '预览展示修改前');
  assert.equal(amountChange.value, 88.5, '预览展示修改后');
  assert.ok(pv.changes[0].readonly && pv.changes[0].key === '__record', '目标记录只读展示');
  const beforeConfirm = k3.registry.invoke('ledger', 'query', { id: recId }, { actor: 'user' }).data.items[0];
  assert.equal(beforeConfirm.amount, 50, '预览阶段不动数据');
  const done = await k3.agent.confirm({ token: pv.token });
  assert.ok(done.ok, '确认后落库');
  assert.equal(k3.registry.invoke('ledger', 'query', { id: recId }, { actor: 'user' }).data.items[0].amount, 88.5);

  // 用户在预览卡上改过的值优先；系统字段不能夹带
  const up2 = T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: recId, patch: { note: '模型提案' } }, ctx3);
  const pv2 = k3.agent._previewFromProposal({ kind: 'write', data: up2.data }, '改备注');
  const done2 = await k3.agent.confirm({ token: pv2.token, payload: { note: '用户改的', id: 'hack-id', createdAt: 1 } });
  assert.ok(done2.ok);
  const after2 = k3.registry.invoke('ledger', 'query', { id: recId }, { actor: 'user' }).data.items[0];
  assert.equal(after2.note, '用户改的', '预览卡用户编辑优先');
  assert.equal(after2.id, recId, '系统字段 id 不可夹带');
  assert.notEqual(after2.createdAt, 1, '系统字段 createdAt 不可夹带');

  // 竞态：预览之后记录被改过 → 中止
  const up3 = T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: recId, patch: { amount: 1 } }, ctx3);
  const pv3 = k3.agent._previewFromProposal({ kind: 'write', data: up3.data }, '改金额');
  k3.registry.invoke('ledger', 'mutate', { action: 'update', payload: { id: recId, patch: { amount: 2 } } }, { actor: 'user' });
  const done3 = await k3.agent.confirm({ token: pv3.token });
  assert.ok(!done3.ok && done3.reply.includes('中止'), '预览后数据被改 → 中止');
  assert.equal(k3.registry.invoke('ledger', 'query', { id: recId }, { actor: 'user' }).data.items[0].amount, 2, '中止后保留较新值');

  // 同一毫秒竞态：updatedAt 相同也要靠整行快照兜底
  const up4 = T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: recId, patch: { amount: 3 } }, ctx3);
  const pv4 = k3.agent._previewFromProposal({ kind: 'write', data: up4.data }, '改金额');
  k3.registry.invoke('ledger', 'mutate', { action: 'update', payload: { id: recId, patch: { amount: 4 } } }, { actor: 'user' });
  const fresh4 = k3.registry.invoke('ledger', 'query', { id: recId }, { actor: 'user' }).data.items[0];
  k3.agent.pending.get(pv4.token).expectedUpdatedAt = fresh4.updatedAt;   // 模拟同一毫秒：时间戳撞了
  const done4 = await k3.agent.confirm({ token: pv4.token });
  assert.ok(!done4.ok && done4.reply.includes('中止'), 'updatedAt 相同仍被整行快照拦下');

  // 删除：整行只读预览 + 危险标记 → 确认落库
  const del = T.execute('propose_write', { module_id: 'ledger', action: 'delete', record_id: recId, reason: '删掉' }, ctx3);
  assert.ok(del.success && del.data.action === 'delete' && del.data.warnings.length > 0, 'delete 提案带警告');
  const pvDel = k3.agent._previewFromProposal({ kind: 'write', data: del.data }, '删掉这条');
  assert.equal(pvDel.danger, true, '删除预览标记危险');
  assert.ok(pvDel.changes.every((c) => c.readonly), '删除预览整行只读');
  const doneDel = await k3.agent.confirm({ token: pvDel.token });
  assert.ok(doneDel.ok);
  assert.equal(k3.registry.invoke('ledger', 'query', { id: recId }, { actor: 'user' }).data.total, 0, '确认后记录删除');
  const doneDel2 = await k3.agent.confirm({ token: pvDel.token });
  assert.ok(!doneDel2.ok, '同一 token 不能重复确认');

  // 预览后记录已被别人删除 → 诚实失败
  const c2 = k3.registry.invoke('ledger', 'mutate', { action: 'create', payload: { amount: 9, type: 'expense', category: '交通' } }, { actor: 'user' });
  const del2 = T.execute('propose_write', { module_id: 'ledger', action: 'delete', record_id: c2.data.id }, ctx3);
  const pvDel2 = k3.agent._previewFromProposal({ kind: 'write', data: del2.data }, '删');
  k3.registry.invoke('ledger', 'mutate', { action: 'delete', payload: { id: c2.data.id } }, { actor: 'user' });
  const doneDel3 = await k3.agent.confirm({ token: pvDel2.token });
  assert.ok(!doneDel3.ok && doneDel3.reply.includes('不存在'), '目标已删除 → 不假装成功');

  // 参数与权限边界
  const cTmp = k3.registry.invoke('ledger', 'mutate', { action: 'create', payload: { amount: 1, type: 'expense', category: '其他' } }, { actor: 'user' });
  assert.equal(T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: 'nope', patch: { amount: 1 } }, ctx3).error.code, 'NOT_FOUND');
  assert.equal(T.execute('propose_write', { module_id: 'ledger', action: 'update', patch: { amount: 1 } }, ctx3).error.code, 'INVALID_PARAMS', '缺 record_id');
  assert.equal(T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: cTmp.data.id, patch: {} }, ctx3).error.code, 'INVALID_PARAMS', '空 patch');
  assert.equal(T.execute('propose_write', { module_id: 'ledger', action: 'update', record_id: cTmp.data.id, patch: { id: 'x', updatedAt: 1 } }, ctx3).error.code, 'INVALID_PARAMS', '纯系统字段 patch');
  k3.registry.setPermissions('ledger', { agentWrite: false });
  assert.equal(T.execute('propose_write', { module_id: 'ledger', action: 'delete', record_id: cTmp.data.id }, ctx3).error.code, 'AGENT_WRITE_RESTRICTED', '用户关闭的写权限不可绕过');
  k3.registry.setPermissions('ledger', { agentWrite: true });

  // 模型驱动全链路：query → propose update → 预览中断 → 确认落库
  const c3 = k3.registry.invoke('ledger', 'mutate', { action: 'create', payload: { amount: 20, type: 'expense', category: '餐饮' } }, { actor: 'user' });
  k3.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'q1', name: 'query_module', arguments: { module_id: 'ledger', params: { search: '餐饮' } } }] },
    { ok: true, text: '', toolCalls: [{ id: 'w1', name: 'propose_write', arguments: { module_id: 'ledger', action: 'update', record_id: c3.data.id, patch: { amount: 25 }, reason: '用户要改金额' } }] },
  ]);
  const chatUp = await k3.agent.chat({ message: '把那条餐饮的金额改成 25' });
  assert.ok(chatUp.needsConfirm && chatUp.preview.action === 'update', '模型提案 update 中断循环等待确认');
  const chatDone = await k3.agent.confirm({ token: chatUp.preview.token });
  assert.ok(chatDone.ok);
  assert.equal(k3.registry.invoke('ledger', 'query', { id: c3.data.id }, { actor: 'user' }).data.items[0].amount, 25, '模型链路确认落库');
  k3.destroy();
  ok('记录 update/delete：before→after 预览 / 确认落库 / 用户编辑优先 / 竞态与快照中止 / 权限边界 / 模型全链路');

  // ---- 4. UiBridge：命令 → ack 往返 / 超时 / 降级 ----
  const events = [];
  const k4 = createKernel({ adapter: new St.MemoryAdapter(), onEvent: (type, payload) => events.push({ type, payload }) });
  const ctx4 = ctxOf(k4);
  const noUi = await T.execute('ui_command', { action: 'toast', args: { message: 'hi' } }, ctx4);
  assert.equal(noUi.error.code, 'UI_UNAVAILABLE', '无心跳时诚实拒绝');
  const report = await WBCore.RPC.handle(k4, 'ui.report', UI_STATE);
  assert.ok(report.success && k4.uibridge.available(), 'ui.report 后界面在线');
  assert.equal(k4.settings.get('ui.sidebarCollapsed').data.value, false, '折叠态首次上报播种');

  const navP = k4.uibridge.command('navigate', { view: 'ledger' });
  const navEvt = events.find((e) => e.type === 'ui-command' && e.payload.action === 'navigate');
  assert.ok(navEvt && navEvt.payload.id, '下行走事件总线');
  assert.deepEqual(navEvt.payload.args, { view: 'ledger' }, '参数经白名单收敛');
  await WBCore.RPC.handle(k4, 'ui.ack', { id: navEvt.payload.id, ok: true, state: { ...UI_STATE, currentView: 'ledger' } });
  const navR = await navP;
  assert.ok(navR.success && navR.data.executed, 'ack 解 Promise');
  assert.equal(k4.uibridge.state().report.currentView, 'ledger', 'ack 顺带刷新心跳');

  const failP = k4.uibridge.command('toast', { message: '试试' });
  const failEvt = events.filter((e) => e.type === 'ui-command').pop();
  await WBCore.RPC.handle(k4, 'ui.ack', { id: failEvt.payload.id, ok: false, error: '渲染层执行失败' });
  assert.equal((await failP).error.code, 'UI_EXEC_FAILED', 'ack ok=false 如实报错');

  assert.equal((await k4.uibridge.command('evalJS', { code: 'alert(1)' })).error.code, 'INVALID_PARAMS', '动作白名单');
  assert.equal((await k4.uibridge.command('navigate', { view: 'not-exist' })).error.code, 'INVALID_PARAMS', '视图校验');
  assert.equal((await k4.uibridge.command('setTheme', { theme: 'blue' })).error.code, 'INVALID_PARAMS', '主题白名单');
  const skinP = k4.uibridge.command('setTheme', { theme: 'wild' });
  const skinEvt = events.filter((e) => e.type === 'ui-command' && e.payload.action === 'setTheme').pop();
  assert.ok(skinEvt && skinEvt.payload.args.theme === 'wild', '皮肤主题可经命令通道下发');
  await WBCore.RPC.handle(k4, 'ui.ack', { id: skinEvt.payload.id, ok: true, state: { ...UI_STATE, theme: 'wild' } });
  assert.ok((await skinP).success, '皮肤主题命令 ack 往返');
  await WBCore.RPC.handle(k4, 'ui.report', { ...UI_STATE, theme: 'kawaii' });
  assert.equal(k4.uibridge.lastReport.theme, 'kawaii', '状态上报保留皮肤主题名，不归一成 light');
  assert.equal((await k4.uibridge.command('setSidebarOrder', { order: ['ghost'] })).error.code, 'INVALID_PARAMS', '排序 id 校验');

  const orderP = k4.uibridge.command('setSidebarOrder', { order: ['life', 'ledger', 'navigation'] });
  const orderEvt = events.filter((e) => e.type === 'ui-command').pop();
  await WBCore.RPC.handle(k4, 'ui.ack', { id: orderEvt.payload.id, ok: true, state: { ...UI_STATE, sidebarOrder: ['life', 'ledger', 'navigation'] } });
  assert.ok((await orderP).success, '侧边栏排序命令往返');

  // settings 工具改 ui.* 键顺手同步界面（best-effort）
  k4.agent.setWriteMode('auto');
  const themeSet = T.execute('settings', { action: 'set', key: 'ui.theme', value: 'dark' }, ctx4);
  assert.ok(themeSet.success);
  const themeEvt = events.filter((e) => e.type === 'ui-command' && e.payload.action === 'setTheme').pop();
  assert.ok(themeEvt && themeEvt.payload.args.theme === 'dark', 'settings set 同步界面主题');
  await WBCore.RPC.handle(k4, 'ui.ack', { id: themeEvt.payload.id, ok: true, state: { ...UI_STATE, theme: 'dark' } });

  // 心跳过期 → UI_UNAVAILABLE
  k4.uibridge.lastReport.at = Date.now() - 61 * 1000;
  assert.equal((await k4.uibridge.command('toast', { message: 'x' })).error.code, 'UI_UNAVAILABLE', '心跳过期诚实降级');
  await WBCore.RPC.handle(k4, 'ui.report', UI_STATE);

  // 5s 无 ack → UI_TIMEOUT（真实等待一次，验证计时器路径）
  const t0 = Date.now();
  const timeoutR = await k4.uibridge.command('toast', { message: '等不到回执' });
  assert.equal(timeoutR.error.code, 'UI_TIMEOUT', '超时如实报错');
  assert.ok(Date.now() - t0 >= 4500, '超时走完整 5s 计时');

  // 内核关闭时 pending 命令立即降级，不挂死
  const destroyP = k4.uibridge.command('toast', { message: '关闭中' });
  k4.destroy();
  assert.equal((await destroyP).error.code, 'UI_UNAVAILABLE', 'destroy 释放 pending');
  ok('UiBridge：事件下行 / ack 往返 / 白名单 / 心跳过期 / 5s 超时 / destroy 降级');

  // ---- 5. sidebarOrder 重启存活（FsAdapter 落盘） ----
  const fsDir = path.join(tmp, 'fs-modules');
  const kA = createKernel({ dataDir: fsDir });
  kA.settings.set('ui.sidebarOrder', ['ledger', 'life', 'navigation']);
  kA.destroy();
  const kB = createKernel({ dataDir: fsDir });
  assert.deepEqual(kB.settings.get('ui.sidebarOrder').data.value, ['ledger', 'life', 'navigation'], '排序配置重启后仍在');
  kB.destroy();
  ok('侧边栏排序落盘，重启存活');

  // ---- 6. SelfModel：五源动态聚合 / inspect_self / 声明幂等 ----
  const k6 = createKernel({ adapter: new St.MemoryAdapter(), host: { runtimeInfo: () => ({ supported: true, platform: 'test', pendingProposals: 2 }) } });
  const self = k6.selfmodel.build('all');
  assert.equal(self.modules.length, 6, '源1：注册中心模块');
  assert.equal(self.settings.keys.length, 13, '源2：配置键');
  assert.ok(self.ui && Array.isArray(self.ui.actions), '源3：UI 通道');
  assert.ok(self.rpc.methods.includes('settings.set') && self.rpc.methods.includes('ui.ack'), '源4：RPC 方法表');
  assert.equal(self.runtime.supported, true, '源5：宿主运行时');
  assert.equal(self.runtime.pendingProposals, 2);
  assert.equal(self.brain.toolCount, 15, '大脑状态：工具数');
  assert.ok(self.universe && self.universe.total >= 10, '宇宙统计');
  const focusUi = k6.selfmodel.build('ui');
  assert.ok(focusUi.ui && !focusUi.modules, 'focus 收窄');
  const summary = k6.selfmodel.promptSummary();
  assert.ok(summary.includes('软件即身体') && summary.includes('ledger'), 'prompt 注入身体地图');
  const inspectTool = T.execute('inspect_self', { focus: 'settings' }, ctxOf(k6));
  assert.ok(inspectTool.success && inspectTool.data.settings.keys.length === 13, 'inspect_self 工具');

  const decls = k6.selfmodel.declarations();
  assert.equal(decls.length, 9 + k6.registry.modules.size, '系统声明 9 行 + 每个业务模块一行');
  assert.ok(decls.some((d) => d.refId === 'memo' && d.id === 'um_sys_memo'), '业务模块进声明（后安装模块可补建宇宙节点）');
  const auditBefore = k6.audit.log({ limit: 500 }).length;
  assert.equal(k6.universe.syncSystemDeclarations(decls), 0, '内容不变的同步零改动');
  assert.equal(k6.audit.log({ limit: 500 }).length, auditBefore, '幂等同步不落审计');
  const k6b = createKernel({ adapter: new St.MemoryAdapter() });
  assert.equal(k6b.selfmodel.build('runtime').runtime.supported, false, '无宿主时运行时诚实降级');
  k6b.destroy();
  k6.destroy();
  ok('SelfModel：五源聚合 / focus / prompt 注入 / inspect_self / 声明幂等零审计');

  // ---- 7. 注册防漂移：双加载列表 + 三处事件转发 ----
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  for (const f of ['settings', 'uibridge', 'selfmodel']) {
    assert.ok(html.includes(`../core/modules/${f}.js`), `index.html 加载 ${f}.js`);
  }
  const kernelIndex = fs.readFileSync(path.join(root, 'core', 'modules', 'index.js'), 'utf8');
  for (const f of ['settings', 'uibridge', 'selfmodel']) {
    assert.ok(kernelIndex.includes(`'${f}'`), `core/modules/index.js 加载 ${f}`);
  }
  for (const f of ['electron/main.js', 'server.js', 'renderer/api.js']) {
    assert.ok(fs.readFileSync(path.join(root, f), 'utf8').includes('ui-command'), `${f} 转发 ui-command 事件`);
  }
  ok('注册防漂移：双加载列表 / 三处事件转发齐全');

  // ---- 8. 冒烟回归：业务时间不提醒 / 记录内容不改助理名 ----
  const k8 = createKernel({ adapter: new St.MemoryAdapter() });
  const now8 = Date.now();
  k8.registry.invoke('ledger', 'mutate', { action: 'create', payload: { amount: 30, type: 'expense', category: '餐饮', note: '巴适快餐', occurredAt: now8 - 60000 } }, { actor: 'user' });
  k8.registry.invoke('navigation', 'mutate', { action: 'create', payload: { name: '百度', url: 'https://baidu.com', description: '搜索', tags: [] } }, { actor: 'user' });
  k8.registry.invoke('life', 'mutate', { action: 'create', payload: { title: '午饭', occurredAt: now8 - 60000 } }, { actor: 'user' });
  assert.equal(k8.reminders.scan(now8).length, 0, '记账/导航/琐事的发生时间不是提醒时间');
  assert.equal(k8.reminders.upcoming(24, now8).length, 0, '业务记录也不进即将到点列表');
  const todo8 = k8.generator.generate('帮我加一个待办模块，有时间能提醒我');
  assert.ok(todo8.success);
  const todoId = todo8.data.definition.metadata.id;
  k8.registry.invoke(todoId, 'mutate', { action: 'create', payload: { title: '测试提醒', status: '待确认', priority: '高', dueAt: now8 - 60000, remindAt: now8 - 60000 } }, { actor: 'user' });
  const hits8 = k8.reminders.scan(now8);
  assert.ok(hits8.length >= 1 && hits8.every((h) => h.moduleId === todoId), '显式 remindAt 的待办仍然到点提醒');
  assert.equal(k8.reminders.scan(now8).length, 0, '同一事项只提醒一次');

  const ctx8 = ctxOf(k8);
  const badRename = T.execute('set_agent_identity', { name: '巴适快餐' }, { ...ctx8, userMessage: '记一笔，巴适快餐吃自助花了30' });
  assert.equal(badRename.error.code, 'INVALID_PARAMS', '用户没要求改名时工具硬性拒绝');
  assert.equal(k8.agent.identity().name, '小秘', '助理名字不被记录内容污染');
  const okRename = T.execute('set_agent_identity', { name: '小台' }, { ...ctx8, userMessage: '你名字改成小台' });
  assert.equal(okRename.data.__proposal, 'ops', '明确改名意图可以生成变更预览');
  assert.equal(k8.agent.identity().name, '小秘', '未确认时名字不变');
  const renamePreview = k8.agent._previewFromProposal({ kind: 'ops', data: okRename.data }, '你名字改成小台');
  assert.equal((await k8.agent.confirm({ token: renamePreview.token })).ok, true);
  assert.equal(k8.agent.identity().name, '小台', '确认后改名');
  k8.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'r1', name: 'set_agent_identity', arguments: { name: '巴适快餐', reason: '幻觉' } }] },
    { ok: true, text: '好的，已记下。', toolCalls: [] },
  ]);
  const chat8 = await k8.agent.chat({ message: '再记一笔，巴适快餐外卖25元' });
  assert.equal(k8.agent.identity().name, '小台', '模型链路里幻觉改名也被拦下');
  assert.ok(chat8.toolTrace.some((t) => t.name === 'set_agent_identity' && !t.ok), '拦截如实反映在工具轨迹');
  k8.destroy();
  ok('冒烟回归：业务时间不弹窗 / 待办显式提醒保留 / 改名意图守卫（工具+模型链路）');

  // ---- 9. 冒烟回归2：元问题不误报工具警告 / memo 可卸载不复活 ----
  const k9 = createKernel({ adapter: new St.MemoryAdapter() });
  k9.agent.llm = new MockBrain([{ ok: true, text: '今天记了 three 件事（模型空口回答）', toolCalls: [], toolsIgnored: true }]);
  const warnData = await k9.agent.chat({ message: '今天做了什么' });
  assert.ok(warnData.toolWarning, '数据问题空口回答仍要警告');
  k9.agent.llm = new MockBrain([{ ok: true, text: '我刚才做了三件事：存网址、删网址、查日志。', toolCalls: [], toolsIgnored: true }]);
  const warnMeta = await k9.agent.chat({
    message: '你刚才做了什么',
    history: [{ role: 'assistant', content: '已经记好了：爱分享里新增了「百度」。' }],
  });
  assert.ok(!warnMeta.toolWarning, '基于对话历史的元问题总结不误报');
  k9.destroy();

  const shared9 = new St.MemoryAdapter();
  const k9a = createKernel({ adapter: shared9 });
  const rec9 = k9a.registry.manifest.modules.memo;
  assert.ok(rec9 && rec9.custom && !rec9.builtin, 'memo 播种为普通模块而非内置');
  // 模拟旧版内置 memo：迁移为普通模块，数据不动
  k9a.registry.invoke('memo', 'mutate', { action: 'create', payload: { title: '旧数据', content: '保留我' } }, { actor: 'user' });
  rec9.builtin = true; rec9.custom = false; rec9.customDef = null;
  k9a.registry._save();
  const k9b = createKernel({ adapter: shared9 });
  const rec9b = k9b.registry.manifest.modules.memo;
  assert.ok(rec9b.custom && !rec9b.builtin && rec9b.customDef, '旧内置 memo 自动迁移为普通模块');
  assert.equal(k9b.registry.invoke('memo', 'query', { search: '旧数据' }, { actor: 'user' }).data.total, 1, '迁移不动数据');
  assert.ok(k9b.registry.uninstall('memo', { purge: true }).success, 'memo 可卸载');
  const k9c = createKernel({ adapter: shared9 });
  assert.ok(!k9c.registry.get('memo'), '卸载后重启不复活');
  assert.equal(T.execute('propose_write', { module_id: 'memo', payload: { title: 'x', content: 'y' } }, ctxOf(k9c)).error.code, 'MODULE_NOT_FOUND', '缺席后写入如实报错');
  k9a.destroy(); k9b.destroy(); k9c.destroy();
  ok('冒烟回归2：元问题不误报 / memo 普通模块化 / 旧内置迁移 / 卸载不复活');

  console.log(`\n全部通过：${passed} 组断言（controller-test）`);
}

run().catch((err) => { console.error(err); process.exit(1); });
