'use strict';
/**
 * 可插拔模块架构冒烟测试（纯 Node，无需 Electron / 网络）
 * 覆盖：统一接口与错误码 · 注册中心生命周期与权限 · 四模块能力 ·
 *       Agent 意图 / 预览确认 / 兜底 · 动态模块生成与持久化 ·
 *       统一 RPC 与三端同构内核 · 旧项目能力适配
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createKernel, WBCore } = require('../core/modules');
const { Workbench } = require('../core');

const E = WBCore.Errors, U = WBCore.Util;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-modules-'));
let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

async function run() {
  const k1 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });

  // ---- 1. 注册中心与统一接口 ----
  const desc = k1.registry.describeAll();
  assert.equal(desc.total, 5);
  assert.equal(desc.enabled, 5);
  assert.deepEqual(desc.modules.map((m) => m.metadata.id).sort(), ['agent', 'ledger', 'life', 'navigation', 'projects']);
  for (const m of desc.modules) {
    assert.ok(m.metadata.id && m.metadata.name && m.metadata.description && m.metadata.version, 'metadata 完整');
    assert.ok(Array.isArray(m.metadata.capabilities) && m.metadata.capabilities.length, '能力列表非空');
    assert.ok(m.schema.fields.length > 0, 'schema 有字段定义');
    for (const method of ['metadata', 'schema', 'describe', 'query']) {
      const r = k1.registry.invoke(m.metadata.id, method, method === 'query' ? {} : {}, { actor: 'user' });
      assert.deepEqual(Object.keys(r).sort(), ['data', 'error', 'success'], `统一返回格式 ${m.metadata.id}.${method}`);
      assert.ok(r.success, `${m.metadata.id}.${method} 成功`);
    }
  }
  const missing = k1.registry.invoke('not-exist', 'query', {}, { actor: 'user' });
  assert.equal(missing.error.code, 'MODULE_NOT_FOUND');
  const unknownMethod = k1.registry.invoke('navigation', 'fly', {}, { actor: 'user' });
  assert.equal(unknownMethod.error.code, 'METHOD_NOT_ALLOWED');
  ok('注册中心：5 个模块 / metadata·query·mutate·schema 统一接口 / {success,data,error} / 错误码');

  // ---- 2. 个人网站导航 ----
  const invoke = (id, method, params, actor) => k1.registry.invoke(id, method, params, { actor: actor || 'user' });
  const c = invoke('navigation', 'mutate', { action: 'create', payload: { name: '测试站', url: 'https://test.example.com', description: '用于自动化测试', tags: ['测试', '工具'] } });
  assert.ok(c.success && c.data.id && c.data.addedAt, '新增网址含 id 与添加时间');
  assert.equal(invoke('navigation', 'query', { search: '测试站' }).data.total, 1, '搜索命中');
  assert.ok(invoke('navigation', 'query', { tags: '工具' }).data.total >= 1, '标签筛选');
  const u = invoke('navigation', 'mutate', { action: 'update', payload: { id: c.data.id, patch: { description: '已修改' } } });
  assert.equal(u.data.description, '已修改', '编辑生效');
  const invalidUrl = invoke('navigation', 'mutate', { action: 'create', payload: { name: 'x', url: 'not-a-url', description: 'y' } });
  assert.equal(invalidUrl.error.code, 'VALIDATION_ERROR', 'URL 校验');
  const exported = invoke('navigation', 'export', {});
  assert.ok(exported.data.items.length >= 4, '导出 JSON');
  const imported = invoke('navigation', 'mutate', { action: 'import', payload: { records: [{ name: '导入站', url: 'https://import.example.com', description: '导入', tags: [] }], mode: 'merge' } });
  assert.equal(imported.data.imported, 1, '导入 JSON');
  assert.ok(invoke('navigation', 'mutate', { action: 'delete', payload: { id: c.data.id } }).success, '删除');
  ok('网站导航：CRUD / 搜索 / 标签筛选 / URL 校验 / JSON 导入导出');

  // ---- 3. 收支记账 ----
  for (const period of ['day', 'week', 'month', 'year']) {
    const r = invoke('ledger', 'query', { period });
    assert.equal(r.data.stats.period, period, `${period} 统计`);
    assert.ok(Array.isArray(r.data.stats.series) && Array.isArray(r.data.stats.categories));
  }
  const sum = invoke('ledger', 'query', { type: 'expense', aggregate: 'sum' });
  assert.equal(sum.data.aggregate, 111, '支出合计与示例一致');
  assert.equal(invoke('ledger', 'query', { category: '餐饮' }).data.items.every((x) => x.category === '餐饮'), true, '分类筛选');
  const amountRange = invoke('ledger', 'query', { minAmount: 20, maxAmount: 40 }).data.items;
  assert.ok(amountRange.length && amountRange.every((x) => x.amount >= 20 && x.amount <= 40), '金额区间筛选');
  const timeRange = invoke('ledger', 'query', { from: U.startOfDay(Date.now()), to: Date.now() + 86400000 });
  assert.ok(timeRange.data.items.every((x) => U.toTime(x.occurredAt) >= U.startOfDay(Date.now())), '时间范围筛选');
  const catCustom = invoke('ledger', 'mutate', { action: 'create', payload: { amount: 18, type: 'expense', category: '自定义分类', note: '可自由新增分类' } });
  assert.equal(catCustom.data.category, '自定义分类', '自定义分类');
  ok('收支记账：日/周/月/年统计 / 分类·时间·金额筛选 / 合计 / 自定义分类');

  // ---- 4. 生活琐事 ----
  const lifeDesc = k1.registry.get('life').describe();
  assert.equal(lifeDesc.templates.length, 5, '5 个事件模板');
  assert.deepEqual(lifeDesc.templates.map((t) => t.name), ['生病记录', '拜访记录', '游戏通关记录', '观影记录', '运动记录']);
  const lifeQ = invoke('life', 'query', {});
  assert.ok(lifeQ.data.timeline.length > 0, '按天分组时间线');
  assert.ok(lifeQ.data.allTags.includes('运动'), '标签汇总');
  assert.equal(invoke('life', 'query', { search: '晨跑' }).data.total, 1, '搜索');
  assert.ok(invoke('life', 'query', { tags: '健康' }).data.total >= 1, '标签筛选');
  assert.ok(invoke('life', 'mutate', { action: 'create', payload: { title: '新增事件', location: '家里', participants: ['自己'], description: '测试', tags: ['测试'] } }).success, '新增');
  ok('生活琐事：5 个模板 / 时间线 / 搜索 / 标签 / 增删改');

  // ---- 5. 生命周期与权限 ----
  const k2 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  const gen = k2.generator.generate('我想记录待办事项');
  assert.ok(gen.success, '自然语言生成模块');
  const customId = gen.data.definition.metadata.id;
  assert.equal(k2.registry.describeAll().total, 6);
  assert.ok(k2.registry.invoke(customId, 'query', {}, { actor: 'user' }).data.items.length === 3, '新模块自带示例数据');
  assert.ok(k2.registry.invoke(customId, 'mutate', { action: 'create', payload: { title: '买牛奶', status: '待办', tags: [] } }, { actor: 'user' }).success, '新模块立即具备写能力');
  const upgraded = await WBCore.RPC.handle(k2, 'module.upgrade', { moduleId: customId });
  assert.ok(upgraded.success && upgraded.data.metadata.version !== '1.0.0', '升级递增版本');
  const dis = k2.registry.disable('ledger');
  assert.equal(dis.data.state, 'disabled', '停用');
  const blocked = k2.registry.invoke('ledger', 'query', {}, { actor: 'user' });
  assert.equal(blocked.error.code, 'MODULE_DISABLED', '停用后业务调用被拒');
  assert.ok(k2.registry.invoke('ledger', 'schema', {}, { actor: 'user' }).success, '停用后仍可查看元数据');
  assert.equal(k2.registry.enable('ledger').data.state, 'enabled', '启用');
  const payload = { amount: 10, type: 'expense', category: '餐饮' };
  const noConfirm = k2.registry.invoke('ledger', 'mutate', { action: 'create', payload }, { actor: 'agent' });
  assert.equal(noConfirm.error.code, 'CONFIRM_REQUIRED', 'Agent 写操作必须有确认');
  assert.ok(k2.registry.invoke('ledger', 'mutate', { action: 'create', payload }, { actor: 'agent', confirmed: true }).success, '确认后允许');
  const forbidden = k2.registry.invoke('ledger', 'mutate', { action: 'delete', payload: { id: 'x' } }, { actor: 'agent', confirmed: true });
  assert.equal(forbidden.error.code, 'AGENT_WRITE_RESTRICTED', 'Agent 删除被限制');
  k2.registry.setPermissions('ledger', { agentWrite: false });
  assert.equal(k2.registry.invoke('ledger', 'mutate', { action: 'create', payload }, { actor: 'agent', confirmed: true }).error.code, 'AGENT_WRITE_RESTRICTED', '关闭 Agent 写权限');
  k2.registry.setPermissions('ledger', { agentWrite: true });
  assert.equal(k2.registry.uninstall('navigation').error.code, 'MODULE_BUILTIN_LOCKED', '内置模块不可卸载');
  assert.ok(k2.registry.uninstall(customId, { purge: true }).success, '自定义模块可卸载');
  assert.equal(k2.registry.describeAll().total, 5);
  ok('生命周期：注册 / 启用 / 停用 / 升级 / 卸载 / 内置保护 + 权限裁决');

  // ---- 6. Agent 中枢 ----
  const k3 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  const intents = [
    ['昨天花了多少钱？', 'query', 'ledger'], ['今天做了什么', 'query', 'life'],
    ['昨天去了哪里？', 'query', 'life'], ['MDN 是做什么的？', 'query', 'navigation'],
    ['把 https://example.com 收入导航', 'mutate', 'navigation'], ['记一笔午饭 35 元', 'mutate', 'ledger'],
    ['记一下今天去爬山', 'mutate', 'life'], ['我想记录待办事项', 'create-module', null],
    ['量子纠缠怎么计算', 'unknown', null],
  ];
  for (const [text, kind, moduleId] of intents) {
    const it = k3.intentEngine.parse(text);
    assert.equal(it.kind, kind, `意图：${text}`);
    if (moduleId) assert.equal(it.moduleId, moduleId, `模块路由：${text}`);
  }
  const a1 = await k3.agent.chat({ message: '昨天花了多少钱？', useLLM: false });
  assert.ok(a1.reply.includes('¥') && a1.citations[0].moduleId === 'ledger', '口语查询记账');
  const a2 = await k3.agent.chat({ message: '今天做了什么', useLLM: false });
  assert.ok(a2.reply.includes('晨跑') && a2.citations[0].moduleId === 'life', '口语查询琐事');
  const a3 = await k3.agent.chat({ message: 'MDN 是做什么的？', useLLM: false });
  assert.ok(a3.reply.includes('MDN') && a3.citations[0].moduleId === 'navigation', '口语查询导航');
  const navBefore = k3.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total;
  const a4 = await k3.agent.chat({ message: '把 https://example.com 收入导航', useLLM: false });
  assert.ok(a4.needsConfirm && a4.preview.changes.length > 0, '写操作先给变更预览');
  assert.equal(k3.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total, navBefore, '未确认不落库');
  const cf = await k3.agent.confirm({ token: a4.preview.token, payload: { name: 'Example', url: 'https://example.com', description: '示例站点', tags: [] } });
  assert.ok(cf.ok, '确认执行');
  assert.equal(k3.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total, navBefore + 1, '确认后落库');
  assert.equal((await k3.agent.confirm({ token: a4.preview.token })).ok, false, '确认令牌一次性');
  const a5 = await k3.agent.chat({ message: '量子纠缠怎么计算', useLLM: false });
  assert.ok(a5.suggestCreate && a5.reply === E.MESSAGES.AGENT_NO_MODULE, '未匹配兜底提示');
  const a6 = await k3.agent.chat({ message: '我想记录待办事项', useLLM: false });
  assert.equal(a6.preview.kind, 'create-module');
  const a6c = await k3.agent.confirm({ token: a6.preview.token });
  assert.ok(a6c.ok && a6c.moduleAdded && a6c.moduleAdded.metadata.id, '对话里创建模块');
  const cfg = k3.agent.setConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini', temperature: 0.5, maxTokens: 512 });
  assert.ok(cfg.describe.configured && cfg.describe.model === 'gpt-4o-mini', '外部 API 配置');
  const cfg2 = k3.agent.setConfig({ provider: 'ollama', serviceUrl: 'http://127.0.0.1:11434', model: 'qwen2.5' });
  assert.ok(cfg2.describe.configured, '本地模型配置');
  ok('Agent：中文口语意图 / 跨模块查询 / 预览确认闭环 / 兜底 / 模型接入配置');

  // ---- 7. 统一数据访问层与 RPC ----
  const dl = await WBCore.RPC.handle(k3, 'datalayer.queryMany', { params: { limit: 5 } });
  assert.ok(dl.success && Object.keys(dl.data.results).length >= 5, '跨模块查询');
  const search = await WBCore.RPC.handle(k3, 'datalayer.searchAll', { search: 'MDN' });
  assert.ok(search.success && search.data.total >= 1, '全局检索');
  const digest = await WBCore.RPC.handle(k3, 'registry.digest', {});
  assert.ok(digest.data.modules.length >= 5 && digest.data.schemas.ledger.fields.length === 5, '模块能力摘要');
  assert.equal((await WBCore.RPC.handle(k3, 'no.such.method', {})).error.code, 'UNKNOWN_METHOD');
  ok('统一数据访问层 / RPC 方法表 / 能力摘要');

  // ---- 8. 持久化恢复（Fs 适配器） ----
  const dir = path.join(tmp, 'modules');
  const k4 = createKernel({ adapter: new WBCore.Storage.FsAdapter(dir), seedSamples: true });
  k4.registry.invoke('life', 'mutate', { action: 'create', payload: { title: '持久化事件', location: '家', participants: [], description: 'x', tags: [] } }, { actor: 'user' });
  k4.generator.generate('新建一个读书记录模块');
  const k5 = createKernel({ adapter: new WBCore.Storage.FsAdapter(dir), seedSamples: true });
  assert.equal(k5.registry.describeAll().total, 6, '自定义模块重启后恢复');
  assert.ok(k5.registry.invoke('life', 'query', { search: '持久化事件' }, { actor: 'user' }).data.total === 1, '记录重启后恢复');
  ok('数据持久化：模块注册表与业务数据重启可恢复');

  // ---- 9. Workbench 集成与旧项目适配器 ----
  const wb = new Workbench({ dataFile: path.join(tmp, 'data', 'workbench.json') });
  const list = await wb.rpc('registry.list');
  assert.ok(list.success && list.data.total === 5, 'Workbench.rpc 可用');
  const pj = await wb.rpc('module.query', { moduleId: 'projects', params: {} });
  assert.ok(pj.success && Array.isArray(pj.data.items), '旧项目能力接入统一接口');
  const schemaR = await wb.rpc('module.schema', { moduleId: 'projects' });
  assert.ok(schemaR.success && schemaR.data.fields.some((f) => f.key === 'command'), '项目模块 schema');
  wb.shutdown();
  ok('Workbench 集成：统一 RPC / 旧项目零迁移适配');

  // ---- 10. 浏览器同构（不用 require，按 <script> 顺序加载） ----
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON, URL,
    crypto: require('node:crypto').webcrypto,
  };
  sandbox.globalThis = sandbox; sandbox.window = sandbox;
  vm.createContext(sandbox);
  const order = ['errors', 'util', 'schema', 'storage', 'base',
    'defs/navigation', 'defs/ledger', 'defs/life', 'defs/agent', 'defs/projects',
    'registry', 'datalayer', 'intent', 'modulegen', 'llm', 'agent', 'rpc', 'index'];
  for (const f of order) {
    const p = path.join(__dirname, '..', 'core', 'modules', f + '.js');
    vm.runInContext(fs.readFileSync(p, 'utf8'), sandbox, { filename: p });
  }
  assert.equal(typeof sandbox.WBCore.createKernel, 'function', 'UMD 装配');
  const k6 = sandbox.WBCore.createKernel({ adapter: new sandbox.WBCore.Storage.MemoryAdapter(), seedSamples: true });
  assert.equal(k6.manifest.total, 5);
  const a7 = await sandbox.WBCore.RPC.handle(k6, 'agent.chat', { message: '今天做了什么', useLLM: false });
  assert.ok(a7.success && a7.data.reply.includes('晨跑'), '浏览器内核与 Node 行为一致');
  ok('三端同构：UMD 脚本在浏览器式环境加载并跑通完整链路');

  // ---- 11. 数据目录：项目根 data/，旧 C 盘位置复制迁移 ----
  const paths = require('../core/paths');
  const projectRoot = path.resolve(__dirname, '..');
  const savedDir = process.env.WORKBENCH_DATA_DIR;
  delete process.env.WORKBENCH_DATA_DIR;
  assert.equal(paths.defaultDataFile(), path.join(projectRoot, 'data', 'workbench.json'), '默认数据文件在项目根 data/');
  assert.equal(paths.defaultModulesDir(), path.join(projectRoot, 'data', 'modules'), '模块目录在项目根 data/modules/');
  assert.ok(!paths.defaultDataFile().toLowerCase().startsWith(os.homedir().toLowerCase()), '不在 C 盘用户主目录');

  const newDir = path.join(tmp, 'migrated', 'data');
  const legacy = path.join(tmp, 'legacy-home', 'workbench.json');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const legacyPayload = { version: 1, projects: [{ id: 'p1', name: '迁移项目' }], categories: [], settings: {} };
  fs.writeFileSync(legacy, JSON.stringify(legacyPayload));
  process.env.WORKBENCH_DATA_DIR = newDir;
  const resolved = paths.resolveDataFile([legacy]);
  assert.equal(resolved, path.join(newDir, 'workbench.json'), '解析到新数据目录');
  assert.deepEqual(JSON.parse(fs.readFileSync(resolved, 'utf8')).projects, legacyPayload.projects, '旧数据完整迁移');
  assert.ok(fs.existsSync(legacy), '迁移保留源文件作为备份');
  fs.writeFileSync(resolved, JSON.stringify({ version: 2, projects: [], categories: [], settings: {} }));
  paths.resolveDataFile([legacy]);
  assert.equal(JSON.parse(fs.readFileSync(resolved, 'utf8')).version, 2, '目标已存在时不覆盖');
  const wb2 = new Workbench();
  assert.equal(wb2.dataFile, path.join(newDir, 'workbench.json'), 'Workbench 使用新数据文件');
  assert.equal(wb2.modulesDir, path.join(newDir, 'modules'), '模块数据跟随数据目录');
  wb2.shutdown();
  if (savedDir === undefined) delete process.env.WORKBENCH_DATA_DIR;
  else process.env.WORKBENCH_DATA_DIR = savedDir;
  ok('数据目录：默认项目根 data/ · 不写 C 盘 · 旧位置复制迁移且不覆盖不删源');

  // ---- 12. 示例数据：生产默认关闭，清空后重启不复活 ----
  const k7 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter() }); // 不传 seedSamples = 生产默认
  assert.equal(k7.registry.manifest.settings.seedSamples, false, '默认关闭示例注入');
  for (const id of ['navigation', 'ledger', 'life', 'agent']) {
    assert.equal(k7.registry.invoke(id, 'query', {}, { actor: 'user' }).data.total, 0, `${id} 默认空`);
  }
  const shared = new WBCore.Storage.MemoryAdapter();
  const k8 = createKernel({ adapter: shared, seedSamples: true });
  assert.ok(k8.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total > 0, '显式开启时有示例');
  assert.ok((await WBCore.RPC.handle(k8, 'module.clearAll', { moduleId: 'navigation' })).success, '清空全部数据');
  const k9 = createKernel({ adapter: shared });
  assert.equal(k9.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total, 0, '清空后重启不复活');
  await WBCore.RPC.handle(k9, 'module.clearAll', { moduleId: 'life' });
  const seed = await WBCore.RPC.handle(k9, 'module.seedSamples', { moduleId: 'life', force: true });
  assert.ok(seed.success && seed.data.seeded === 5, '手动加载示例');
  const rm = await WBCore.RPC.handle(k9, 'module.clearSamples', { moduleId: 'life' });
  assert.ok(rm.success && rm.data.removed === 5, '清空示例');
  const k10 = createKernel({ adapter: shared });
  assert.equal(k10.registry.invoke('life', 'query', {}, { actor: 'user' }).data.total, 0, '再次重启仍为空');
  const sw = await WBCore.RPC.handle(k9, 'registry.seedSamples', { enabled: true });
  assert.equal(sw.data.seedSamples, true, '开关可打开');
  assert.equal(k9.registry.describeAll().settings.seedSamples, true, '设置随注册表返回');
  ok('示例数据：默认关闭 · 清空后重启不复活 · 手动可加载/清空 · 开关可切换');

  console.log(`\n  模块架构测试：${passed}/${passed} 组全部通过`);
}

run().catch((err) => {
  console.error('\n  ✗ 模块架构测试失败：', err);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows 句柄延迟，忽略 */ }
});
