'use strict';
/**
 * 模块宇宙验证用例（纯 Node，无需 Electron / 网络 / 真实 data 目录）
 * 覆盖：工作区沙箱 · 用户隔离 · 一切皆模块的 CRUD/组合/依赖 ·
 *       Agent 全权限与权限位 · 全局感知 · 审计哈希链 · 事务原子性 ·
 *       undo / rollback / 稳定点 · 端到端工具链 · RPC · 独立回滚 CLI · 前端冒烟
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const assert = require('node:assert/strict');
const { createKernel, WBCore } = require('../core/modules');

const E = WBCore.Errors, St = WBCore.Storage;
let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }
function kernel(options) {
  return createKernel(Object.assign({
    adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false,
  }, options || {}));
}
async function call(k, tool, args, actor) {
  return WBCore.RPC.handle(k, 'universe.call', { tool, args: args || {}, actor: actor || 'user' });
}
function data(r, label) {
  assert.ok(r && r.success, `${label}：${r && r.error ? r.error.message : '无结果'}`);
  return r.data;
}

async function run() {
  // ---- 1. 工作区沙箱：路径越界 / 跨盘 / 审计保护 ----
  const k1 = kernel();
  const g = k1.guard;
  assert.equal(g.resolve('core/modules/rpc.js').success, true, '合法相对路径');
  for (const bad of ['../outside.js', 'C:/Windows/x.js', '/etc/passwd',
    '\\\\server\\share\\x', 'a/../../x', '%2e%2e/escape.js', 'core/x\u0000.js', 'a//b.js']) {
    const r = g.assertWritable(bad);
    assert.equal(r.success, false, `拒绝越界路径 ${JSON.stringify(bad)}`);
    assert.equal(r.error.code, 'PATH_ESCAPE_DENIED');
  }
  assert.equal(g.assertWritable('data/modules/universe_audit').error.code, 'AUDIT_PROTECTED', '审计状态受保护');
  assert.equal(g.assertWritable('data/modules/universe_snap_x').error.code, 'AUDIT_PROTECTED', '快照受保护');
  assert.equal(g.write('scratch/a.js', 'A').success, true);
  assert.equal(g.read('scratch/a.js').data, 'A');
  ok('工作区沙箱：绝对路径 / 盘符 / UNC / .. / URL 编码 / NUL / 审计目录全部拒绝');

  // ---- 2. 用户隔离与工作区隔离 ----
  const k2 = kernel();
  const denied = k2.universe.create({ kind: 'data', name: '别人的模块', owner: 'alice' }, { actor: 'agent' });
  assert.equal(denied.error.code, 'CROSS_USER_DENIED', '不能替别的用户创建模块');
  k2.guard.registerUser('alice', { workspaceId: 'default' });
  assert.equal(k2.guard.setUser('alice').success, true);
  const owned = data(k2.universe.create({ kind: 'data', name: 'Alice 专属' }, { actor: 'agent' }), '创建 alice 模块');
  assert.equal(k2.universe.list().some((m) => m.id === owned.record.id), true, 'alice 能看见自己的模块');
  assert.equal(k2.guard.setUser('local-user').success, true);
  assert.equal(k2.universe.list().some((m) => m.id === owned.record.id), false, '切回后看不见别人的模块');
  assert.equal(k2.universe.get(owned.record.id).error.code, 'CROSS_USER_DENIED', '也不能读取');
  assert.equal(k2.guard.assertWorkspace('other-project').error.code, 'CROSS_WORKSPACE_DENIED');
  assert.equal(k2.universe.create({ kind: 'data', name: '跨区', workspaceId: 'other-project' }, { actor: 'agent' }).error.code,
    'CROSS_WORKSPACE_DENIED', '不能跨工作区创建');
  ok('用户隔离：owner 命名空间 / 切换用户 / 跨用户与跨工作区拒绝');

  // ---- 3. 一切皆模块：七类 CRUD、重命名、软删除恢复、组合、依赖 ----
  const k3 = kernel();
  const created = {};
  for (const kind of WBCore.Universe.KINDS.slice(0, 6)) {
    const r = data(k3.universe.create({ kind, name: `${kind} 模块`, description: '测试', tags: ['t'] }, { actor: 'user' }), `创建 ${kind}`);
    created[kind] = r.record.id;
  }
  assert.equal(Object.keys(created).length, 6, '六类模块均可创建');
  const pid = created.page;
  assert.equal(k3.universe.get(pid).data.name, 'page 模块');
  const upd = data(k3.universe.update(pid, { description: '改过的说明文本', config: { theme: 'dark' } }, { actor: 'user' }), '更新模块');
  assert.equal(upd.record.description, '改过的说明文本', '说明文本可自由修改');
  assert.equal(upd.record.config.theme, 'dark', '配置字段可写');
  assert.equal(data(k3.universe.rename(pid, '周报看板', { actor: 'user' }), '重命名').record.name, '周报看板');
  const comp = data(k3.universe.compose([pid, created.code], '我的组合台', { actor: 'user' }), '组合模块');
  assert.equal(comp.record.kind, 'composite');
  assert.equal(comp.record.deps.length, 2);
  const cycle = k3.universe.update(created.code, { deps: [comp.record.id] }, { actor: 'user' });
  assert.equal(cycle.error.code, 'CIRCULAR_DEPENDENCY', '循环依赖被拒绝');
  const bId = data(k3.universe.create({ kind: 'page', name: '依赖方', deps: [pid] }, { actor: 'user' }), '创建依赖方').record.id;
  const removed = data(k3.universe.remove(pid, { force: true }, { actor: 'user' }), '删除被依赖模块');
  assert.equal(removed.record.status, 'deleted', '软删除');
  assert.equal(k3.universe.get(bId).data.status, 'disabled', '依赖方反应式去激活');
  assert.equal(data(k3.universe.restore(pid, { actor: 'user' }), '恢复').record.status, 'enabled');
  ok('统一模块模型：7 类 CRUD / 说明与配置可改 / 重命名 / 软删除恢复 / 组合 / 循环检测 / 反应式去激活');

  // ---- 4. Agent 权限：full 全 CRUD vs legacy 受限，权限位仍生效 ----
  const k4 = kernel();
  const p = { amount: 12, type: 'expense', category: '餐饮' };
  const rec = k4.registry.invoke('ledger', 'mutate', { action: 'create', payload: p }, { actor: 'agent' });
  assert.ok(rec.success, 'full 模式：无需确认令牌即可新增');
  const rid = rec.data.id;
  assert.ok(k4.registry.invoke('ledger', 'mutate', { action: 'update', payload: { id: rid, patch: { amount: 99 } } }, { actor: 'agent' }).success,
    'full 模式：允许修改');
  assert.ok(k4.registry.invoke('ledger', 'mutate', { action: 'delete', payload: { id: rid } }, { actor: 'agent' }).success,
    'full 模式：允许删除');
  assert.ok(k4.registry.invoke('ledger', 'mutate', { action: 'import', payload: { records: [], mode: 'merge' } }, { actor: 'agent' }).success,
    'full 模式：允许导入');
  k4.registry.setPermissions('ledger', { agentWrite: false });
  assert.equal(k4.registry.invoke('ledger', 'mutate', { action: 'create', payload: p }, { actor: 'agent' }).error.code,
    'AGENT_WRITE_RESTRICTED', '用户显式关闭的权限位仍然生效');
  const legacy = kernel({ agentFullAccess: false });
  assert.equal(legacy.registry.invoke('ledger', 'mutate', { action: 'create', payload: p }, { actor: 'agent' }).error.code,
    'CONFIRM_REQUIRED', 'legacy 模式仍要求确认');
  assert.equal(k4.permission.agentFull(), true);
  assert.equal(k4.agent.tools().length, 15, '广播 15 个工具（文件工具默认隐藏，旧名 alias 仍可执行）');
  ok('Agent 权限边界：工作区内全 CRUD / 用户权限位不可绕过 / legacy 可回落 / 15 个工具');

  // ---- 5. 全局感知：依赖图、代码引用、配置清单 ----
  const k5 = kernel();
  data(await call(k5, 'write_file', { path: 'scratch/mod.js', content: "const a = require('./dep.js');\nconst b = require('node:fs');", reason: '建立代码关系' }), '写测试代码');
  data(await call(k5, 'create_module', { kind: 'code', name: '代码关系测试', files: ['scratch/mod.js'] }), '登记代码模块');
  const graph = data(await call(k5, 'query_graph', {}), '查询依赖图');
  assert.ok(graph.nodes.length >= 10, '全局节点包含系统模块');
  assert.ok(graph.edges.some((e) => e.type === 'external'), '抽取出 require 引用边');
  const inspect = data(await call(k5, 'inspect_workspace', {}), '全局感知');
  assert.ok(inspect.stats.byKind.code >= 1);
  assert.ok(inspect.permission.includes('full'));
  assert.ok(Array.isArray(inspect.recentChanges) && Array.isArray(inspect.configs));
  assert.ok(inspect.integrity && inspect.integrity.integrity === 'intact');
  ok('全局感知：inspect_workspace / 依赖图 / 代码 require 关系 / 配置清单 / 审计完整性');

  // ---- 6. 审计哈希链与篡改检测 ----
  const k6 = kernel();
  const v6 = data(await call(k6, 'verify_audit', {}), '校验审计链');
  assert.equal(v6.integrity, 'intact');
  const log6 = data(await call(k6, 'audit_log', { limit: 100 }), '查询审计');
  assert.ok(log6.items.length >= 2, '初始化与稳定点均已入链');
  const st6 = k6.audit._state();
  st6.events[1].reason = '被篡改';
  St.writeJson(k6.adapter, 'universe_audit', st6);
  const broken = await call(k6, 'verify_audit', {});
  assert.equal(broken.success, false, '篡改后哈希链断裂被检出');
  assert.equal(broken.error.code, 'ROLLBACK_FAILED');
  ok('审计链：append-only / FNV 哈希链 / 篡改可检出 / 按 actor 与 kind 查询');

  // ---- 7. 事务原子性：中途失败全部逆序恢复 ----
  class FailingIO extends WBCore.Workspace.MemoryIO {
    write(rel, content) {
      if (rel === 'scratch/second.js') throw new Error('模拟磁盘故障');
      return super.write(rel, content);
    }
  }
  const k7 = kernel({ fileIO: new FailingIO() });
  const auditBase = k7.audit.verifyChain().data.length;
  const tx = k7.audit.apply({ actor: 'user', tool: 'test_tx' }, [
    { type: 'file', rel: 'scratch/first.js', before: null, after: 'A' },
    { type: 'file', rel: 'scratch/second.js', before: null, after: 'B' },
  ]);
  assert.equal(tx.success, false);
  assert.equal(tx.error.code, 'TRANSACTION_FAILED');
  assert.equal(k7.guard.read('scratch/first.js').data, null, '第一步已 LIFO 回滚');
  assert.equal(k7.audit.verifyChain().data.length, auditBase, '失败事务不写入审计链');
  ok('事务原子性：多文件写中途抛错 → 已执行步骤全部恢复，不留半截状态');

  // ---- 8. undo / rollback / 稳定点 ----
  const k8 = kernel();
  const base = k8.universe.list().length;
  const c1 = data(await call(k8, 'create_module', { kind: 'data', name: '临时A' }), '建 A');
  const c2 = data(await call(k8, 'create_module', { kind: 'data', name: '临时B' }), '建 B');
  assert.equal(k8.universe.list().length, base + 2);
  assert.equal(data(await call(k8, 'undo_change', { changeId: c2.changeId }), '撤销 B').undone, true);
  assert.equal(k8.universe.list({ query: '临时B' }).length, 0, 'B 已撤销');
  data(await call(k8, 'mark_stable', { label: '测试基线' }), '打稳定点');
  data(await call(k8, 'create_module', { kind: 'data', name: '临时C' }), '建 C');
  data(await call(k8, 'create_module', { kind: 'data', name: '临时D' }), '建 D');
  const rb = data(await call(k8, 'rollback_changes', { toStable: true }), '回到稳定点');
  assert.ok(rb.count >= 2, '稳定点之后的变更被批量撤销');
  assert.equal(k8.universe.list({ query: '临时C' }).length, 0);
  assert.equal(k8.universe.list({ query: '临时A' }).length, 1, '稳定点之前的 A 保留');
  const steps = data(await call(k8, 'rollback_changes', { steps: 1 }), '回滚上一步');
  assert.equal(steps.count, 1);
  const log8 = data(await call(k8, 'audit_log', { limit: 200 }), '审计查询');
  assert.ok(log8.items.some((e) => e.kind === 'undo'), '回滚本身也写入审计');
  assert.equal(data(await call(k8, 'verify_audit', {}), '复验').integrity, 'intact', '多次回滚后链仍完整');
  ok('回滚机制：单条撤销 / 到稳定点 / 按步数 / 回滚本身可审计且哈希链不断');

  // ---- 9. 端到端 Agent 工具链 + 越界拒绝 ----
  const k9 = kernel();
  k9.agent.setWriteMode('auto');          // 本组测执行机制；写门控由 gating-test 专测
  k9.settings.set('agent.devMode', true); // 端到端含写代码，打开开发者模式
  const ctx9 = {
    registry: k9.registry, datalayer: k9.datalayer, generator: k9.generator,
    universe: k9.universe, audit: k9.audit, permission: k9.permission, guard: k9.guard,
    agent: k9.agent, settings: k9.settings, actor: 'agent',
  };
  const exec = (name, args) => WBCore.Tools.execute(name, args, ctx9);
  const made = data(exec('create_module', { kind: 'page', name: 'Agent 建的页', files: ['renderer/modules/agentmade.js'], reason: '端到端' }), 'Agent 建模块');
  const wrote = data(exec('write_file', { path: 'renderer/modules/agentmade.js', content: '// generated by agent', reason: '端到端' }), 'Agent 写代码');
  assert.equal(k9.guard.read('renderer/modules/agentmade.js').data, '// generated by agent');
  data(exec('rename_module', { id: made.record.id, name: 'Agent 改的名' }), 'Agent 重命名');
  assert.equal(k9.universe.get(made.record.id).data.name, 'Agent 改的名');
  for (const bad of ['../evil.js', 'C:/evil.js', 'data/modules/universe_audit', '%2e%2e/evil.js']) {
    assert.equal(exec('write_file', { path: bad, content: 'x' }).success, false, `拒绝 ${bad}`);
  }
  const comp9 = data(exec('compose_modules', { ids: [made.record.id, 'um_sys_code_registry'], name: 'Agent 的组合' }), 'Agent 组合');
  assert.equal(comp9.record.kind, 'composite');
  data(exec('rollback_changes', { steps: 4 }), 'Agent 批量回滚');
  assert.equal(k9.guard.read('renderer/modules/agentmade.js').data, null, '文件随回滚恢复');
  assert.equal(data(await call(k9, 'verify_audit', {}), '端到端复验').integrity, 'intact');
  ok('端到端工具链：建模块 → 写代码 → 重命名 → 组合 → 越界拒绝 → 一键回滚，文件与目录同步恢复');

  // ---- 10. RPC 备份与恢复 ----
  const k10 = kernel();
  const exp = await WBCore.RPC.handle(k10, 'universe.export', {});
  assert.equal(exp.success, true);
  assert.ok(exp.data.modules.modules.length >= 10, '备份含模块目录');
  assert.ok(Array.isArray(exp.data.audit.events), '备份含审计链');
  const scope = await WBCore.RPC.handle(k10, 'universe.scope', {});
  assert.ok(scope.data.permission.includes('工作区'));
  const imp = await WBCore.RPC.handle(k10, 'universe.import', { backup: exp.data });
  assert.equal(imp.success, true, '导入本身是一条可撤销变更');
  const un = await WBCore.RPC.handle(k10, 'universe.call', { tool: 'undo_change', args: { changeId: imp.data.changeId }, actor: 'user' });
  assert.equal(un.success, true, '导入可撤销');
  ok('RPC：universe.call / scope / export 备份 / import 恢复且可撤销');

  // ---- 11. 独立回滚 CLI（应用起不来时的逃生舱，只读验证） ----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-universe-cli-'));
  fs.mkdirSync(path.join(tmp, 'modules'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'modules', 'universe_audit.json'),
    JSON.stringify({ version: 1, seq: 1, head: '00000000', events: [], stables: [] }), 'utf8');
  const env = Object.assign({}, process.env, { WORKBENCH_DATA_DIR: tmp });
  const cli = (args) => cp.execFileSync(process.execPath, [path.join(__dirname, 'rollback.js'), ...args], { env, encoding: 'utf8' });
  assert.ok(cli(['verify']).includes('审计链完整'), 'CLI 可独立校验审计链');
  assert.ok(cli(['list']).includes('审计链'), 'CLI 可列出事件');
  fs.rmSync(tmp, { recursive: true, force: true });
  ok('独立回滚 CLI：无需启动工作台即可读旧审计链并校验完整性');

  // ---- 12. 前端与装配冒烟（专家铁律 10） ----
  const view = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'universe.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const shell = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.css'), 'utf8');
  const renderCalls = [...view.matchAll(/\brender(Scope|Attention|Stats|Modules|Graph|Audit)\(/g)].length;
  assert.equal(renderCalls, 12, '6 个渲染函数各定义 1 次 + refreshAll 各调用 1 次，无渲染函数互调');
  assert.ok(/function refreshAll\(/.test(view), '存在统一刷新入口');
  assert.ok(/uniExport[\s\S]*uniImport/.test(view), '首屏提供导出 / 导入备份');
  assert.ok(html.includes('core/modules/universe.js') && html.includes('modules/universe.js'), '脚本已加载');
  assert.ok(shell.includes("data-go=\"universe\"") && shell.includes("'universe'"), '侧边栏与路由入口');
  assert.ok(/\.uni-grid/.test(css) && /@media \(max-width: 1080px\)/.test(css), '响应式样式');
  ok('前端冒烟：单向调用链 / 统一刷新 / 首屏备份 / 脚本与路由 / 窄屏单列');

  // ---- 13. 业务模块 id / 名称解析 + 改名同步注册表 + 回滚与重启 ----
  // 回归：用户说「把模块名称『个人网站导航』改成『网站』」，旧版报「模块 navigation 不存在」，
  // 或者改了宇宙记录却没同步侧边栏（registry.metadata.name）。
  const k13 = kernel();
  assert.equal(k13.universe.resolveId('navigation').data.id, 'um_sys_navigation', '业务模块 id 可解析');
  assert.equal(k13.universe.resolveId('个人网站导航').data.id, 'um_sys_navigation', '模块显示名称可解析');
  assert.equal(k13.universe.get('navigation').success, true);
  k13.agent.setWriteMode('auto');   // 本组测改名/撤销执行机制；写门控由 gating-test 专测
  const ctx13 = {
    registry: k13.registry, datalayer: k13.datalayer, generator: k13.generator,
    universe: k13.universe, audit: k13.audit, permission: k13.permission, guard: k13.guard,
    agent: k13.agent, settings: k13.settings, actor: 'agent',
  };
  const ex13 = (n, a) => WBCore.Tools.execute(n, a, ctx13);
  const rn = data(ex13('rename_module', { id: 'navigation', name: '网站' }), '按业务 id 改名');
  assert.equal(k13.registry.get('navigation').metadata.name, '网站', '注册表元数据同步');
  assert.equal(k13.registry.describeAll().modules.find((m) => m.metadata.id === 'navigation').metadata.name,
    '网站', '侧边栏数据源同步');
  const du = data(ex13('update_module', { id: '网站', patch: { description: '自定义说明' } }), '按名称改说明');
  assert.equal(k13.registry.get('navigation').metadata.description, '自定义说明');
  assert.equal(k13.registry.moduleOverrides().navigation.name, '网站', '覆盖配置已落盘');
  const snap13 = St.readJson(k13.adapter, 'universe_snap_' + rn.changeId, {});
  assert.equal(snap13.ops.length, 2, '改名事务原子地写宇宙记录 + 覆盖配置两份文档');
  data(ex13('undo_change', { changeId: du.changeId }), '撤销说明');
  assert.equal(k13.registry.get('navigation').metadata.description,
    '管理自己的公网网址列表，点击卡片即可在新标签页打开', '说明恢复为定义原值，不残留覆盖');
  data(ex13('undo_change', { changeId: rn.changeId }), '撤销改名');
  assert.equal(k13.registry.get('navigation').metadata.name, '个人网站导航', '名称恢复为定义原值');
  assert.deepEqual(k13.registry.moduleOverrides(), {}, '覆盖配置随回滚清空');
  data(ex13('rename_module', { id: '个人网站导航', name: '站点' }), '改名持久化');
  const k13b = createKernel({ adapter: k13.adapter, seedSamples: false });
  assert.equal(k13b.registry.get('navigation').metadata.name, '站点', '重启后覆盖仍生效');
  assert.equal(k13b.universe.resolveId('navigation').data.refId, 'navigation', '已有数据 refId 迁移幂等');
  assert.equal(data(await call(k13, 'verify_audit', {}), '复验').integrity, 'intact');
  const aliases = data(await call(k13, 'inspect_workspace', {}), '全局感知');
  assert.ok(aliases.moduleAliases.some((x) => x.refId === 'navigation'), '感知结果里带业务 id 映射');
  ok('业务模块改名：三种标识解析 / 同步注册表与侧边栏 / 说明文本可改 / 事务双文档 / 回滚与重启恢复');

  console.log(`\n  模块宇宙验证：${passed}/${passed} 组全部通过`);
}

run().catch((err) => {
  console.error('\n  ✗ 模块宇宙验证失败：', err);
  process.exitCode = 1;
});
