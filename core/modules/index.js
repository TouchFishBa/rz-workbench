'use strict';
/* ============================================================
 * 内核装配入口（Node / 浏览器共用）
 * Node：require('./modules') 会按依赖顺序加载全部 UMD 文件。
 * 浏览器：按顺序 <script> 引入各文件后，本文件挂出 WBCore.createKernel。
 * ============================================================ */
;(function (root) {
  const NODE = (typeof module === 'object' && module.exports && typeof require === 'function');
  if (NODE) {
    const files = [
      'errors', 'util', 'loglevel', 'schema', 'storage', 'base',
      'defs/navigation', 'defs/ledger', 'defs/life', 'defs/agent', 'defs/projects', 'defs/memo',
      'registry', 'datalayer', 'intent', 'modulegen', 'tools', 'reminder',
      'workspace', 'audit', 'checkpoint', 'universe', 'permission', 'agentops', 'deepseek-compaction', 'context-window', 'provider-balance', 'agent-metrics', 'prompt-context', 'ledger-category', 'llm', 'agent', 'settings', 'uibridge', 'selfmodel', 'logstore', 'cache', 'rpc',
    ];
    for (const f of files) require('./' + f + '.js');
  }

  const NS = (root.WBCore = root.WBCore || {});

  /**
   * 创建一套完整内核实例。
   * @param {object} options
   *   - adapter      自定义存储适配器（默认 Node=fs / 浏览器=localStorage / 其它=memory）
   *   - dataDir      Node 下的模块数据目录
   *   - adapters     { [moduleId]: externalAdapter } 外部数据源适配器
   *   - autoSeed     是否注入示例数据
   */
  function createKernel(options) {
    const o = options || {};
    let adapter = o.adapter;
    if (!adapter) {
      if (NODE) {
        const os = require('node:os'), path = require('node:path');
        adapter = new NS.Storage.FsAdapter(o.dataDir || path.join(os.homedir(), '.local-bench', 'modules'));
      } else adapter = NS.Storage.autoAdapter(o);
    }
    const controlAdapter = o.controlAdapter || adapter;
    const registry = new NS.Registry.ModuleRegistry({ adapter, autoSeed: o.autoSeed !== false, seedSamples: o.seedSamples });
    if (o.adapters) for (const [id, a] of Object.entries(o.adapters)) registry.attachAdapter(id, a);
    const manifest = registry.bootstrap();
    const datalayer = new NS.DataLayer.UnifiedDataLayer(registry);
    const generator = new NS.ModuleGen.ModuleGenerator(registry);
    const intentEngine = new NS.Intent.IntentEngine(registry);

    // ---- 模块宇宙：工作区沙箱 → 审计 → 统一模块模型 → 权限 → Agent 工具层 ----
    const U = NS.Util;
    const guard = new NS.Workspace.WorkspaceGuard({
      root: U.str(o.workspaceRoot) || (NODE ? process.cwd() : '.'),
      workspaceId: U.str(o.workspaceId) || 'default',
      userId: U.str(o.userId) || 'local-user',
      io: o.fileIO || new NS.Workspace.MemoryIO(),
    });
    if (Array.isArray(o.users)) for (const uid of o.users) guard.registerUser(uid, { workspaceId: guard.scope().workspaceId });
    const audit = new NS.Audit.AuditService({ adapter, controlAdapter, guard, registry });
    const checkpoint = NS.Checkpoint ? new NS.Checkpoint.CheckpointService({ adapter, controlAdapter, registry }) : null;
    const universe = new NS.Universe.Universe({ adapter, guard, audit, registry });
    const permission = new NS.Permission.PermissionGuard({
      guard, universe, audit, fullAccess: o.agentFullAccess !== false,
    });
    audit.permission = permission;
    registry.permissionGuard = permission;

    const agent = new NS.Agent.AgentService({ registry, datalayer, generator, intent: intentEngine, adapter, controlAdapter });
    // 让 AgentService 能感知模块宇宙并在工具调用时把上下文传给 AgentOps
    agent.guard = guard; agent.audit = audit; agent.universe = universe; agent.permission = permission;
    agent.skills = o.host?.skills || null;
    agent.balanceKeys = o.host?.balanceKeys || null;
    agent.balanceEnabled = !!o.host;
    if (checkpoint) agent.checkpoint = checkpoint;
    // 统一配置服务：桥接 legacy settings / registry / agent，白名单键 + 快照
    const settings = NS.Settings ? new NS.Settings.SettingsService({ adapter, controlAdapter: o.controlAdapter, registry, agent, host: o.host || null }) : null;
    if (settings) agent.settings = settings;
    permission.settings = settings;
    // 日志与操作 Journal：宿主注入 logIO 时落 JSONL，Demo 降级内存环形
    const logstore = NS.LogStore ? new NS.LogStore.LogStore({ logIO: o.logIO || null, settings }) : null;
    if (logstore) agent.logstore = logstore;
    // 临时缓存清单与清理：只清临时状态，业务数据与持久化文件永远不碰
    const cache = NS.Cache ? new NS.Cache.CacheService({ agent, logstore, adapter, host: o.host || null }) : null;
    if (cache) agent.cache = cache;
    // 宿主事件总线：提醒、流式 token 等「服务端 → 界面」事件共用一个出口；
    // 测试沙箱没注入时降级为空函数，内核照常工作。
    const hostEmit = typeof o.onEvent === 'function' ? o.onEvent
      : typeof o.onReminder === 'function' ? o.onReminder
        : typeof o.emit === 'function' ? o.emit : null;
    const emit = (type, payload) => {
      // 到点提醒顺手记一条操作流水（best-effort）
      if (type === 'reminder' && logstore) {
        const items = (payload && payload.items) || [];
        logstore.journal({ kind: 'reminder', actor: 'system', name: '到点提醒', ok: true, summary: items.map((i) => i.title).join('、') });
      }
      if (typeof hostEmit !== 'function') return;
      try { hostEmit(type, payload); } catch { /* 事件失败不影响业务 */ }
    };
    // UI 命令通道：内核 → 渲染层白名单动作，渲染层 ack 回执
    const uibridge = NS.UiBridge ? new NS.UiBridge.UiBridge({ emit, settings }) : null;
    if (uibridge) agent.uibridge = uibridge;
    // 动态自我模型：聚合模块 / 配置 / UI / RPC / 运行时五个真实来源
    const selfmodel = NS.SelfModel ? new NS.SelfModel.SelfModel({ registry, settings, uibridge, agent, universe, host: o.host || null }) : null;
    if (selfmodel) agent.selfmodel = selfmodel;
    const kernel = {
      adapter, registry, datalayer, generator, intentEngine, agent, settings, uibridge, selfmodel, logstore, cache,
      guard, audit, checkpoint, universe, permission, emit,
      host: o.host || null,   // Node 宿主注入的能力（数据目录等），浏览器 Demo 为 null
      llm: agent.llm, manifest, WBCore: NS,
      reminders: null,
      destroy() { if (kernel.reminders) kernel.reminders.stop(); if (kernel.uibridge) kernel.uibridge.destroy(); },
    };
    // 早期生成的自定义模块补「提醒时间 / 已过期状态 / 枚举默认值」，幂等、不动业务数据
    try { generator.ensureUpgrades(); } catch (err) { console.warn('[workbench] 模块结构升级失败', err && err.message); }
    // 首次启动把现有真实模块登记进统一目录，并打下第一个稳定点
    try {
      const seeded = universe.seedSystem(registry);
      universe.ensureRefIds();   // 老数据补业务模块 id 映射，幂等
      if (seeded && !audit.stables().length) audit.markStable('初始基线', { actor: 'system' });
      // 系统页面/配置/能力声明由自我模型动态生成，幂等 upsert（内容不变不落审计）
      if (selfmodel) universe.syncSystemDeclarations(selfmodel.declarations());
    } catch (err) { console.warn('[workbench] 模块目录初始化失败', err && err.message); }
    // 某些宿主（旧版 Demo / 测试沙箱）可能没加载 reminder.js，内核不能因此崩掉
    kernel.reminders = NS.Reminder ? new NS.Reminder.ReminderService(kernel, {
      emit,
    }) : { scan: () => [], tick: () => [], upcoming: () => [], start() { return this; }, stop() { return this; } };
    // 定时器由宿主显式 start()：纯 Node 测试不挂定时器，进程能正常退出
    return kernel;
  }

  NS.createKernel = createKernel;
  if (NODE) module.exports = { createKernel, WBCore: NS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
