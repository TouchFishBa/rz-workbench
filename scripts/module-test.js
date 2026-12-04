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
  assert.equal(desc.total, 6);
  assert.equal(desc.enabled, 6);
  assert.deepEqual(desc.modules.map((m) => m.metadata.id).sort(), ['agent', 'ledger', 'life', 'memo', 'navigation', 'projects']);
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
  assert.equal(k2.registry.describeAll().total, 7);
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
  // 模块宇宙内核（agentFullAccess 默认开启）：Agent 在当前工作区 / 用户域内拥有全 CRUD，
  // 写操作由 WorkspaceGuard 沙箱 + AuditService 事务保障，不再要求确认令牌。
  // legacy 受限策略由 scripts/universe-test.js 的 agentFullAccess:false 用例覆盖。
  const noConfirm = k2.registry.invoke('ledger', 'mutate', { action: 'create', payload }, { actor: 'agent' });
  assert.ok(noConfirm.success, '模块化内核：Agent 写无需确认令牌');
  assert.ok(k2.registry.invoke('ledger', 'mutate', { action: 'create', payload }, { actor: 'agent', confirmed: true }).success, '确认后允许');
  const forbidden = k2.registry.invoke('ledger', 'mutate', { action: 'delete', payload: { id: 'x' } }, { actor: 'agent', confirmed: true });
  assert.notEqual(forbidden.error && forbidden.error.code, 'AGENT_WRITE_RESTRICTED', '模块化内核：Agent 删除动作不再被硬限制');
  k2.registry.setPermissions('ledger', { agentWrite: false });
  assert.equal(k2.registry.invoke('ledger', 'mutate', { action: 'create', payload }, { actor: 'agent', confirmed: true }).error.code, 'AGENT_WRITE_RESTRICTED', '关闭 Agent 写权限');
  k2.registry.setPermissions('ledger', { agentWrite: true });
  assert.equal(k2.registry.uninstall('navigation').error.code, 'MODULE_BUILTIN_LOCKED', '内置模块不可卸载');
  assert.ok(k2.registry.uninstall(customId, { purge: true }).success, '自定义模块可卸载');
  assert.equal(k2.registry.describeAll().total, 6);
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
  assert.equal(k5.registry.describeAll().total, 7, '自定义模块重启后恢复');
  assert.ok(k5.registry.invoke('life', 'query', { search: '持久化事件' }, { actor: 'user' }).data.total === 1, '记录重启后恢复');
  ok('数据持久化：模块注册表与业务数据重启可恢复');

  // ---- 9. Workbench 集成与旧项目适配器 ----
  const wb = new Workbench({ dataFile: path.join(tmp, 'data', 'workbench.json'), controlRoot: path.join(tmp, 'control') });
  const list = await wb.rpc('registry.list');
  assert.ok(list.success && list.data.total === 6, 'Workbench.rpc 可用');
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
  const order = ['errors', 'util', 'loglevel', 'schema', 'storage', 'base',
    'defs/navigation', 'defs/ledger', 'defs/life', 'defs/agent', 'defs/projects', 'defs/memo',
    'registry', 'datalayer', 'intent', 'modulegen', 'tools', 'reminder',
    'workspace', 'audit', 'universe', 'permission', 'agentops', 'deepseek-compaction', 'context-window', 'provider-balance', 'agent-metrics', 'prompt-context', 'ledger-category', 'llm', 'agent',
    'settings', 'uibridge', 'selfmodel', 'logstore', 'cache', 'rpc', 'index'];
  for (const f of order) {
    const p = path.join(__dirname, '..', 'core', 'modules', f + '.js');
    vm.runInContext(fs.readFileSync(p, 'utf8'), sandbox, { filename: p });
  }
  assert.equal(typeof sandbox.WBCore.createKernel, 'function', 'UMD 装配');
  const k6 = sandbox.WBCore.createKernel({ adapter: new sandbox.WBCore.Storage.MemoryAdapter(), seedSamples: true });
  assert.equal(k6.manifest.total, 6);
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
  const wb2 = new Workbench({ controlRoot: path.join(tmp, 'control') });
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

  // ---- 13. 模型即大脑：工具层 / 协议适配 / 多轮 AgentLoop ----
  const k13 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  const Tools = WBCore.Tools;
  const toolCtx = { registry: k13.registry, datalayer: k13.datalayer, generator: k13.generator };
  const toolDefs = Tools.definitions(k13.registry);
  assert.equal(toolDefs.length, 12, '12 个基础工具，包含对话原文检索');
  assert.deepEqual(toolDefs.map((d) => d.name),
    ['list_modules', 'get_schema', 'query_module', 'search_workbench', 'search_chat_history', 'propose_change', 'propose_module', 'settings', 'ui_command', 'inspect_self', 'query_logs', 'cache']);
  assert.ok(toolDefs.find((d) => d.name === 'query_module').parameters.properties.module_id.enum.includes('navigation'));
  const newMod13 = k13.generator.generate('新建一个读书记录模块');
  const defsAfter = Tools.definitions(k13.registry);
  assert.ok(defsAfter.find((d) => d.name === 'query_module').parameters.properties.module_id.enum.includes(newMod13.data.definition.metadata.id),
    '新增模块自动进入模型可调用范围');

  const rList = Tools.execute('list_modules', {}, toolCtx);
  assert.ok(rList.success && rList.data.total >= 6, 'list_modules');
  const rSchema = Tools.execute('get_schema', { module_id: 'ledger' }, toolCtx);
  assert.ok(rSchema.success && rSchema.data.schema.fields.length === 5, 'get_schema');
  const rQuery = Tools.execute('query_module', { module_id: 'navigation', params: { search: 'MDN' } }, toolCtx);
  assert.ok(rQuery.success && rQuery.data.total === 1, 'query_module 只读查询');
  const rSearch = Tools.execute('search_workbench', { query: 'MDN' }, toolCtx);
  assert.ok(rSearch.success && rSearch.data.total >= 1, 'search_workbench');
  const rWrite = Tools.execute('propose_write', { module_id: 'navigation', payload: { name: 'X', url: 'https://x.com', description: 'y', tags: [] } }, toolCtx);
  assert.ok(rWrite.success && rWrite.data.__proposal === 'write', '写工具只产出提案');
  k13.registry.setPermissions('navigation', { agentWrite: false });
  assert.equal(Tools.execute('propose_write', { module_id: 'navigation', payload: {} }, toolCtx).error.code, 'AGENT_WRITE_RESTRICTED', '工具遵守模块权限');
  k13.registry.setPermissions('navigation', { agentWrite: true });

  const oa = new WBCore.LLM.LLMClient({ provider: 'openai', apiKey: 'k', model: 'm' });
  assert.equal(oa.encodeTools(toolDefs)[0].type, 'function', 'OpenAI 工具编码');
  const oaMsg = oa.encodeMessages([
    { role: 'user', content: '查一下' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_modules', arguments: {} }] },
    { role: 'tool', callId: 'c1', name: 'list_modules', content: '{}' },
  ], 'sys');
  assert.equal(oaMsg[0].role, 'system');
  assert.equal(oaMsg[2].tool_calls[0].function.name, 'list_modules');
  assert.equal(oaMsg[3].tool_call_id, 'c1');
  assert.equal(oa.decode({ choices: [{ message: { content: 'ok', tool_calls: [{ id: 'c2', function: { name: 'query_module', arguments: '{"module_id":"life"}' } }] } }] }).toolCalls[0].arguments.module_id, 'life');

  const cl = new WBCore.LLM.LLMClient({ provider: 'claude', apiKey: 'k', model: 'm' });
  assert.ok(cl.encodeTools(toolDefs)[0].input_schema, 'Claude 工具编码');
  const clMsg = cl.encodeMessages([
    { role: 'user', content: '查一下' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_modules', arguments: {} }] },
    { role: 'tool', callId: 'c1', name: 'list_modules', content: '{}' },
  ], 'sys');
  assert.equal(clMsg[1].content[0].type, 'tool_use');
  assert.equal(clMsg[2].content[0].type, 'tool_result');
  assert.equal(cl.decode({ content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'c3', name: 'get_schema', input: { module_id: 'life' } }] }).toolCalls[0].name, 'get_schema');

  const ol = new WBCore.LLM.LLMClient({ provider: 'ollama', serviceUrl: 'http://127.0.0.1:11434', model: 'qwen2.5' });
  assert.ok(ol.isConfigured(), '本地模型无需 apiKey');
  assert.equal(ol.decode({ message: { content: '', tool_calls: [{ function: { name: 'query_module', arguments: { module_id: 'life' } } }] } }).toolCalls[0].name, 'query_module');
  assert.equal(ol.decode({ message: { content: '{"tool":"query_module","arguments":{"module_id":"life"}}' } }).toolCalls[0].name, 'query_module', '无原生工具模型的 JSON 兜底');

  const MockBrain = class {
    constructor(plan) { this.plan = plan; this.n = 0; this.config = { maxToolRounds: 6 }; }
    isConfigured() { return true; }
    describe() { return { provider: 'openai', providerLabel: 'Mock', configured: true, model: 'mock-1', toolCalling: true, maxToolRounds: 6 }; }
    async chat() { const v = this.plan[Math.min(this.n, this.plan.length - 1)]; this.n++; return v; }
  };
  k13.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'c1', name: 'list_modules', arguments: {} }] },
    { ok: true, text: '', toolCalls: [{ id: 'c2', name: 'query_module', arguments: { module_id: 'navigation', params: { search: 'MDN' } } }] },
    { ok: true, text: '查到了，MDN 是查前端文档的。', toolCalls: [] },
  ]);
  const rModel = await k13.agent.chat({ message: 'MDN 是做什么的？' });
  assert.equal(rModel.mode, 'model', '模型驱动');
  assert.equal(rModel.rounds, 3, '多轮工具循环');
  assert.deepEqual(rModel.toolTrace.map((t) => t.name), ['list_modules', 'query_module'], '工具轨迹');
  assert.ok(rModel.reply.includes('MDN') && rModel.citations.length >= 1, '模型自己组织回复');

  k13.agent.llm = new MockBrain([
    { ok: true, text: '', toolCalls: [{ id: 'c3', name: 'propose_write', arguments: { module_id: 'navigation', payload: { name: 'OpenAI', url: 'https://openai.com', description: '官网', tags: [] }, reason: '用户要收录' } }] },
  ]);
  const rWriteChat = await k13.agent.chat({ message: '把 OpenAI 官网收入导航' });
  assert.ok(rWriteChat.needsConfirm && rWriteChat.preview.changes.length > 0, '写提案中断循环等待确认');
  const before13 = k13.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total;
  const cf13 = await k13.agent.confirm({ token: rWriteChat.preview.token });
  assert.ok(cf13.ok);
  assert.equal(k13.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total, before13 + 1, '确认后才落库');

  k13.agent.llm = new MockBrain([{ ok: false, code: 'LLM_ERROR', error: '连接超时' }]);
  const rFallback = await k13.agent.chat({ message: '今天做了什么' });
  assert.equal(rFallback.mode, 'model', '失败仍如实标记为模型通道');
  assert.ok(rFallback.fallback && rFallback.notice, '失败有明确提示，不伪装成 AI');
  assert.ok(rFallback.reply.includes('连接失败') && rFallback.reply.includes('连接超时'), '直接提醒连接失败，不套离线解析');
  assert.equal(rFallback.suggestCreate, false, '失败不误导去创建模块');
  assert.equal(rFallback.preview, null, '失败不产生任何变更预览');

  const brainRpc = await WBCore.RPC.handle(k13, 'agent.brain', {});
  assert.ok(brainRpc.success && brainRpc.data.toolCount === 15, 'agent.brain（广播 15 个，文件工具默认隐藏）');
  const toolsRpc = await WBCore.RPC.handle(k13, 'agent.tools', {});
  assert.ok(toolsRpc.success && toolsRpc.data.tools.length === 15, 'agent.tools');
  ok('模型即大脑：工具层 / 三协议适配 / 多轮 AgentLoop / 写提案确认 / 失败直报');

  // ---- 14. 运行指标与模型预设（输入框工具栏的数据来源）----
  const k14 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  const uOA = WBCore.LLM.modelUsage('openai', { usage: { prompt_tokens: 100, completion_tokens: 40 } });
  assert.deepEqual([uOA.promptTokens, uOA.completionTokens, uOA.totalTokens], [100, 40, 140], 'OpenAI usage 归一化');
  const uCL = WBCore.LLM.modelUsage('claude', { usage: { input_tokens: 80, output_tokens: 25 } });
  assert.deepEqual([uCL.promptTokens, uCL.completionTokens], [80, 25], 'Claude usage 归一化');
  const uOL = WBCore.LLM.modelUsage('ollama', { prompt_eval_count: 120, eval_count: 60, eval_duration: 2e9 });
  assert.equal(uOL.generationMs, 2000, 'Ollama eval_duration 纳秒转毫秒');

  // 配置列表只由显式操作维护：setConfig 仅改当前大脑，不自动登记预设
  k14.agent.setConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' });
  assert.equal(k14.agent.profiles().list.length, 0, 'setConfig 不隐式新增配置');
  const s14a = k14.agent.saveProfile('Ollama 本地', { provider: 'ollama', serviceUrl: 'http://127.0.0.1:11434', model: 'qwen2.5' });
  const s14b = k14.agent.saveProfile('OpenAI 云', { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' });
  const id14a = s14a.list[s14a.list.length - 1].id, id14b = s14b.list[s14b.list.length - 1].id;
  const pr14 = k14.agent.profiles();
  assert.equal(pr14.list.length, 2, '显式保存两份配置');
  assert.equal(pr14.active, id14b, '当前激活最新保存的一份');
  assert.equal(k14.agent.switchProfile(id14a).describe.model, 'qwen2.5', '一键切换到本地模型');
  assert.equal(k14.agent.switchProfile('__offline__').describe.provider, 'offline', '一键切回离线');
  assert.throws(() => k14.agent.switchProfile('nope'), /未找到/, '未知预设被拒绝');
  const prRpc = await WBCore.RPC.handle(k14, 'agent.profiles', {});
  assert.ok(prRpc.success && prRpc.data.list.length === 2, 'agent.profiles RPC');
  const selRpc = await WBCore.RPC.handle(k14, 'agent.profile.select', { id: id14a });
  assert.ok(selRpc.success && selRpc.data.describe.model === 'qwen2.5', 'agent.profile.select RPC');

  // 本机回环 HTTP：Ollama 返回真实 eval_duration → AgentLoop 汇总成 tok/s
  const http14 = require('node:http');
  const srv14 = http14.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: { role: 'assistant', content: '查到了，就这么回事。' },
        prompt_eval_count: 120, eval_count: 60, eval_duration: 2e9,
      }));
    });
  });
  await new Promise((r) => srv14.listen(0, '127.0.0.1', r));
  try {
    k14.agent.setConfig({ provider: 'ollama', serviceUrl: `http://127.0.0.1:${srv14.address().port}`, model: 'qwen2.5' });
    const mr = await k14.agent.chat({ message: '测试一下' });
    assert.equal(mr.mode, 'model');
    assert.equal(mr.metrics.completionTokens, 60, '真实输出 token 数');
    assert.equal(mr.metrics.tokensPerSecond, 30, '60 tokens / 2s = 30 tok/s');
    assert.equal(mr.metrics.source, 'ollama');
  } finally { srv14.close(); }
  const off14 = await k14.agent.chat({ message: '今天做了什么', useLLM: false });
  assert.ok(!off14.metrics, '离线指令模式不伪造 tok/s');
  ok('运行指标与模型预设：三协议 usage / 真实 tok/s / 一键切换大脑 / 离线不伪造');

  // ---- 15. 弹窗回调顺序（防止「点保存没反应」回归）----
  // UI.closeModal() 会同步触发 onClose；若先关再 resolve，Promise 已被 onClose 定成 null，
  // 后面的 resolve(config) 会被忽略，界面表现为点击按钮毫无反应。
  const viewFiles = ['agent.js', 'manager.js', 'settings.js', 'generic.js', 'navigation.js', 'ledger.js', 'life.js'];
  const unsafe = viewFiles.filter((f) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', f), 'utf8');
    return /UI\.closeModal\(\);\s*resolve\(/.test(src) || /UI\.closeModal\(\);\s*finish\(/.test(src);
  });
  assert.deepEqual(unsafe, [], '弹窗必须先定住结果再关闭，不能出现 closeModal 后 resolve');
  ok('弹窗回调顺序：配置 / 创建模块等弹窗不会静默吞掉结果');

  // ---- 16. 本地模型接入地址解析（llama.cpp / LM Studio 用「本地服务地址」）----
  const RE = WBCore.LLM.resolveEndpoint;
  assert.equal(RE('llamacpp', 'https://api.openai.com/v1', 'http://127.0.0.1:8080'), 'http://127.0.0.1:8080/v1/chat/completions', '本地代理优先 serviceUrl 并补 /v1');
  assert.equal(RE('lmstudio', 'https://api.openai.com/v1', 'http://localhost:1234'), 'http://localhost:1234/v1/chat/completions', 'LM Studio 同样处理');
  assert.equal(RE('llamacpp', 'http://127.0.0.1:8080/v1', 'http://127.0.0.1:11434'), 'http://127.0.0.1:8080/v1/chat/completions', '只改 baseUrl 也能连本地');
  assert.equal(RE('ollama', '', 'http://127.0.0.1:11434'), 'http://127.0.0.1:11434/api/chat', 'Ollama 走 /api/chat');
  assert.equal(RE('openai', 'https://api.openai.com/v1', ''), 'https://api.openai.com/v1/chat/completions', 'OpenAI 默认地址不变');
  assert.equal(RE('claude', 'https://api.anthropic.com', ''), 'https://api.anthropic.com/v1/messages', 'Claude 不会拼出重复的 /v1');
  const localClient = new WBCore.LLM.LLMClient({ provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8080', model: '' });
  assert.ok(localClient.isConfigured(), '本地模型名可留空');
  assert.equal(localClient._endpoint().url, 'http://127.0.0.1:8080/v1/chat/completions');
  assert.equal(new WBCore.LLM.LLMClient({ provider: 'llamacpp' }).isConfigured(), false, '没填本地地址视为未配置');

  const http16 = require('node:http');
  const seen16 = [];
  const srv16 = http16.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw); } catch { /* ignore */ }
      seen16.push({ url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    });
  });
  await new Promise((r) => srv16.listen(0, '127.0.0.1', r));
  try {
    const c16 = new WBCore.LLM.LLMClient({ provider: 'llamacpp', serviceUrl: `http://127.0.0.1:${srv16.address().port}`, model: '', maxTokens: 8 });
    const r16 = await c16.chat({ messages: [{ role: 'user', content: 'hi' }], system: '', tools: [] });
    assert.ok(r16.ok, '本地 OpenAI 兼容请求成功');
    assert.equal(seen16[0].url, '/v1/chat/completions', '请求路径自动补 /v1');
    assert.ok(seen16[0].body.model, 'model 留空时自动补占位值');
    assert.equal(r16.metrics.completionTokens, 2, '本地服务 usage 正确解析');
  } finally { srv16.close(); }
  ok('本地模型接入：serviceUrl 生效 / 自动补 /v1 / model 可留空 / 真实 HTTP 路径正确');

  // ---- 17. 工具调用能力探测与「不把编造当真实数据」 ----
  const decOA17 = new WBCore.LLM.LLMClient({ provider: 'openai', apiKey: 'k', model: 'm' });
  const jsonCall = decOA17.decode({ choices: [{ message: { role: 'assistant', content: '{"tool":"query_module","arguments":{"module_id":"ledger"}}' } }] });
  assert.equal(jsonCall.toolCalls.length, 1, 'OpenAI 兼容端点也支持文本 JSON 工具协议');
  assert.equal(jsonCall.toolCalls[0].arguments.module_id, 'ledger');

  const http17 = require('node:http');
  const srv17 = http17.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // 模拟 llama.cpp Content-only：忽略 tools，只回自然语言（甚至编造金额）
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '今天收入 7000 元。' } }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } }));
    });
  });
  await new Promise((r) => srv17.listen(0, '127.0.0.1', r));
  try {
    const url17 = `http://127.0.0.1:${srv17.address().port}`;
    const c17 = new WBCore.LLM.LLMClient({ provider: 'llamacpp', serviceUrl: url17, model: '', maxTokens: 32 });
    const one = await c17.chat({ messages: [{ role: 'user', content: '我今天收入多少' }], system: '', tools: [{ name: 'query_module', description: 'x', parameters: { type: 'object' } }] });
    assert.equal(one.toolsIgnored, true, '模型忽略 tools 时被标记');
    assert.equal(c17.describe().toolSupport, 'none', '大脑状态标为不支持工具调用');
    assert.equal((await c17.testConnection()).toolSupport, 'none', '测试连接能探测出能力缺失');

    const k17 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
    k17.agent.setConfig({ provider: 'llamacpp', serviceUrl: url17, model: '', maxTokens: 32 });
    const ask = await k17.agent.chat({ message: '我今天收入多少' });
    assert.equal(ask.toolTrace.length, 0);
    assert.ok(ask.toolWarning && ask.toolWarning.includes('没有调用'), '数据查询被明确标注不是真实数据');
    const small = await k17.agent.chat({ message: '你叫什么名字' });
    assert.ok(!small.toolWarning, '闲聊不受影响');
  } finally { srv17.close(); }
  ok('工具能力探测：忽略 tools 的模型不伪装成查过数据 / 文本 JSON 协议 / 闲聊不打扰');

  // ---- 17b. 上下文超窗：压缩早期消息后只重试一次 ----
  const http17b = require('node:http');
  let alwaysOverflow = false;
  const srv17b = http17b.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (alwaysOverflow || (body.includes('HISTMARK') && !body.includes('compaction engine'))) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: 'request (9105 tokens) exceeds the available context size (8192 tokens), try increasing it', type: 'exceed_context_size_error', n_prompt_tokens: 9105, n_ctx: 8192 } }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '精简后回答' } }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } }));
      }
    });
  });
  await new Promise((r) => srv17b.listen(0, '127.0.0.1', r));
  try {
    const url17b = `http://127.0.0.1:${srv17b.address().port}`;
    const k17b = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false });
    k17b.agent.setConfig({ provider: 'llamacpp', serviceUrl: url17b, model: '', maxTokens: 32 });
    const conn = await k17b.agent.testBrain();
    assert.ok(conn.ok, '小 prompt 测试连接成功（模型其实连通）');
    for (const [index, row] of [
      { role: 'user', content: 'HISTMARK'.repeat(80) }, { role: 'assistant', content: '旧回复'.repeat(30) },
      { role: 'user', content: '最近的问题' }, { role: 'assistant', content: '最近的回复' },
    ].entries()) k17b.registry.invoke('agent', 'mutate', { action: 'create', payload: { ...row, occurredAt: index + 1 } }, { actor: 'system' });
    const ov = await k17b.agent.chat({ message: '删除 随手备忘 模块', history: [{ role: 'user', content: 'HISTMARK'.repeat(40) }, { role: 'assistant', content: 'HISTMARK'.repeat(40) }] });
    assert.equal(ov.fallback, null, ov.reply);
    assert.equal(ov.reply, '精简后回答', '超窗自动压缩后重试成功');
    assert.ok(ov.metrics.compaction.after < ov.metrics.compaction.before, '报告压缩前后');
    assert.ok(k17b.agent.history().some(row => row.content.includes('HISTMARK')), '原始历史保留');
    alwaysOverflow = true;
    const ov2 = await k17b.agent.chat({ message: 'hi', history: [{ role: 'user', content: 'HISTMARK' }] });
    assert.ok(ov2.fallback && ov2.reply.includes('上下文窗口不足'), '仍超窗报窗口不足');
    assert.ok(ov2.reply.includes('8192') && !ov2.reply.includes('连接失败'), '给出窗口数值且不误报连接失败');
    assert.ok(k17b.adapter.get('agent_context_checkpoint'));
    assert.equal(k17b.agent.rollbackTo(ov.ckptId).success, true);
    assert.equal(k17b.adapter.get('agent_context_checkpoint'), null, '回撤废弃摘要');
    k17b.destroy();
  } finally { srv17b.close(); }
  ok('上下文超窗：真实 400 归一 / 小 prompt 连通 / 压缩旧历史后重试');

  // ---- 18. 助理身份与多套模型配置 ----
  const k18 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  assert.equal(k18.agent.identity().name, '小秘', '默认助理名');
  assert.equal(k18.agent._detectRename('你叫小爱同学'), '小爱同学', '对话改名');
  assert.equal(k18.agent._detectRename('以后叫你阿秘'), '阿秘');
  assert.equal(k18.agent._detectRename('改名叫小台'), '小台');
  assert.equal(k18.agent._detectRename('你叫什么名字'), null, '问名字不是改名');
  assert.equal(k18.agent._detectRename('今天花了多少钱'), null, '普通问句不误判');
  // 用户实测：「你名字改成小爱同学」旧正则一个分支都不沾，模型只能嘴上答应
  assert.equal(k18.agent._detectRename('你名字改成小爱同学'), '小爱同学', '「名字改成」句式命中');
  assert.equal(k18.agent._detectRename('把名字改成小台'), '小台', '「把名字改成」句式命中');
  assert.equal(k18.agent._detectRename('名字设为阿秘'), '阿秘', '「名字设为」句式命中');
  assert.equal(k18.agent._detectRename('你叫什么'), null, '问句仍被排除');
  assert.equal(k18.agent._detectRename('把 个人网站导航模块改成 爱分享'), null, '模块改名不误判成助理改名');
  assert.equal(k18.agent.setIdentity({ name: '小台', avatar: '台', avatarColor: 'c4' }).avatarColor, 'c4');
  const rn18 = await k18.agent.chat({ message: '你叫小爱同学', useLLM: false });
  assert.ok(rn18.identityUpdated && rn18.identityUpdated.name === '小爱同学', '对话改名返回身份');
  assert.ok(rn18.reply.includes('小爱同学'));
  assert.equal(k18.agent.identity().name, '小爱同学', '名字持久化');
  const rn18b = await k18.agent.chat({ message: '你名字改成小爱同学', useLLM: false });
  assert.ok(rn18b.identityUpdated && rn18b.identityUpdated.name === '小爱同学', '自然语言改名真的落盘，不是口头答应');
  assert.equal((await WBCore.RPC.handle(k18, 'agent.identity', {})).data.name, '小爱同学', '设置页读到同一个新名字');

  k18.agent.saveProfile('本地模型', { provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8080', model: '' });
  const pr18 = k18.agent.profiles();
  assert.equal(pr18.list.length, 1, '模型名留空也能保存配置');
  assert.ok(pr18.list[0].endpoint.includes('/v1/chat/completions'), '配置记录实际端点');
  const saved18 = k18.agent.saveProfile('本地备用');
  assert.equal(saved18.list.length, 2, '另存当前配置');
  assert.equal(saved18.active, saved18.list[1].id);
  const firstId18 = saved18.list[0].id, secondId18 = saved18.list[1].id;
  assert.equal(k18.agent.switchProfile(firstId18).describe.provider, 'llamacpp', '开关切回第一套');
  assert.equal(k18.agent.profiles().active, firstId18, '切换后 active 保持用户点选项');
  assert.equal(k18.agent.removeProfile(secondId18).list.length, 1, '删除配置');

  const idRpc = await WBCore.RPC.handle(k18, 'agent.identity', {});
  assert.equal(idRpc.data.name, '小爱同学', 'agent.identity RPC');
  const setRpc = await WBCore.RPC.handle(k18, 'agent.identity.set', { identity: { name: '阿秘' } });
  assert.equal(setRpc.data.name, '阿秘', 'agent.identity.set RPC');
  const svRpc = await WBCore.RPC.handle(k18, 'agent.profile.save', { name: '测试配置' });
  assert.ok(svRpc.success && svRpc.data.list.length === 2, 'agent.profile.save RPC');
  const rmRpc = await WBCore.RPC.handle(k18, 'agent.profile.remove', { id: svRpc.data.list[1].id });
  assert.ok(rmRpc.success && rmRpc.data.list.length === 1, 'agent.profile.remove RPC');

  // 旧版只存单份 agent_config：构造新内核时应自动迁移成一份可切换配置
  const dir18 = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-identity-'));
  try {
    const fsAdapter = new WBCore.Storage.FsAdapter(dir18);
    WBCore.Storage.writeJson(fsAdapter, 'agent_config', { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o-mini' });
    const k18b = createKernel({ adapter: fsAdapter, seedSamples: true });
    assert.equal(k18b.agent.profiles().list.length, 1, '旧单配置自动迁移为预设');
  } finally { fs.rmSync(dir18, { recursive: true, force: true }); }
  ok('助理身份与多套配置：对话改名 / 头像 / 自动迁移 / 另存·切换·删除 / RPC');

  // ---- 19. 图片头像 / 写入权限 / 配置编辑 / 自选数据目录 ----
  const k19 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  const pic19 = 'data:image/jpeg;base64,QUJD';
  assert.equal(k19.agent.setIdentity({ avatarData: pic19 }).avatarData, pic19, '可保存上传的头像');
  assert.equal(k19.agent.setIdentity({ avatarData: '' }).avatarData, '', '可清除图片回到文字头像');
  assert.equal(k19.agent.setIdentity({ avatarData: 'javascript:alert(1)' }).avatarData, '', '非图片数据被拒绝');

  // 配置编辑：密钥掩码不被写回
  k19.agent.saveProfile('GPT', { provider: 'openai', apiKey: 'sk-abcdefgh', model: 'gpt-4o-mini' });
  const pid19 = k19.agent.profiles().list[0].id;
  const editable = k19.agent.getProfile(pid19);
  assert.ok(editable.config.apiKey.includes('••••••'), '编辑时密钥掩码');
  k19.agent.updateProfile(pid19, Object.assign({}, editable.config, { model: 'gpt-4o' }));
  assert.equal(k19.agent.getProfile(pid19).config.model, 'gpt-4o', '编辑写回预设');
  assert.equal(k19.agent.brain().model, 'gpt-4o', '正在使用的配置立即生效');
  assert.equal(k19.agent.profiles().active, pid19, '编辑不新建预设');
  const rawCfg = k19.agent._profiles().list[0].config;
  assert.equal(rawCfg.apiKey, 'sk-abcdefgh', '原密钥未被掩码覆盖');

  // 写入权限：默认需确认，切到 auto 后模型提案直接落库
  const WriteBrain = class {
    constructor() { this.config = { maxToolRounds: 6 }; }
    isConfigured() { return true; }
    describe() { return { provider: 'openai', providerLabel: 'Mock', configured: true, model: 'mock', toolCalling: true, maxToolRounds: 6, toolSupport: 'supported' }; }
    async chat() {
      return { ok: true, text: '', toolsIgnored: false, metrics: null, toolCalls: [{ id: 'w19', name: 'propose_write', arguments: {
        module_id: 'navigation', payload: { name: '自动写入', url: 'https://auto.example', description: '测试', tags: [] }, reason: '测试',
      } }] };
    }
  };
  k19.agent.llm = new WriteBrain();
  assert.equal(k19.agent.writeMode(), 'confirm');
  const count19 = () => k19.registry.invoke('navigation', 'query', {}, { actor: 'user' }).data.total;
  const before19 = count19();
  const needConfirm = await k19.agent.chat({ message: '把 https://auto.example 收入导航' });
  assert.ok(needConfirm.needsConfirm && needConfirm.preview, '默认模式给出变更预览');
  assert.equal(count19(), before19, '未确认不落库');
  await WBCore.RPC.handle(k19, 'agent.writeMode.set', { mode: 'auto' });
  const autoWrite = await k19.agent.chat({ message: '把 https://auto.example 收入导航' });
  assert.equal(autoWrite.autoApplied, true, '自动模式直接写入');
  assert.ok(!autoWrite.needsConfirm, '自动模式不再弹确认卡');
  assert.equal(count19(), before19 + 1, '数据确实落库');
  // 离线指令兜底也遵守同一权限
  const k19off = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: true });
  k19off.agent.setWriteMode('auto');
  const offBefore = k19off.registry.invoke('ledger', 'query', {}, { actor: 'user' }).data.total;
  const offAuto = await k19off.agent.chat({ message: '记一笔午饭 35 元', useLLM: false });
  assert.equal(offAuto.autoApplied, true, '离线模式也自动写入');
  assert.ok(!offAuto.needsConfirm, '离线模式不再弹确认卡');
  assert.equal(k19off.registry.invoke('ledger', 'query', {}, { actor: 'user' }).data.total, offBefore + 1);

  // 自选数据目录：只复制不删除，指针文件在测试后恢复
  const cfgFile19 = path.join(__dirname, '..', 'workbench.path.json');
  const backup19 = fs.existsSync(cfgFile19) ? fs.readFileSync(cfgFile19, 'utf8') : null;
  const tmp19 = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-datadir-'));
  try {
    const oldDir = path.join(tmp19, 'data');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'workbench.json'), JSON.stringify({ version: 1, projects: [], categories: [], settings: {} }));
    const controlRoot19 = path.join(tmp19, 'control');
    const wb19 = new Workbench({ dataFile: path.join(oldDir, 'workbench.json'), modulesDir: path.join(oldDir, 'modules'), controlRoot: controlRoot19 });
    const info19 = await wb19.rpc('system.dataDir');
    assert.equal(info19.data.supported, true, 'Node 宿主暴露数据目录能力');
    assert.equal(info19.data.currentDir, oldDir);
    assert.ok(wb19.kernel.settings.set('agent.devMode', true).success);
    wb19.kernel.agent.setWriteMode('auto');
    const checkpoint19 = wb19.kernel.checkpoint.capture('before directory change');
    const target19 = path.join(tmp19, 'newdata');
    const set19 = await wb19.rpc('system.dataDir.set', { dir: target19 });
    assert.ok(set19.data.copied >= 1, '已有数据复制到新目录');
    assert.ok(fs.existsSync(path.join(target19, 'workbench.json')), '新目录含数据文件');
    assert.ok(fs.existsSync(path.join(oldDir, 'workbench.json')), '旧目录保留为备份');
    assert.equal(set19.data.pending, true, '提示重启后生效');
    const moved19 = new Workbench({ dataFile: path.join(target19, 'workbench.json'), controlRoot: controlRoot19 });
    try {
      assert.equal(moved19.kernel.settings.get('agent.devMode').data.value, true);
      assert.equal(moved19.kernel.agent.writeMode(), 'auto');
      assert.equal(moved19.kernel.checkpoint.list()[0].id, checkpoint19);
      assert.equal(moved19.kernel.audit.verifyChain().success, true);
    } finally { await moved19.shutdown(); }
    const existing19 = path.join(tmp19, 'existing');
    fs.mkdirSync(existing19);
    fs.writeFileSync(path.join(existing19, 'workbench.json'), JSON.stringify({ version: 1, projects: [], categories: [], settings: {} }));
    assert.ok((await wb19.rpc('system.dataDir.set', { dir: existing19 })).success);
    const existingHost19 = new Workbench({ dataFile: path.join(existing19, 'workbench.json'), controlRoot: controlRoot19 });
    try {
      assert.equal(existingHost19.kernel.settings.get('agent.devMode').data.value, false, '已有数据目录沿用自己的授权');
      assert.equal(existingHost19.kernel.agent.writeMode(), 'confirm');
      assert.deepEqual(existingHost19.kernel.checkpoint.list(), []);
    } finally { await existingHost19.shutdown(); }
    await wb19.shutdown();
  } finally {
    if (backup19 !== null) fs.writeFileSync(cfgFile19, backup19, 'utf8');
    else if (fs.existsSync(cfgFile19)) fs.unlinkSync(cfgFile19);
    fs.rmSync(tmp19, { recursive: true, force: true });
  }
  ok('图片头像 / 写入权限双模式 / 配置编辑保留密钥 / 自选数据目录只复制不删');

  // ---- 20. 新建配置 / 一句话多笔 / 全路径自动写入 ----
  const k20 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false });
  const count20 = () => k20.registry.invoke('ledger', 'query', {}, { actor: 'user' }).data.total;
  k20.agent.setWriteMode('auto');
  const multi = await k20.agent.chat({ message: '买菜花了99，打车20', useLLM: false });
  assert.equal(multi.autoAppliedCount, 2, '一句话两笔一次写入 2 条');
  assert.equal(multi.needsConfirm, false, '自动模式不弹确认');
  assert.equal(count20(), 2);

  // 模型调用失败：直接提醒，不静默套离线解析偷偷写数据
  k20.agent.llm = {
    config: { maxToolRounds: 6 }, isConfigured: () => true,
    describe: () => ({ provider: 'openai', providerLabel: 'Mock', configured: true, model: 'm', toolCalling: true, maxToolRounds: 6, toolSupport: 'supported' }),
    async chat() { return { ok: false, code: 'LLM_ERROR', error: 'fetch failed' }; },
  };
  const fallback = await k20.agent.chat({ message: '记一笔晚饭 20 元' });
  assert.ok(fallback.fallback && fallback.notice, '失败有明确提示');
  assert.ok(!fallback.autoApplied, '失败路径不写数据');
  assert.equal(fallback.needsConfirm, false, '失败路径不弹确认卡');
  assert.equal(count20(), 2, '连接失败不落库');

  // 模型一次返回两个写提案：自动模式逐条落库，确认模式合并成一张多组预览卡
  k20.agent.llm = {
    config: { maxToolRounds: 6 }, isConfigured: () => true,
    describe: () => ({ provider: 'openai', providerLabel: 'Mock', configured: true, model: 'm', toolCalling: true, maxToolRounds: 6, toolSupport: 'supported' }),
    async chat() {
      const mk = (id, amount, category, note) => ({ id, name: 'propose_write', arguments: { module_id: 'ledger', payload: { amount, type: 'expense', category, note }, reason: 'x' } });
      return { ok: true, text: '', toolsIgnored: false, metrics: null, toolCalls: [mk('a', 11, '餐饮', 'A'), mk('b', 22, '交通', 'B')] };
    },
  };
  const twoAuto = await k20.agent.chat({ message: '记两笔' });
  assert.equal(twoAuto.autoAppliedCount, 2, '两个提案都自动写入');
  assert.equal(count20(), 4);
  await WBCore.RPC.handle(k20, 'agent.writeMode.set', { mode: 'confirm' });
  const twoConfirm = await k20.agent.chat({ message: '记两笔' });
  assert.ok(twoConfirm.needsConfirm && twoConfirm.preview.batches.length === 2, '确认模式合并为 2 组预览');
  assert.ok(twoConfirm.preview.title.includes('2 条'), '标题显示条数');
  const batchDone = await k20.agent.confirm({ token: twoConfirm.preview.token });
  assert.ok(batchDone.ok && batchDone.data.count === 2, '一次确认写入 2 条');

  // 「配置模型」新建：不覆盖已有同名配置，生成独立 id 并立即启用
  const k20b = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false });
  k20b.agent.setConfig({ provider: 'openai', apiKey: 'k1', model: 'm1' });
  const before20 = k20b.agent.profiles().list.length;
  const created20 = k20b.agent.saveProfile('新配置', { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k2', model: 'm2' });
  assert.equal(created20.list.length, before20 + 1, '新建配置新增一项');
  assert.ok(created20.list.some((x) => x.id.startsWith('custom_')), '新配置有独立 id');
  assert.equal(k20b.agent.brain().model, 'm2', '新配置立即启用');
  ok('新建配置 / 一句话多笔 / 失败不写库 / 多提案路径均遵守自动写入');

  // ---- 21. 日志按内容判级 / 启动项目不整页刷新、不置顶 ----
  const LL = require('../renderer/log-level.js');
  const llamaLines = [
    '0.45.628.145 I slot print_timing: id 0 | task 134 | prompt eval time = 93.35 ms / 269 tokens',
    '0.45.628.150 I slot print_timing: id 0 | task 134 | eval time = 326.04 ms / 48 tokens',
    '0.45.628.152 I slot print_timing: id 0 | task 134 | total time = 419.48 ms / 309 tokens',
    '0.45.628.152 I slot print_timing: id 0 | task 134 | graphs reused = 168 / 168',
    '0.45.628.174 I slot release: id 0 | task 134 | stop processing: n_tokens = 308, truncated = 0',
  ];
  for (const text of llamaLines) {
    assert.equal(LL.levelOf({ stream: 'stderr', text }), 'info', `llama.cpp 正常计时日志不是错误：${text.slice(0, 30)}`);
  }
  assert.equal(LL.levelOf({ stream: 'stderr', text: 'INFO:     127.0.0.1 - "GET /health" 200 OK' }), 'info', 'stderr 里的 INFO 是正常输出');
  assert.equal(LL.levelOf({ stream: 'stderr', text: 'WARN  deprecated config option' }), 'warn', '警告单独标 WRN');
  assert.equal(LL.levelOf({ stream: 'stderr', text: 'npm ERR! missing script: dev' }), 'error', '真报错仍标 ERR');
  assert.equal(LL.levelOf({ stream: 'stderr', text: 'ModuleNotFoundError: No module named PIL' }), 'error', '异常类型仍标 ERR');
  assert.equal(LL.levelOf({ stream: 'stdout', text: '0 errors, 0 warnings' }), 'info', '统计行不误判');
  assert.equal(LL.levelOf({ stream: 'system', text: '$ npm run dev' }), 'sys', '系统消息保留 SYS');
  assert.equal(LL.levelOf({ stream: 'system', text: '⚠ 进程已退出（code=1）' }), 'error', '失败退出提示标 ERR');
  const tb = [
    { stream: 'stderr', text: 'Traceback (most recent call last):' },
    { stream: 'stderr', text: '  File "cli.py", line 12, in <module>' },
    { stream: 'stderr', text: '    from PIL import Image' },
    { stream: 'stderr', text: "ModuleNotFoundError: No module named 'PIL'" },
    { stream: 'stderr', text: '0.45.628.174 I slot print_timing: total time = 419 ms' },
  ];
  LL.decorate(tb);
  assert.deepEqual(tb.map((x) => x.level), ['error', 'error', 'error', 'error', 'info'], 'traceback 整段标红，后续 INFO 不串色');
  assert.equal(LL.TAGS.error, 'ERR');

  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const shellSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'legacy.html'), 'utf8');
  assert.ok(!/line\.stream === 'stderr' \? 'ERR'/.test(appSrc), '不再按流一刀切标 ERR');
  assert.ok(/applySnapshot\(payload\)/.test(appSrc), 'change 事件走增量补丁而不是整页 render');
  assert.ok(/rebuildProjectsSeamlessly/.test(appSrc), '必须重建卡片时保住滚动与焦点');
  assert.ok(/body\.querySelector\('iframe\.legacy-frame'\)/.test(shellSrc), 'legacy iframe 复用、不重建');
  assert.ok(/mod\.metadata\.ui === 'legacy'/.test(shellSrc), '后端 change 不触发 iframe 重建');
  assert.ok(/if \(next === state\.view\)/.test(shellSrc), '点击当前导航不强制置顶');
  assert.ok(!/\[data-stream="stderr"\]/.test(cssSrc), '样式不再按 stderr 上红');
  assert.ok(htmlSrc.includes('log-level.js') && htmlSrc.includes('data-stream="problem"'), '页面加载判级模块、页签按级别筛选');
  ok('日志按内容判级 / 启动不整页刷新、滚动不置顶');

  // ---- 22. 编辑=更新 / 删除不复活 / 草稿测试零副作用 ----
  const k22 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false });
  const s22 = k22.agent.saveProfile('Qwen-9b', { provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8080', model: 'Qwen-9b' });
  const id22 = s22.list[0].id;
  // 编辑弹窗里点「测试连接」：用临时客户端测草稿，不落盘、不新增、不改当前大脑
  const t22 = await WBCore.RPC.handle(k22, 'agent.testConfig', { config: { provider: 'offline', model: 'draft' } });
  assert.equal(t22.success, true, 'agent.testConfig RPC 可用');
  assert.equal(t22.data.ok, false, '草稿为离线时明确返回不可用');
  assert.equal(k22.agent.profiles().list.length, 1, '测试草稿不新增配置');
  assert.equal(k22.agent.brain().model, 'Qwen-9b', '测试草稿不改变当前大脑');
  // 编辑：只更新这一份，数量与 id 不变，名称/端点同步
  const u22 = k22.agent.updateProfile(id22, Object.assign({}, k22.agent.getProfile(id22).config, { model: 'Qwen-9b123' }));
  assert.equal(u22.list.length, 1, '编辑不新增配置');
  assert.equal(u22.list[0].id, id22, '编辑保持同一份 id');
  assert.equal(u22.list[0].name, 'Qwen-9b123', '名称随模型更新');
  assert.equal(k22.agent.brain().model, 'Qwen-9b123', '正在使用的配置立即生效');
  // 切换配置不再追加重复项
  k22.agent.saveProfile('备用', { provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8081', model: 'B' });
  const n22 = k22.agent.profiles().list.length;
  k22.agent.switchProfile(id22);
  assert.equal(k22.agent.profiles().list.length, n22, '切换配置不新增');
  // 删除后再切换，删掉的那份不会复活
  const del22 = k22.agent.profiles().list.find((x) => x.id !== id22).id;
  k22.agent.removeProfile(del22);
  k22.agent.switchProfile(id22);
  assert.ok(!k22.agent.profiles().list.some((x) => x.id === del22), '删除的配置不会复活');
  // 删掉正在使用的那份：实时大脑回到离线，列表为空且不会被重新迁移出来
  k22.agent.removeProfile(id22);
  assert.equal(k22.agent.profiles().list.length, 0, '列表已删空');
  assert.equal(k22.agent.brain().mode, 'offline', '删空后实时大脑回到离线');

  const dir22 = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-profiles-'));
  try {
    // 用户删空配置后重启：已有空列表文件，不能又从 agent_config 迁移出一份
    const fa = new WBCore.Storage.FsAdapter(dir22);
    WBCore.Storage.writeJson(fa, 'agent_config', { provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8080', model: 'Qwen-9b' });
    WBCore.Storage.writeJson(fa, 'agent_profiles', { active: null, list: [] });
    const k22b = createKernel({ adapter: fa, seedSamples: false });
    assert.equal(k22b.agent.profiles().list.length, 0, '删空配置后重启不会复活');

    // 旧版脏数据：内容派生 id + 参数完全相同的重复项 → 一次性规范化
    const dir22c = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-profiles-legacy-'));
    try {
      const fb = new WBCore.Storage.FsAdapter(dir22c);
      const cfgA = { provider: 'llamacpp', baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'Qwen-9b', serviceUrl: 'http://127.0.0.1:8080', temperature: 0.3, maxTokens: 1024, maxToolRounds: 6 };
      const cfgB = Object.assign({}, cfgA, { model: 'Qwen-9b123' });
      WBCore.Storage.writeJson(fb, 'agent_profiles', {
        active: 'llamacpp:Qwen-9b',
        list: [
          { id: 'openai:Qwen-9b', name: 'Qwen-9b', config: cfgA },
          { id: 'llamacpp:Qwen-9b', name: 'Qwen-9b', config: cfgB },
          { id: 'llamacpp:Qwen-9b123', name: 'Qwen-9b123', config: cfgB },
        ],
      });
      const k22c = createKernel({ adapter: fb, seedSamples: false });
      const pr22 = k22c.agent.profiles();
      assert.equal(pr22.list.length, 2, '参数完全相同的重复配置被合并');
      assert.ok(pr22.list.every((x) => x.id.startsWith('custom_')), '旧派生 id 换成稳定 id');
      assert.ok(pr22.list.some((x) => x.name === 'Qwen-9b123'), '编辑后遗留的旧名称被修复');
      assert.ok(pr22.list.some((x) => x.id === pr22.active), 'active 指向保留下来的配置');
      assert.equal(k22c.agent.profiles().list.length, 2, '规范化结果幂等');
    } finally { fs.rmSync(dir22c, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir22, { recursive: true, force: true }); }
  ok('编辑只更新不新增 / 删除不复活 / 草稿测试零副作用 / 旧配置去重');

  // ---- 23. 大脑状态缓存 / 主题化下拉 / iframe 无感状态刷新 ----
  const k23 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false });
  let probes23 = 0;
  k23.agent.llm = {
    config: { maxToolRounds: 6 },
    isConfigured: () => true,
    getConfig: () => ({ provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8080', model: 'm', maxTokens: 64 }),
    describe: () => ({ provider: 'llamacpp', providerLabel: 'Mock', configured: true, model: 'm', toolCalling: true, maxToolRounds: 6, toolSupport: 'supported' }),
    async testConnection() { probes23++; return { ok: true, endpoint: 'http://127.0.0.1:8080/v1/chat/completions', toolSupport: 'supported' }; },
    setConfig(p) { this.config = Object.assign({}, this.config, p); return this.config; },
  };
  const st1 = await WBCore.RPC.handle(k23, 'agent.brainStatus', {});
  const st2 = await WBCore.RPC.handle(k23, 'agent.brainStatus', {});
  assert.ok(st1.success && st1.data.ok && st2.success, 'agent.brainStatus RPC 可用');
  assert.equal(probes23, 1, '30 秒内同配置复用状态缓存，设置页与输入框不重复发请求');
  const force = await WBCore.RPC.handle(k23, 'agent.testBrain', {});
  assert.ok(force.success && probes23 === 2, '显式测试连接强制刷新并更新缓存');

  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'ui-core.js'), 'utf8');
  const agentSrc23 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'agent.js'), 'utf8');
  const shellSrc23 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
  const appSrc23 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const cssSrc23 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.css'), 'utf8');
  assert.ok(/function selectMenu\(/.test(uiSrc) && /selectMenu, closeSelectMenus/.test(uiSrc), '主题化下拉组件已导出');
  assert.ok(/UI\.selectMenu\(/.test(agentSrc23), '输入框改用自定义下拉');
  assert.ok(!/<select[^>]*id="brainSelect"|<select[^>]*id="writeModeSelect"/.test(agentSrc23), '不再有原生蓝色下拉');
  assert.ok(/agent\.brainStatus/.test(agentSrc23) && /compose-status/.test(agentSrc23), '输入框读取并显示真实连接状态');
  assert.ok(/profileOptions\(profiles, brain, cloudMode\)/.test(agentSrc23) && /activeHit \? activeHit\.id/.test(agentSrc23), '下拉读取已保存配置与 active');
  assert.ok(/\.wb-select-menu/.test(cssSrc23) && /\.wb-select-option\[aria-selected/.test(cssSrc23), '下拉有主题化菜单样式');
  assert.ok(/forwardLegacyEvent/.test(shellSrc23) && /postMessage\(\{ __wbEvent: evt \}/.test(shellSrc23), '外壳把后端事件转发进 iframe');
  assert.ok(/__wbEvent/.test(appSrc23) && /refreshSnapshotSilently/.test(appSrc23), '内嵌页走转发通道并静默重取快照');
  ok('大脑状态缓存 / 主题化下拉 / iframe 无感状态刷新');

  // ---- 24. 时间解析 / 建模块意图 / 动态状态 / 到点提醒 / 多模态 / 前端交互 ----
  const k24 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false });
  const now24 = new Date(2026, 10, 9, 12, 0, 0).getTime();   // 2026-11-09 12:00 本机时间
  const p9 = WBCore.Util.parseDateTime('明天早上9点开会', now24);
  assert.ok(p9 && new Date(p9.ts).getHours() === 9 && new Date(p9.ts).getDate() === 10, '「明天早上9点」解析成本地 09:00');
  const p15 = WBCore.Util.parseDateTime('后天下午3点提醒我去医院', now24);
  assert.ok(p15 && new Date(p15.ts).getHours() === 15 && new Date(p15.ts).getDate() === 11, '「后天下午3点」解析成 15:00');
  assert.equal(k24.intentEngine.parse('帮我加一个待办模块，有时间能提醒我，比如：明天早上9点开会', { now: now24 }).kind,
    'create-module', '「加一个待办模块」不再被当成记一条事项');
  assert.equal(k24.intentEngine.parse('我想记录待办事项', { now: now24 }).kind, 'create-module', '旧说法仍然建模块');

  const gen24 = k24.generator.generate('帮我加一个待办模块，有时间能提醒我');
  assert.ok(gen24.success, '待办模块生成成功');
  const todoId = gen24.data.definition.metadata.id;
  const todoSchema = k24.registry.get(todoId).schema;
  assert.ok(todoSchema.fields.some((f) => f.key === 'remindAt'), '待办模板带「提醒时间」');
  assert.ok(todoSchema.fields.find((f) => f.key === 'status').options.some((o) => (o.value || o) === '已过期'), '状态预置「已过期」');
  assert.equal(todoSchema.fields.find((f) => f.key === 'priority').default, '中', '优先级默认「中」');

  const w24 = k24.registry.invoke(todoId, 'mutate', { action: 'create', payload: {
    title: '测试过期事项', status: '待确认', priority: '高', dueAt: now24 - 3600000, remindAt: now24 - 3600000,
  } }, { actor: 'user' });
  assert.ok(w24.success, `新状态值不再阻断写入：${w24.error && w24.error.message}`);
  assert.ok(k24.registry.get(todoId).schema.fields.find((f) => f.key === 'status').options.some((o) => (o.value || o) === '待确认'),
    '新状态自动补进 schema');
  const sch = WBCore.Tools.execute('propose_module_schema', { module_id: todoId, field_key: 'status', add_options: ['已归档'] },
    { registry: k24.registry, datalayer: k24.datalayer, generator: k24.generator });
  assert.ok(sch.success && sch.data.__proposal === 'schema', '修改状态枚举工具产出提案');
  assert.equal(k24.intentEngine.parse('状态应该新增一个已归档', { now: now24 }).kind, 'modify-schema', '离线也能识别新增状态');

  const r24 = new WBCore.Reminder.ReminderService(k24, { emit: () => {} });
  const hits24 = r24.scan(now24);
  assert.ok(hits24.some((h) => h.title === '测试过期事项'), '到点事项被扫描到');
  assert.equal(r24.scan(now24).length, 0, '同一事项只提醒一次');
  const row24 = k24.registry.invoke(todoId, 'query', { limit: 100 }, { actor: 'system' }).data.items.find((x) => x.title === '测试过期事项');
  assert.equal(row24.status, '已过期', '过期事项自动改成「已过期」');
  const up24 = await WBCore.RPC.handle(k24, 'reminder.upcoming', { hours: 24 });
  assert.ok(up24.success && Array.isArray(up24.data.items), 'reminder.upcoming RPC 可用');

  const img24 = 'data:image/png;base64,iVBORw0KGgo=';
  const oa24 = new WBCore.LLM.LLMClient({ provider: 'openai' }).encodeMessages([{ role: 'user', content: '看看', images: [img24] }], 'sys');
  assert.ok(Array.isArray(oa24[1].content) && oa24[1].content.some((b) => b.type === 'image_url'), 'OpenAI 兼容协议带 image_url');
  const cl24 = new WBCore.LLM.LLMClient({ provider: 'claude' }).encodeMessages([{ role: 'user', content: '看看', images: [img24] }], 'sys');
  assert.ok(cl24[0].content.some((b) => b.type === 'image'), 'Claude 协议带 base64 image');
  const ol24 = new WBCore.LLM.LLMClient({ provider: 'ollama' }).encodeMessages([{ role: 'user', content: '看看', images: [img24] }], 'sys');
  assert.equal(ol24[1].images[0], 'iVBORw0KGgo=', 'Ollama 协议带纯 base64');

  const css24 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.css'), 'utf8');
  const chat24 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'agent.js'), 'utf8');
  const gen24src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'generic.js'), 'utf8');
  const set24 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'settings.js'), 'utf8');
  const core24 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'ui-core.js'), 'utf8');
  assert.ok(/user-select: text/.test(css24), '聊天文字显式允许框选复制');
  assert.ok(/addEventListener\('paste'/.test(chat24) && /pendingImages/.test(chat24), '输入框支持粘贴图片');
  assert.ok(/renderBoard/.test(gen24src) && /已过期/.test(gen24src), '按状态分栏且含已过期列');
  assert.ok(/agent\.brainStatus/.test(set24) && !/lastCheck/.test(set24), '设置页状态读同一份内核缓存');
  assert.ok(/TOAST_LIMIT/.test(core24), 'toast 有去重与数量上限');
  ok('时间解析 / 建模块意图 / 动态状态 / 到点提醒 / 图片粘贴 / 状态看板 / 连接状态与 toast');

  // ---- 25. 流式输出 / 助理改名工具 / 文本选择加固 ----
  const http25 = require('node:http');
  const seen25 = [];
  let mode25 = 'sse';
  const frame25 = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const srv25 = http25.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw); } catch { /* ignore */ }
      seen25.push(body);
      if (mode25 === 'plain') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '一次性回答' } }], usage: { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4 } }));
        return;
      }
      // 少数代理会忽略 stream 参数却仍吐 SSE，但把 content-type 标成 JSON
      res.writeHead(200, { 'Content-Type': mode25 === 'sse-as-json' ? 'application/json' : 'text/event-stream; charset=utf-8' });
      if (mode25 === 'tools') {
        const callStart = { index: 0, id: 'call_1', type: 'function', function: { name: 'query_module', arguments: '{"module_id":' } };
        const callEnd = { index: 0, function: { arguments: '"ledger"}' } };
        res.write(frame25({ choices: [{ delta: { content: '我来查一下' } }] }));
        res.write(frame25({ choices: [{ delta: { tool_calls: [callStart] } }] }));
        res.write(frame25({ choices: [{ delta: { tool_calls: [callEnd] } }] }));
        res.write(frame25({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 2, completion_tokens: 5, total_tokens: 7 } }));
        res.end('data: [DONE]\n\n');
        return;
      }
      if (mode25 === 'reasoning') {
        // Qwen3 / DeepSeek 这类推理模型：思考链走 reasoning_content，正文走 content
        res.write(frame25({ choices: [{ delta: { role: 'assistant', content: null } }] }));
        res.write(frame25({ choices: [{ delta: { reasoning_content: '用户' } }] }));
        res.write(frame25({ choices: [{ delta: { reasoning_content: '要求介绍' } }] }));
        res.write(frame25({ choices: [{ delta: { content: '我是助理。' } }] }));
        res.write(frame25({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 } }));
        res.end('data: [DONE]\n\n');
        return;
      }
      for (const piece of ['你好', '，我', '是流式', '输出。']) res.write(frame25({ choices: [{ delta: { content: piece } }] }));
      res.write(frame25({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 8, total_tokens: 11 } }));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => srv25.listen(0, '127.0.0.1', r));
  const url25 = `http://127.0.0.1:${srv25.address().port}`;
  const mk25 = () => new WBCore.LLM.LLMClient({ provider: 'llamacpp', serviceUrl: url25, model: '', maxTokens: 64 });
  try {
    const deltas25 = []; let resets25 = 0;
    const r25 = await mk25().chat({
      messages: [{ role: 'user', content: 'hi' }], system: '', tools: [],
      onDelta: (t) => deltas25.push(t), onToolCalls: () => { resets25 += 1; },
    });
    assert.ok(r25.ok, 'SSE 流式请求成功');
    assert.equal(r25.text, '你好，我是流式输出。', 'delta 拼成完整文本');
    assert.equal(deltas25.join(''), '你好，我是流式输出。', '每个分片都推给前端');
    assert.ok(deltas25.length >= 3, '确实是多次增量而非一次性返回');
    assert.equal(r25.streamed, true, '标记本次为流式');
    assert.equal(seen25[0].stream, true, '请求体带 stream:true（llama.cpp 无需任何启动参数）');
    assert.equal(r25.metrics.completionTokens, 8, 'usage 从最后一帧取到');
    assert.equal(resets25, 0, '纯文本轮不触发 reset');

    mode25 = 'tools'; deltas25.length = 0; resets25 = 0;
    const r25b = await mk25().chat({
      messages: [{ role: 'user', content: '查数据' }], system: '',
      tools: [{ name: 'query_module', description: 'x', parameters: { type: 'object' } }],
      onDelta: (t) => deltas25.push(t), onToolCalls: () => { resets25 += 1; },
    });
    assert.equal(resets25, 1, '检测到 tool_calls 时回调 reset 撤销已推文本');
    assert.equal(r25b.toolCalls.length, 1, '工具调用完整解析');
    assert.equal(r25b.toolCalls[0].name, 'query_module');
    assert.equal(r25b.toolCalls[0].arguments.module_id, 'ledger', '分片 arguments 拼成合法 JSON');
    assert.equal(deltas25.join(''), '我来查一下', '工具轮前推的半句由前端 reset 清掉');

    mode25 = 'reasoning';
    let thoughts25 = 0; const body25 = [];
    const r25e = await mk25().chat({
      messages: [{ role: 'user', content: '介绍下自己' }], system: '', tools: [],
      onDelta: (t) => body25.push(t), onReasoning: () => { thoughts25 += 1; },
    });
    assert.equal(thoughts25, 1, '推理模型的思考链只提示一次「正在思考」');
    assert.equal(r25e.reasoning, '用户要求介绍', '思考链单独保留，不混进正文');
    assert.equal(r25e.text, '我是助理。', '回答正文只取 delta.content');
    assert.equal(body25.join(''), '我是助理。', '正文增量仍完整推送给前端');

    mode25 = 'plain';
    const r25c = await mk25().chat({ messages: [{ role: 'user', content: 'hi' }], system: '', tools: [], onDelta: () => {} });
    assert.ok(r25c.ok && r25c.text === '一次性回答', '服务端不支持流式时自动降级为一次性解析');
    assert.equal(r25c.streamed, false, '降级时标记为非流式');

    mode25 = 'sse-as-json';
    const r25d = await mk25().chat({ messages: [{ role: 'user', content: 'hi' }], system: '', tools: [], onDelta: () => {} });
    assert.ok(r25d.ok && r25d.text === '你好，我是流式输出。', '代理误标 content-type 时按 SSE 整段兜底');

    // RPC 层：回调由宿主注入，事件走独立 chat-stream 通道，不触发整页刷新
    mode25 = 'sse';
    const ev25 = [];
    const k25 = createKernel({
      adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false,
      onEvent: (t, p) => { if (t === 'chat-stream') ev25.push(p); },
    });
    k25.agent.setConfig({ provider: 'llamacpp', serviceUrl: url25, model: '', maxTokens: 64 });
    const chat25 = await WBCore.RPC.handle(k25, 'agent.chat', { message: '你好', stream: true, turnId: 'turn-25' });
    assert.ok(chat25.success, '流式 RPC 仍返回完整 reply 供最终覆盖');
    assert.ok(ev25.length >= 2, 'chat-stream 增量事件被推送');
    assert.ok(ev25.every((e) => e.turnId === 'turn-25'), '事件带 turnId，多轮不串台');
    assert.ok(ev25.every((e) => ['delta', 'metrics'].includes(e.phase)), '文本轮只推文本与统计');
    assert.ok(ev25.some(e => e.phase === 'metrics' && e.metrics?.estimated && e.metrics?.contextTokens > 0));
    assert.equal(chat25.data.metrics.completionTokens, 8, '最终使用供应商用量');
    let ev25b = 0;
    const k25b = createKernel({
      adapter: new WBCore.Storage.MemoryAdapter(), seedSamples: false,
      onEvent: (t) => { if (t === 'chat-stream') ev25b += 1; },
    });
    k25b.agent.setConfig({ provider: 'llamacpp', serviceUrl: url25, model: '', maxTokens: 64 });
    await WBCore.RPC.handle(k25b, 'agent.chat', { message: '你好' });
    assert.equal(ev25b, 0, '老客户端不传 stream 时不推事件');

    const ctx25 = {
      universe: k25.universe, audit: k25.audit, permission: k25.permission,
      guard: k25.guard, agent: k25.agent, actor: 'agent',
    };
    k25.agent.setWriteMode('auto');
    const id25 = WBCore.Tools.execute('set_agent_identity', { name: '小爱同学' }, ctx25);
    assert.ok(id25.success, '模型有工具可真正修改助理身份');
    assert.equal(k25.agent.identity().name, '小爱同学', '改名写入持久化配置');
    assert.equal((await WBCore.RPC.handle(k25, 'agent.identity', {})).data.name, '小爱同学', '设置页读到同一个新名字');
  } finally { srv25.close(); }

  const read25 = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const chat25 = read25('renderer/modules/agent.js');
  const css25 = read25('renderer/shell.css');
  const html25 = read25('renderer/index.html');
  const core25 = read25('renderer/shell.js');
  assert.ok(/ensureTextSelection/.test(core25), '运行时注入文本选择样式，绕过旧 CSS 缓存');
  assert.ok(/user-select: text !important/.test(html25), 'HTML 内联样式兜底');
  assert.ok(!/chat-copy-btn|data-copy|copyText/.test(chat25), '助手回复的一键复制按钮已移除');
  assert.ok(!/chat-copy-btn/.test(css25) && !/chat-copy-btn/.test(html25), '样式表里也没有复制按钮残留');
  assert.ok(/chat-msg\.is-user \.chat-bubble[^{]*::selection/.test(css25), '用户消息选区换成强对比高亮');
  assert.ok(/chat-msg\.is-user \.chat-bubble::selection/.test(core25)
    && /chat-msg\.is-user \.chat-bubble::selection/.test(html25), '选区高亮同样写入内联与运行时兜底');
  assert.ok(/setProperty\('user-select', 'text', 'important'\)/.test(chat25), '渲染时强制所有气泡正文可选中');
  assert.ok(/appendDelta/.test(chat25), '聊天页局部增量渲染而非整页重绘');
  assert.ok(/'chat-stream'/.test(read25('renderer/api.js')), 'Web 端订阅流式事件');
  ok('流式输出 / 工具轮抑制 / 不支持时自动降级 / 事件通道 / 改名工具 / 用户消息可框选 / 已移除一键复制');

  // ---- 26. 双生皮肤 / 四主题下拉 / 视觉规范交付 ----
  const skins26 = read25('renderer/theme-skins.css');
  const html26 = read25('renderer/index.html');
  const set26 = read25('renderer/modules/settings.js');
  const shell26 = read25('renderer/shell.js');
  const coreSet26 = read25('core/modules/settings.js');
  const bridge26 = read25('core/modules/uibridge.js');
  const store26 = read25('core/store.js');
  const spec26 = read25('brand/theme-showcase.html');
  assert.ok(/\[data-theme="kawaii"\]/.test(skins26) && /\[data-theme="wild"\]/.test(skins26), '两套皮肤选择器齐全');
  assert.ok(/--skin-grad/.test(skins26) && /--skin-6/.test(skins26), '皮肤有独立色板与渐变 token');
  assert.ok(/theme-skins\.css/.test(html26) && /theme-decor/.test(html26), '入口加载皮肤样式与装饰层');
  assert.ok(/data-decor="kawaii"/.test(html26) && /data-decor="wild"/.test(html26), '装饰层含两套主题的主视觉与辅助元素');
  assert.ok(/themeSelectHost/.test(set26) && /UI\.selectMenu/.test(set26) && !/id="setTheme"/.test(set26), '设置页主题按钮已改为下拉');
  assert.ok(/setTheme/.test(shell26) && /'light', 'dark', 'kawaii', 'wild'/.test(shell26), '渲染层支持四主题并提供 setTheme');
  assert.ok(/options: \['light', 'dark', 'kawaii', 'wild'\]/.test(coreSet26), '配置服务白名单扩展到四主题');
  assert.ok(/const THEMES = \['light', 'dark', 'kawaii', 'wild'\]/.test(bridge26), '命令通道校验四主题');
  assert.ok(/\['light', 'dark', 'kawaii', 'wild'\]/.test(store26), '宿主设置持久化接受皮肤主题');
  assert.ok(/\.wb-select-option\[data-value="kawaii"\]/.test(skins26) && /\[data-theme="wild"\] \.wb-select-option/.test(skins26), '下拉菜单与主题色标随皮肤变形');
  assert.ok(/theme-strip/.test(skins26) && /theme-strip-swatches/.test(set26), '设置页主题预览条与色板');
  assert.equal((spec26.match(/class="el"/g) || []).length, 16, '规范页两套主题各 8 个独立设计元素');
  assert.ok(/色彩规范/.test(spec26) && /元素组合示意/.test(spec26) && /排版建议/.test(spec26) && /背景纹理样张/.test(spec26), '规范页含色彩 / 元素 / 排版 / 纹理四部分');
  assert.ok(!/兽瞳|竖瞳/.test(spec26) && /侧身鹿/.test(spec26), '雾林主视觉改为侧身鹿，移除凝视的眼睛');
  assert.ok(/雾林标本/.test(set26) && !/荒野之瞳/.test(set26), '设置页主题名已同步');
  assert.ok(/雾林标本/.test(shell26) && /侧身鹿/.test(html26), '主题标签与装饰层插画同步');
  ok('双生皮肤 / 四主题下拉 / 雾林标本 v2 视觉规范交付');

  // ---- 27. 账目图表：柱顶金额 / 移除折线趋势 ----
  const ui27 = read25('renderer/modules/ui-core.js');
  const led27 = read25('renderer/modules/ledger.js');
  const css27 = read25('renderer/shell.css');
  assert.ok(/compactAmount/.test(ui27) && /class="chart-value"/.test(ui27), '柱状图每根非零柱顶渲染金额');
  assert.ok(/both \? 17 : 6/.test(ui27), '双柱分组时收入标签上移一行避免重叠');
  assert.ok(!/id="chartLine"|charts\.line|结余变化趋势/.test(led27), '折线图面板与渲染调用已移除');
  assert.ok(!/function chartLine|line: chartLine/.test(ui27), '折线图组件与导出已移除');
  assert.ok(/\.chart-value/.test(css27), '柱顶金额有主题化样式');
  ok('账目图表：柱顶金额 / 移除折线趋势');

  // ---- 28. 双环形饼图 / 遗留项目页主题同步 ----
  const ui28 = read25('renderer/modules/ui-core.js');
  const led28 = read25('renderer/modules/ledger.js');
  const gen28 = read25('renderer/modules/generic.js');
  const legacy28 = read25('renderer/legacy.html');
  const shell28 = read25('renderer/shell.js');
  const app28 = read25('renderer/app.js');
  const skins28 = read25('renderer/theme-skins.css');
  const css28 = read25('renderer/shell.css');
  assert.ok(/PIE_INCOME/.test(ui28) && /donut\('income'/.test(ui28) && /donut\('expense'/.test(ui28), '饼图同时展示收入与支出分类');
  assert.equal((ui28.match(/const W = 640, H = 232/g) || []).length, 2, '柱状图与双环形图共用 640×232 视口');
  assert.ok(/收支分类 · 环形图/.test(led28), '图表面板标题已更新');
  assert.ok(/\.chart-box\.panel \{ display: flex/.test(css28) && /\.chart-box \.panel-body \{ flex: 1/.test(css28) && /margin-top: auto/.test(css28), '两栏面板拉伸、图例贴底对齐');
  assert.ok(/theme-skins\.css/.test(legacy28) && /q.get\('theme'\)/.test(legacy28), '遗留页引入皮肤样式并读取首帧主题');
  assert.ok(/theme=\$\{encodeURIComponent\(theme\)\}/.test(gen28), 'iframe 传递当前皮肤');
  assert.ok(/function forwardTheme/.test(shell28) && /__wbThemeRequest/.test(shell28), '主应用主动下发并响应主题请求');
  assert.ok(/__wbTheme/.test(app28) && /applyTheme\(IS_EMBEDDED\)/.test(app28), '嵌入态同步主题且不写自己的偏好');
  assert.ok(/--console-bg/.test(skins28) && /\.project-row/.test(skins28), '项目卡片与日志控制台跟随皮肤');
  ok('双环形饼图 / 遗留项目页主题同步');

  // ---- 29. 退出清理 / 可爱皮肤卡片横条 ----
  const pm29 = read25('core/processes.js');
  const idx29 = read25('core/index.js');
  const main29 = read25('electron/main.js');
  const srv29 = read25('server.js');
  const skin29 = read25('renderer/theme-skins.css');
  assert.ok(/drain\(/.test(pm29) && /killAllSync\(/.test(pm29), '进程管理器支持等待退出与同步兜底');
  assert.ok(/return this\.drain\(\)/.test(pm29), 'stopAll 返回等待 Promise');
  assert.ok(/async shutdown\(\)/.test(idx29) && /await this\.pm\.stopAll\(\)/.test(idx29), '门面 shutdown 等待进程树结束');
  assert.ok(/e\.preventDefault\(\)/.test(main29) && /quitting/.test(main29), 'Electron 退出前先阻止退出、等待清理');
  assert.ok(/process\.on\('exit'/.test(main29), 'Electron 有退出同步兜底');
  assert.ok(/Promise\.resolve\(wb\.shutdown\(\)\)/.test(srv29), 'Web 服务退出同样等待清理');
  assert.ok(/\[data-theme="kawaii"\] \.project-row::before \{ display: none/.test(skin29), '可爱主题隐藏工业状态横条');
  ok('退出清理 / 可爱皮肤卡片横条');

  // ---- 30. 模块宇宙管理页 · RPC 信封契约 ----
  const shell30 = read25('renderer/shell.js');
  const uni30 = read25('renderer/modules/universe.js');
  assert.ok(/typeof r\.success !== 'boolean'/.test(shell30) && /return r\.data/.test(shell30), '外壳 rpc 校验信封且只返回 data');
  assert.ok(!/!r\.success/.test(uni30) && !/r\.data/.test(uni30), '管理页不再对 data 二次解包');
  assert.ok(/return await ctx\.rpc\('universe\.call'/.test(uni30), '工具调用直接消费 data');
  const k30 = createKernel({ adapter: new WBCore.Storage.MemoryAdapter() });
  const shapes30 = {
    inspect_workspace: (d) => !!(d.stats && d.graph && d.stables),
    list_universe: (d) => Array.isArray(d.items),
    query_graph: (d) => Array.isArray(d.nodes) && Array.isArray(d.edges),
    audit_log: (d) => Array.isArray(d.items),
    verify_audit: (d) => typeof d.integrity === 'string',
  };
  for (const [tool, check] of Object.entries(shapes30)) {
    const env = await WBCore.RPC.handle(k30, 'universe.call', {
      tool, args: tool === 'audit_log' ? { limit: 60 } : {}, actor: 'user',
    });
    assert.equal(env.success, true, `${tool} 通过 universe.call 成功`);
    assert.ok(check(env.data || {}), `${tool} 的 data 符合管理页消费结构`);
    assert.ok(!('success' in (env.data || {})), `${tool} 返回的是 data 而非信封`);
  }
  const scope30 = await WBCore.RPC.handle(k30, 'universe.scope', {});
  assert.ok(scope30.success && scope30.data.scope && scope30.data.permission, 'scope 直接返回可读的工作区与权限');
  k30.destroy();
  ok('模块宇宙管理页：RPC 信封契约 / 首屏六个工具真实可用');

  console.log(`\n  模块架构测试：${passed}/${passed} 组全部通过`);
}

run().catch((err) => {
  console.error('\n  ✗ 模块架构测试失败：', err);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows 句柄延迟，忽略 */ }
});
