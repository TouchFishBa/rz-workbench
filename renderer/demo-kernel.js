'use strict';
/* ============================================================
 * Demo 模式内核装配：直接用浏览器里的同构内核跑完整模块系统
 * 数据存 localStorage（file:// 下不可用时自动降级内存），与桌面版逻辑同源。
 * ============================================================ */
(function () {
  const NS = globalThis.WBCore;
  if (!NS || !NS.createKernel || !NS.RPC) {
    console.error('[workbench] 同构内核未加载，Demo 模式的模块功能不可用');
    return;
  }
  const E = NS.Errors, S = NS.Schema;
  const kernel = NS.createKernel({
    adapter: new NS.Storage.LocalStorageAdapter('wb_ws_'),
    onReminder: (type, payload) => {
      if (window.DemoBackend && typeof window.DemoBackend.emit === 'function') window.DemoBackend.emit(type, payload);
    },
  });
  // Demo 模式同样具备到点提醒（用页面内弹窗代替系统通知）
  kernel.reminders.start();

  // 原有项目能力在演示模式下作为只读外部数据源接入
  const def = (NS.ModuleDefs || []).find((d) => d.metadata.id === 'projects');
  const schema = S.normalize(def.schema, def);
  kernel.registry.attachAdapter('projects', {
    query(params) {
      return E.attempt(() => {
        const snap = window.DemoBackend && window.DemoBackend.snapshot
          ? window.DemoBackend.snapshot() : { projects: [] };
        const rows = (snap.projects || []).map((p) => ({ ...p }));
        const r = S.applyQuery(rows, params || {}, schema);
        return E.ok({ items: r.items, total: r.total, moduleId: 'projects' });
      });
    },
    mutate() {
      return E.fail('METHOD_NOT_ALLOWED', '演示模式下请到「本地项目」界面里操作项目');
    },
  });

  globalThis.WBDemoKernel = {
    kernel,
    rpc(method, payload) { return NS.RPC.handle(kernel, method, payload || {}); },
  };
})();
