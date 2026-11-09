'use strict';
/**
 * 统一后端适配层：同一份 UI 代码运行在三种模式
 *   electron → IPC (window.workbench)
 *   web      → REST + SSE (server.js)
 *   demo     → 浏览器内存后端 (demo.js)
 * WB.invoke(method, ...args) 恒返回 data，失败抛 Error。
 * WB.on(fn) 接收 { type: change|log|state|logs-cleared|reminder|chat-stream, payload }
 */
(function () {
  // ---- iframe 兜底 ----
  // 旧界面 legacy.html 由工作台以 iframe 嵌入。某些环境下 preload 不会注入子框架，
  // 旧页面会因拿不到 window.workbench 而误判为 Demo，显示出 8 个模拟项目。
  // 此时直接复用父页面已连上真实后端的 WB 实例（同源时可用），保证读到真实项目数据。
  let parentWB = null;
  try { if (window.parent !== window && window.parent.WB) parentWB = window.parent.WB; } catch { /* 跨域时忽略 */ }
  if (!window.workbench && parentWB && parentWB.mode !== 'demo') {
    window.WB = {
      get mode() { return parentWB.mode; },
      get capabilities() { return parentWB.capabilities; },
      invoke: (...args) => parentWB.invoke(...args),
      on: (fn) => parentWB.on(fn),
      init: async () => {
        document.body.dataset.mode = parentWB.mode;
        return parentWB.capabilities;
      },
    };
    return;
  }

  const listeners = new Set();
  // http 协议不代表一定挂着我们的后端（例如编辑器内置静态预览），init() 会探测后回退到 demo
  let mode = window.workbench ? 'electron'
    : /^https?:$/.test(location.protocol) ? 'web' : 'demo';

  function emit(evt) { for (const fn of [...listeners]) { try { fn(evt); } catch (err) { console.error(err); } } }

  function request(method, args) {
    const [a, b] = args;
    const enc = (v) => encodeURIComponent(v);
    const table = {
      'capabilities': () => ({ url: '/api/capabilities', verb: 'GET' }),
      'snapshot': () => ({ url: '/api/snapshot', verb: 'GET' }),
      'project.create': () => ({ url: '/api/projects', verb: 'POST', body: a }),
      'project.update': () => ({ url: `/api/projects/${enc(a)}`, verb: 'PATCH', body: b }),
      'project.delete': () => ({ url: `/api/projects/${enc(a)}`, verb: 'DELETE' }),
      'project.batch': () => ({ url: '/api/projects/batch', verb: 'POST', body: { folders: a } }),
      'project.analyze': () => ({ url: '/api/projects/analyze', verb: 'POST', body: { ids: a } }),
      'project.categorize': () => ({ url: '/api/projects/categorize', verb: 'POST', body: { ids: a, categoryId: b } }),
      'project.start': () => ({ url: `/api/projects/${enc(a)}/start`, verb: 'POST' }),
      'project.stop': () => ({ url: `/api/projects/${enc(a)}/stop`, verb: 'POST' }),
      'project.restart': () => ({ url: `/api/projects/${enc(a)}/restart`, verb: 'POST' }),
      'logs.get': () => ({ url: `/api/projects/${enc(a)}/logs`, verb: 'GET' }),
      'logs.clear': () => ({ url: `/api/projects/${enc(a)}/logs`, verb: 'DELETE' }),
      'category.create': () => ({ url: '/api/categories', verb: 'POST', body: a }),
      'category.update': () => ({ url: `/api/categories/${enc(a)}`, verb: 'PATCH', body: b }),
      'category.delete': () => ({ url: `/api/categories/${enc(a)}`, verb: 'DELETE' }),
      'folder.inspect': () => ({ url: '/api/inspect', verb: 'POST', body: { path: a } }),
      'folder.browse': () => ({ url: `/api/browse?path=${encodeURIComponent(a || '')}`, verb: 'GET' }),
      'folder.pick': () => ({ url: '/api/pick', verb: 'POST', body: { multiple: a && a.multiple } }),
      'settings.update': () => ({ url: '/api/settings', verb: 'POST', body: a }),
      // 可插拔模块 / Agent 统一 RPC（Electron 与 Demo 走同一 method 名）
      'rpc': () => ({ url: '/api/rpc', verb: 'POST', body: { method: a, payload: b || {} } }),
      'window.control': () => null,
    };
    const fn = table[method];
    if (!fn) throw new Error(`未知接口：${method}`);
    return fn();
  }

  async function httpInvoke(method, args) {
    const req = request(method, args);
    if (!req) return { ok: true }; // Web 模式忽略窗口控制
    const res = await fetch(req.url, {
      method: req.verb,
      headers: req.body ? { 'Content-Type': 'application/json' } : undefined,
      body: req.body ? JSON.stringify(req.body) : undefined,
    });
    let json;
    try { json = await res.json(); } catch { throw new Error(`服务返回异常（HTTP ${res.status}）`); }
    if (!json.ok) throw new Error(json.error?.message || '请求失败');
    return json.data;
  }

  const WB = {
    get mode() { return mode; },
    capabilities: { nativePicker: mode === 'electron', mode, platform: '' },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async invoke(method, ...args) {
      if (mode === 'electron') {
        const r = await window.workbench.invoke(method, ...args);
        if (!r.ok) throw new Error(r.error?.message || '请求失败');
        return r.data;
      }
      if (mode === 'web') return httpInvoke(method, args);
      return window.DemoBackend.invoke(method, ...args);
    },
    async init() {
      if (mode === 'web') {
        let reachable = false;
        try {
          const res = await fetch('/api/capabilities', { cache: 'no-store' });
          if (res.ok) { const json = await res.json(); reachable = !!(json && json.ok && json.data); }
        } catch { /* 静态预览服务没有后端 */ }
        if (!reachable) {
          mode = 'demo';
          WB.capabilities = { nativePicker: false, mode: 'demo', platform: '' };
        }
      }
      document.body.dataset.mode = mode;
      try {
        const caps = await WB.invoke('capabilities');
        WB.capabilities = { nativePicker: !!caps.nativePicker, mode, platform: caps.platform || '' };
      } catch { /* 使用默认能力 */ }

      if (mode === 'electron') {
        window.workbench.on(emit);
      } else if (mode === 'web') {
        const es = new EventSource('/api/events');
        for (const type of ['change', 'log', 'state', 'logs-cleared', 'reminder', 'chat-stream']) {
          es.addEventListener(type, (e) => {
            try { emit({ type, payload: JSON.parse(e.data) }); } catch { /* ignore */ }
          });
        }
        es.onerror = () => console.warn('[SSE] 连接中断，浏览器将自动重连');
      } else {
        window.DemoBackend.on(emit);
        window.DemoBackend.init();
      }
    },
  };

  window.WB = WB;
})();
