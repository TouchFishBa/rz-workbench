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
      'errors', 'util', 'schema', 'storage', 'base',
      'defs/navigation', 'defs/ledger', 'defs/life', 'defs/agent', 'defs/projects',
      'registry', 'datalayer', 'intent', 'modulegen', 'tools', 'reminder', 'llm', 'agent', 'rpc',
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
    const registry = new NS.Registry.ModuleRegistry({ adapter, autoSeed: o.autoSeed !== false, seedSamples: o.seedSamples });
    if (o.adapters) for (const [id, a] of Object.entries(o.adapters)) registry.attachAdapter(id, a);
    const manifest = registry.bootstrap();
    const datalayer = new NS.DataLayer.UnifiedDataLayer(registry);
    const generator = new NS.ModuleGen.ModuleGenerator(registry);
    const intentEngine = new NS.Intent.IntentEngine(registry);
    const agent = new NS.Agent.AgentService({ registry, datalayer, generator, intent: intentEngine, adapter });
    const kernel = {
      adapter, registry, datalayer, generator, intentEngine, agent,
      host: o.host || null,   // Node 宿主注入的能力（数据目录等），浏览器 Demo 为 null
      llm: agent.llm, manifest, WBCore: NS,
      reminders: null,
      destroy() { if (kernel.reminders) kernel.reminders.stop(); },
    };
    // 早期生成的自定义模块补「提醒时间 / 已过期状态 / 枚举默认值」，幂等、不动业务数据
    try { generator.ensureUpgrades(); } catch (err) { console.warn('[workbench] 模块结构升级失败', err && err.message); }
    // 某些宿主（旧版 Demo / 测试沙箱）可能没加载 reminder.js，内核不能因此崩掉
    kernel.reminders = NS.Reminder ? new NS.Reminder.ReminderService(kernel, {
      emit: (type, payload) => {
        const fn = typeof o.onReminder === 'function' ? o.onReminder : o.emit;
        if (typeof fn === 'function') { try { fn(type, payload); } catch { /* 通知失败不影响扫描 */ } }
      },
    }) : { scan: () => [], tick: () => [], upcoming: () => [], start() { return this; }, stop() { return this; } };
    // 定时器由宿主显式 start()：纯 Node 测试不挂定时器，进程能正常退出
    return kernel;
  }

  NS.createKernel = createKernel;
  if (NODE) module.exports = { createKernel, WBCore: NS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
