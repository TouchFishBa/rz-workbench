'use strict';
/**
 * P3 缓存与收敛测试门（纯 Node）
 * 覆盖：默认工具与 devMode 工具 · 旧名 alias · 统一写门控（confirm 提案不落盘 / auto 执行+journal）·
 *       agentWrite=false 优先 · devMode 隐藏与硬拦截 · 破坏性预览 · 缓存清单与清理
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

async function run() {
  // ---- 1. 工具收敛与 devMode 广播 ----
  const k1 = createKernel({ adapter: new St.MemoryAdapter() });
  const names1 = k1.agent.tools().map((t) => t.name);
  assert.equal(names1.length, 15, '默认广播 15 个工具');
  for (const hidden of ['read_file', 'write_file', 'edit_file', 'delete_file']) assert.ok(!names1.includes(hidden), `${hidden} 默认隐藏`);
  for (const old of ['propose_write', 'propose_module_schema', 'create_module', 'audit_log', 'inspect_workspace']) {
    assert.ok(!names1.includes(old), `旧名 ${old} 不再广播`);
  }
  for (const need of ['propose_change', 'propose_module', 'module_admin', 'audit', 'cache', 'inspect_self', 'settings', 'query_logs']) {
    assert.ok(names1.includes(need), `新名 ${need} 在广播里`);
  }
  k1.settings.set('agent.devMode', true);
  const namesDev = k1.agent.tools().map((t) => t.name);
  assert.equal(namesDev.length, 19, 'devMode 打开广播 19 个');
  for (const f of ['read_file', 'write_file', 'edit_file', 'delete_file']) assert.ok(namesDev.includes(f), `devMode 下 ${f} 可见`);
  k1.destroy();
  ok('工具收敛：默认 15 / devMode 19 / 旧名不广播');

  // ---- 2. 旧名 alias 仍可执行 ----
  const k2 = createKernel({ adapter: new St.MemoryAdapter() });
  k2.agent.setWriteMode('auto');
  const ctx2 = ctxOf(k2);
  const pw = T.execute('propose_write', { module_id: 'memo', payload: { title: '别名', content: '旧名可用' } }, ctx2);
  assert.ok(pw.success && pw.data.__proposal === 'write', 'propose_write alias → propose_change');
  const cm = T.execute('create_module', { kind: 'data', name: '别名模块' }, ctx2);
  assert.ok(cm.success && !cm.data.__proposal, 'create_module alias → module_admin（auto 直接执行）');
  const al = T.execute('audit_log', { limit: 5 }, ctx2);
  assert.ok(al.success && Array.isArray(al.data.items), 'audit_log alias → audit(log)');
  const iw = T.execute('inspect_self', { focus: 'workspace' }, ctx2);
  assert.ok(iw.success && iw.data.scope && iw.data.stats, 'inspect_self focus=workspace 吸收 inspect_workspace');
  const iu = T.execute('inspect_self', { focus: 'universe' }, ctx2);
  assert.ok(iu.success && Array.isArray(iu.data.items), 'inspect_self focus=universe 吸收 list_universe');
  k2.destroy();
  ok('旧名 alias：propose_write / create_module / audit_log / inspect_self 吸收');

  // ---- 3. confirm 门控：宇宙写 / 配置 / 缓存只出提案不落盘 ----
  const k3 = createKernel({ adapter: new St.MemoryAdapter() });   // 默认 confirm
  const ctx3 = ctxOf(k3);
  const uniBefore = k3.universe.list().length;
  const stablesBefore = k3.audit.stables().length;
  for (const execute of [T.execute, WBCore.AgentOps.execute]) {
    const alias = execute('create_module', { action: 'delete', kind: 'data', name: '别名门控测试' }, ctx3);
    assert.equal(alias.data.__proposal, 'ops', '新旧模块工具走同一确认门控');
    assert.equal(alias.data.tool, 'module_admin');
    assert.equal(alias.data.args.action, 'create', '别名的动作以工具名为准');
    assert.equal(k3.universe.list().length, uniBefore, '直接调用也不会绕过确认');
    const auditAlias = execute('mark_stable', { action: 'log' }, ctx3);
    assert.equal(auditAlias.data.__proposal, 'ops', '旧审计写工具也需要确认');
    assert.equal(auditAlias.data.args.action, 'stable');
    assert.equal(k3.audit.stables().length, stablesBefore);
  }
  const opsP = T.execute('module_admin', { action: 'create', kind: 'data', name: '门控测试' }, ctx3);
  assert.ok(opsP.success && opsP.data.__proposal === 'ops', 'confirm 模式宇宙写返回 ops 提案');
  assert.equal(k3.universe.list().length, uniBefore, '提案阶段不落盘');
  const opsPv = k3.agent._previewFromProposal({ kind: 'ops', data: opsP.data }, '建模块');
  assert.ok(opsPv.changes.length > 0 && opsPv.token, 'ops 预览有内容');
  const opsDone = await k3.agent.confirm({ token: opsPv.token });
  assert.ok(opsDone.ok && k3.universe.list().length === uniBefore + 1, '确认后才落盘');

  const setP = T.execute('settings', { action: 'set', key: 'logs.retentionDays', value: 99 }, ctx3);
  assert.ok(setP.success && setP.data.__proposal === 'settings', 'confirm 模式配置 set 返回 settings 提案');
  assert.equal(k3.settings.get('logs.retentionDays').data.value, 30, '提案阶段配置不变');
  const setPv = k3.agent._previewFromProposal({ kind: 'settings', data: setP.data }, '改配置');
  await k3.agent.confirm({ token: setPv.token });
  assert.equal(k3.settings.get('logs.retentionDays').data.value, 99, '确认后配置生效');

  for (const mode of ['confirm', 'auto']) {
    k3.agent.setWriteMode(mode);
    for (const [key, value] of [['agent.devMode', true], ['agent.writeMode', mode === 'confirm' ? 'auto' : 'confirm']]) {
      assert.ok(T.execute('settings', { action: 'get', key }, ctx3).success, '权限设置仍可读取');
      const args = { action: 'set', key: ` ${key} `, value };
      for (const confirmed of [false, true]) {
        assert.equal(T.execute('settings', args, { ...ctx3, confirmed }).error?.code, 'PERMISSION_DENIED', '模型不可修改权限设置，包括确认重放');
      }
      assert.equal(k3.settings.set(key, value, { actor: 'agent' }).error?.code, 'PERMISSION_DENIED', '设置服务阻止 Agent 修改权限');
      assert.equal(k3.settings.get('agent.devMode').data.value, false);
      assert.equal(k3.agent.writeMode(), mode);
    }
  }
  k3.agent.setWriteMode('confirm');
  const snapshotP = T.execute('settings', { action: 'snapshot_save', label: '确认后保存' }, ctx3);
  assert.equal(snapshotP.data.__proposal, 'settings');
  assert.equal(k3.settings.listSnapshots().data.items.length, 0, '快照预览不写入');
  const snapshotPv = k3.agent._previewFromProposal({ kind: 'settings', data: snapshotP.data }, '保存设置');
  assert.equal((await k3.agent.confirm({ token: snapshotPv.token })).ok, true);
  assert.equal(k3.settings.listSnapshots().data.items.length, 1);

  k3.agent._lastBrainTest = { key: 'x', at: Date.now(), result: {} };
  const cacheP = T.execute('cache', { action: 'clear' }, ctx3);
  assert.ok(cacheP.success && cacheP.data.__proposal === 'cache', 'confirm 模式缓存清理返回 cache 提案');
  assert.ok(k3.agent._lastBrainTest, '提案阶段缓存未清');
  const cachePv = k3.agent._previewFromProposal({ kind: 'cache', data: cacheP.data }, '清缓存');
  assert.equal(cachePv.danger, true, '清缓存预览标记危险');
  await k3.agent.confirm({ token: cachePv.token });
  assert.equal(k3.agent._lastBrainTest, null, '确认后缓存清理');
  // 读操作不受门控
  assert.ok(T.execute('cache', { action: 'inventory' }, ctx3).success, 'cache inventory 读不受门控');
  assert.ok(T.execute('audit', { action: 'log' }, ctx3).success, 'audit log 读不受门控');
  k3.destroy();
  ok('confirm 门控：ops/settings/cache 提案不落盘，确认后执行，读操作放行');

  // 渲染层会持久化这些界面命令；下发前也需要确认。
  const uiEvents = [];
  const uiKernel = createKernel({ adapter: new St.MemoryAdapter(), onEvent: (type, payload) => {
    if (type === 'ui-command') uiEvents.push(payload);
  } });
  const uiCtx = ctxOf(uiKernel);
  const uiState = { views: ['ledger', 'settings'], currentView: 'settings', theme: 'light' };
  uiKernel.uibridge.report(uiState);
  const appearanceCommands = [
    ['setTheme', { theme: 'dark' }], ['setSidebarOrder', { order: ['ledger'] }],
    ['toggleSidebar', { collapsed: true }], ['setAppearance', { density: 'compact' }],
  ];
  let themeProposal;
  for (const [action, args] of appearanceCommands) {
    const proposal = await T.execute('ui_command', { action, args }, uiCtx);
    assert.equal(proposal.data.__proposal, 'ops', `${action} 需要确认`);
    if (action === 'setTheme') themeProposal = proposal.data;
  }
  assert.equal(uiEvents.length, 0, '确认前不向界面下发持久化命令');
  const themePreview = uiKernel.agent._previewFromProposal({ kind: 'ops', data: themeProposal }, '换主题');
  const themeDone = uiKernel.agent.confirm({ token: themePreview.token });
  const themeEvent = uiEvents.shift();
  assert.equal(themeEvent.action, 'setTheme');
  assert.deepEqual(themeEvent.args, { theme: 'dark' });
  uiKernel.uibridge.ack(themeEvent.id, true);
  assert.equal((await themeDone).ok, true, '确认后才下发并等待界面回执');
  for (const [action, args] of [['navigate', { view: 'settings' }], ['openModule', { moduleId: 'ledger' }], ['toast', { message: '提示' }]]) {
    const result = T.execute('ui_command', { action, args }, uiCtx);
    const event = uiEvents.shift();
    assert.equal(event.action, action, `${action} 立即下发`);
    uiKernel.uibridge.ack(event.id, true);
    assert.equal((await result).success, true);
  }
  uiKernel.destroy();
  ok('界面命令：持久化设置需确认，导航与提示立即执行');

  // ---- 4. auto 模式直接执行 + journal ----
  const k4 = createKernel({ adapter: new St.MemoryAdapter() });
  k4.agent.setWriteMode('auto');
  k4.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'c1', name: 'module_admin', arguments: { action: 'create', kind: 'data', name: '自动模块' } }] },
    { ok: true, text: '建好了。', toolCalls: [] },
  ]);
  const before4 = k4.universe.list().length;
  const r4 = await k4.agent.chat({ message: '建一个自动模块' });
  assert.equal(k4.universe.list().length, before4 + 1, 'auto 模式宇宙写直接落盘');
  assert.ok(!r4.needsConfirm, 'auto 不弹确认');
  const j4 = k4.logstore.query({ scope: 'journal', search: 'module_admin' });
  assert.ok(j4.data.total >= 1, 'auto 执行留 journal');
  k4.destroy();
  ok('auto 模式：直接执行 + journal 留痕');

  // ---- 5. agentWrite=false 优先于 auto ----
  const k5 = createKernel({ adapter: new St.MemoryAdapter() });
  k5.agent.setWriteMode('auto');
  k5.registry.setPermissions('ledger', { agentWrite: false });
  const restricted = T.execute('propose_change', { module_id: 'ledger', payload: { amount: 1, type: 'expense', category: '餐饮' } }, ctxOf(k5));
  assert.equal(restricted.error.code, 'AGENT_WRITE_RESTRICTED', '用户关闭的写权限优先于 auto，直接拒绝');
  k5.destroy();
  ok('agentWrite=false 优先于 auto 模式');

  // ---- 6. devMode 执行层硬拦截 + 用户通道不受限 ----
  const k6 = createKernel({ adapter: new St.MemoryAdapter() });
  const ctx6 = ctxOf(k6);
  const blocked = T.execute('write_file', { path: 'scratch/dev.js', content: 'x' }, ctx6);
  assert.equal(blocked.error.code, 'DEV_MODE_DISABLED', 'devMode 关闭时模型猜中名字也拒');
  assert.equal(T.execute('read_file', { path: 'core/modules/rpc.js' }, ctx6).error.code, 'DEV_MODE_DISABLED', 'read_file 同样拦截');
  assert.equal(T.execute('edit_file', { path: 'scratch/dev.js' }, ctx6).error.code, 'DEV_MODE_DISABLED');
  // 用户通道（前端宇宙页）不受 devMode 限制
  const userWrite = await WBCore.RPC.handle(k6, 'universe.call', { tool: 'write_file', args: { path: 'scratch/user.js', content: 'u' }, actor: 'user' });
  assert.ok(userWrite.success, 'actor=user 通道不受 devMode 限制');
  // 开发者模式授予文件工具，确认模式依然要求逐项预览。
  k6.settings.set('agent.devMode', true);
  const devPath = 'scratch/dev.js';
  const directFile = WBCore.AgentOps.execute('write_file', { path: devPath, content: 'direct', actor: 'user', confirmed: true }, ctx6);
  assert.equal(directFile.data.__proposal, 'ops', 'AgentOps 直调也需确认，工具参数不能声明授权');
  assert.equal(k6.guard.read(devPath).data, null);
  assert.equal(T.execute('write_file', { path: `${devPath} `, content: 'invalid' }, ctx6).error?.code, 'PATH_ESCAPE_DENIED');
  const askFileChange = async (name, args) => {
    k6.agent.llm = new MockBrain([{ ok: true, text: '', toolCalls: [{ id: 'file', name, arguments: args }] }]);
    const out = await k6.agent.chat({ message: `对 ${devPath} 执行 ${name}` });
    assert.ok(out.needsConfirm && out.preview, `${name} 必须在对话中生成预览`);
    assert.ok(out.preview.changes.some((c) => c.value === devPath), '预览显示目标路径');
    return out.preview;
  };
  const writePreview = await askFileChange('write_file', { path: devPath, content: 'x\nsecond line' });
  assert.ok(writePreview.changes.some((c) => c.value === 'x\nsecond line'), '预览显示准备写入的内容');
  assert.equal(k6.guard.read(devPath).data, null, '预览时未创建文件');
  assert.equal((await k6.agent.confirm({ token: writePreview.token })).ok, true, '确认后写入');
  assert.equal(k6.guard.read(devPath).data, 'x\nsecond line');

  const editArgs = { path: devPath, oldText: 'second line', newText: 'new second line' };
  const editPreview = await askFileChange('edit_file', editArgs);
  assert.deepEqual(editPreview.changes.filter(row => row.type === 'textarea').map(row => row.value), ['second line', 'new second line']);
  assert.equal(k6.guard.read(devPath).data, 'x\nsecond line');
  const edited = await k6.agent.confirm({ token: editPreview.token });
  assert.ok(edited.ok && edited.data.changeId);
  assert.equal(k6.guard.read(devPath).data, 'x\nnew second line');
  assert.ok(k6.audit.undo(edited.data.changeId, { actor: 'user' }).success);
  assert.equal(k6.guard.read(devPath).data, 'x\nsecond line');
  const staleEdit = await askFileChange('edit_file', editArgs);
  k6.guard.write(devPath, 'x\nsecond line\nx');
  assert.match((await k6.agent.confirm({ token: staleEdit.token })).reply, /文件.*变化/);
  assert.equal(T.execute('edit_file', { ...editArgs, oldText: 'x' }, ctx6).error.code, 'CONFLICT');
  assert.equal(T.execute('edit_file', { ...editArgs, oldText: '不存在的文本' }, ctx6).error.code, 'CONFLICT');
  assert.equal(k6.guard.read(devPath).data, 'x\nsecond line\nx');
  k6.guard.write(devPath, 'x\nsecond line');

  const deletePreview = await askFileChange('delete_file', { path: devPath });
  assert.equal(deletePreview.danger, true, '删除文件标记为危险');
  assert.ok(deletePreview.changes.some((c) => c.value === 'x\nsecond line'), '删除预览显示当前文件内容');
  assert.equal(k6.guard.read(devPath).data, 'x\nsecond line', '预览时未删除文件');
  assert.equal((await k6.agent.confirm({ token: deletePreview.token })).ok, true, '确认后删除');
  assert.equal(k6.guard.read(devPath).data, null);

  const staleWrite = await askFileChange('write_file', { path: devPath, content: 'proposal' });
  k6.guard.write(devPath, 'parallel write');
  assert.match((await k6.agent.confirm({ token: staleWrite.token })).reply, /文件.*变化/);
  assert.equal(k6.guard.read(devPath).data, 'parallel write', '确认时保留预览后新建的文件');
  const staleDelete = await askFileChange('delete_file', { path: devPath });
  k6.guard.write(devPath, 'parallel update');
  assert.match((await k6.agent.confirm({ token: staleDelete.token })).reply, /文件.*变化/);
  assert.equal(k6.guard.read(devPath).data, 'parallel update', '确认时保留预览后修改的文件');

  const wrongUser = await askFileChange('delete_file', { path: devPath });
  const { userId } = k6.guard.scope();
  k6.guard.registerUser('other-user');
  k6.guard.setUser('other-user');
  assert.match((await k6.agent.confirm({ token: wrongUser.token })).reply, /跨用户/);
  assert.equal(k6.guard.read(devPath).data, 'parallel update', '确认只能在原有用户作用域内执行');
  k6.guard.setUser(userId);

  const revoked = await askFileChange('delete_file', { path: devPath });
  k6.settings.set('agent.devMode', false);
  const revokedResult = await k6.agent.confirm({ token: revoked.token });
  assert.equal(revokedResult.ok, false, '确认时检查最新开发者模式');
  assert.match(revokedResult.reply, /开发者模式/);
  assert.equal(k6.guard.read(devPath).data, 'parallel update');

  k6.agent.setWriteMode('auto');
  assert.equal(T.execute('write_file', { path: devPath, content: 'auto' }, ctx6).error.code, 'DEV_MODE_DISABLED');
  k6.settings.set('agent.devMode', true);
  assert.ok(T.execute('write_file', { path: devPath, content: 'auto' }, ctx6).success);
  assert.equal(k6.guard.read(devPath).data, 'auto', '显式 auto + 开发者模式直接写入');
  assert.ok(T.execute('delete_file', { path: devPath }, ctx6).success);
  assert.equal(k6.guard.read(devPath).data, null, '显式 auto + 开发者模式直接删除');

  const largeFile = 'scratch/large.js';
  const original = 'a'.repeat(99) + '😀\r\n' + '// 引号 "、反斜线 \\ 和换行\r\n'.repeat(1100) + 'const tail = 1;\r\n';
  k6.guard.write(largeFile, original);
  const firstPage = T.execute('read_file', { path: largeFile, limit: 100 }, ctx6).data;
  assert.equal(firstPage.nextOffset, 99, '分页边界不能把代理对拆开');
  assert.equal(T.execute('read_file', { path: largeFile, offset: 100 }, ctx6).error.code, 'INVALID_PARAMS');
  let recovered = '', pages = 0;
  k6.agent.llm = new MockBrain([]);
  k6.agent.llm.chat = async ({ messages }) => {
    const last = messages.at(-1);
    let offset = 0;
    if (last.role === 'tool') {
      assert.ok(last.content.length <= 16000);
      const { data } = JSON.parse(last.content);
      assert.equal(data.offset, recovered.length);
      recovered += data.content;
      pages += 1;
      assert.equal(data.endOffset, recovered.length);
      if (!data.truncated) {
        assert.equal(data.nextOffset, null);
        return { ok: true, text: '读完', toolCalls: [] };
      }
      offset = data.nextOffset;
      assert.equal(offset, recovered.length);
    }
    return { ok: true, text: '', toolCalls: [{ id: `page-${pages}`, name: 'read_file', arguments: { path: largeFile, offset, limit: 100000 } }] };
  };
  await k6.agent.chat({ message: '分页读完整个大文件' });
  assert.ok(pages > 1);
  assert.equal(recovered, original);
  const patched = T.execute('edit_file', { path: largeFile, oldText: 'const tail = 1;', newText: 'const tail = 2;' }, ctx6);
  assert.ok(patched.success && patched.data.changeId);
  assert.equal(k6.guard.read(largeFile).data, original.replace('const tail = 1;', 'const tail = 2;'));
  k6.destroy();
  ok('文件工具：分页和模型返回、局部替换、权限门控、确认与撤销');

  // ---- 7. 破坏性预览标记 ----
  const k7 = createKernel({ adapter: new St.MemoryAdapter() });
  const ctx7 = ctxOf(k7);
  const delP = T.execute('module_admin', { action: 'delete', id: 'um_sys_page_agent' }, ctx7);
  if (delP.success && delP.data.__proposal === 'ops') {
    const pv = k7.agent._previewFromProposal({ kind: 'ops', data: delP.data }, '删模块');
    assert.equal(pv.danger, true, '删模块预览标记危险');
  }
  k7.destroy();
  ok('破坏性操作预览标记危险');

  // ---- 8. 业务模块删除：软件是身体，认得出自己也删得动 ----
  const k8 = createKernel({ adapter: new St.MemoryAdapter() });
  k8.agent.setWriteMode('auto');
  const ctx8 = ctxOf(k8);
  for (const alias of ['备忘', '备忘模块', '随手备忘模块']) {
    assert.equal(k8.universe.resolveId(alias).data.id, 'um_sys_memo', `容错解析「${alias}」`);
  }
  const del8 = T.execute('module_admin', { action: 'delete', id: '随手备忘模块', reason: '用户要删' }, ctx8);
  assert.ok(del8.success, '删除业务模块成功');
  assert.equal(k8.registry.get('memo').state, 'disabled', '删除后注册表停用（侧边栏隐藏）');
  const undo8 = T.execute('audit', { action: 'undo', changeId: del8.data.changeId }, ctx8);
  assert.ok(undo8.success && k8.registry.get('memo').state === 'enabled', '撤销删除后模块恢复启用');
  T.execute('module_admin', { action: 'delete', id: 'memo' }, ctx8);
  const restore8 = T.execute('module_admin', { action: 'restore', id: 'memo' }, ctx8);
  assert.ok(restore8.success && k8.registry.get('memo').state === 'enabled', 'restore 恢复启用');
  k8.destroy();
  ok('业务模块删除：容错解析 / 删除停用 / 撤销与 restore 恢复');

  // ---- 9. 离线兜底也认得模块删除/恢复；连接失败直接提醒不套离线 ----
  const k9 = createKernel({ adapter: new St.MemoryAdapter() });
  const offDel = await k9.agent.chat({ message: '删除 随手备忘 模块', useLLM: false });
  assert.ok(offDel.needsConfirm && offDel.preview && offDel.preview.kind === 'ops', '离线识别删模块并出预览');
  assert.equal(offDel.preview.danger, true, '离线删模块预览标记危险');
  assert.equal(offDel.suggestCreate, false, '删模块不再误报「是否创建新模块」');
  const offDelDone = await k9.agent.confirm({ token: offDel.preview.token });
  assert.ok(offDelDone.ok && k9.registry.get('memo').state === 'disabled', '离线确认后侧边栏停用');
  const offAgain = await k9.agent.chat({ message: '删除 随手备忘 模块', useLLM: false });
  assert.ok(!offAgain.preview && offAgain.reply.includes('已经删除'), '已删除再删给诚实提示');
  const offRes = await k9.agent.chat({ message: '恢复 随手备忘 模块', useLLM: false });
  assert.ok(offRes.needsConfirm && offRes.preview, '离线识别恢复模块');
  const offResDone = await k9.agent.confirm({ token: offRes.preview.token });
  assert.ok(offResDone.ok && k9.registry.get('memo').state === 'enabled', '离线确认后恢复启用');
  const offTail = await k9.agent.chat({ message: '把随手备忘模块删掉', useLLM: false });
  assert.ok(offTail.needsConfirm && offTail.preview, '尾置动词语序也识别');
  // 连接失败：直接提醒，不静默套离线解析、不写数据
  k9.agent.llm = new MockBrain([{ ok: false, code: 'LLM_ERROR', error: 'fetch failed' }]);
  const before9 = k9.registry.invoke('ledger', 'query', {}, { actor: 'user' }).data.total;
  const fail9 = await k9.agent.chat({ message: '记一笔晚饭 20 元' });
  assert.ok(fail9.fallback && fail9.reply.includes('连接失败'), '连接失败直接提醒');
  assert.equal(fail9.suggestCreate, false, '失败不误导创建模块');
  assert.equal(fail9.preview, null, '失败不产生预览');
  assert.equal(k9.registry.invoke('ledger', 'query', {}, { actor: 'user' }).data.total, before9, '失败不写数据');
  // 上下文超窗：压缩历史投影后重试一次；仍超时明确报告窗口不足。
  const ovErr = { ok: false, code: 'LLM_CONTEXT_OVERFLOW', error: '上下文超出模型窗口：本次请求约 9105 tokens，模型窗口只有 8192 tokens', promptTokens: 9105, ctxTokens: 8192 };
  const archived = k9.agent.history().map(row => row.id);
  k9.agent.llm = new MockBrain([ovErr, { ok: true, text: '历史摘要', toolCalls: [] },
    { ok: true, text: '继续回答', toolCalls: [] }]);
  const ovRetry = await k9.agent.chat({ message: '删除 随手备忘 模块', history: [{ role: 'user', content: '早先的话' }, { role: 'assistant', content: '早先的回复' }] });
  assert.ok(!ovRetry.fallback && ovRetry.reply === '继续回答', '超窗压缩后重试成功');
  assert.match(ovRetry.notice, /压缩.*重试/, '重试有说明');
  assert.equal(k9.agent.llm.n, 3, '初始请求、摘要请求、一次重试');
  assert.ok(archived.every(id => k9.agent.history().some(row => row.id === id)), '保留原始历史');
  k9.agent.llm = new MockBrain([ovErr, ovErr]);
  const ovFail = await k9.agent.chat({ message: 'hi', history: [{ role: 'user', content: 'x' }] });
  assert.ok(ovFail.fallback && ovFail.reply.includes('上下文窗口不足'), '仍超窗如实报窗口不足');
  assert.ok(!ovFail.reply.includes('连接失败'), '超窗不误报连接失败');
  assert.ok(ovFail.reply.includes('8192'), '给出窗口数值与对策');
  // 服务端拒绝（HTTP）≠ 连接失败
  k9.agent.llm = new MockBrain([{ ok: false, code: 'LLM_ERROR', status: 500, error: 'HTTP 500：internal' }]);
  const httpFail = await k9.agent.chat({ message: 'hi' });
  assert.ok(httpFail.reply.includes('模型服务返回错误'), 'HTTP 错误归类为服务端拒绝');
  assert.ok(!httpFail.reply.includes('连接失败'), 'HTTP 错误不误报连接失败');
  k9.destroy();
  ok('离线模块删除/恢复 + 连接失败直报不套离线');

  // ---- 10. 注册防漂移 ----
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  assert.ok(html.includes('../core/modules/cache.js'), 'index.html 加载 cache.js');
  const ki = fs.readFileSync(path.join(root, 'core', 'modules', 'index.js'), 'utf8');
  assert.ok(ki.includes("'cache'"), 'core/modules/index.js 加载 cache');
  const setSrc = fs.readFileSync(path.join(root, 'renderer', 'modules', 'settings.js'), 'utf8');
  assert.ok(setSrc.includes('setDevMode') && setSrc.includes('agent.devMode'), '设置页有开发者模式开关');
  ok('注册防漂移：cache 双加载 / 设置页 devMode 开关');

  console.log(`\n全部通过：${passed} 组断言（gating-test）`);
}

run().catch((err) => { console.error(err); process.exit(1); });
