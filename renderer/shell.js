'use strict';
/* ============================================================
 * Shell · 工作台主控
 * 单向调用原则：交互 → 改数据 → refreshAll() → 各渲染函数独立读最新状态
 * 渲染函数之间严禁互相调用，避免循环刷新。
 * ============================================================ */
;(function (root) {
  const UI = root.UI, WB = root.WB;
  const $ = (id) => document.getElementById(id);
  const state = {
    view: 'agent', registry: null, theme: 'light', seq: 0, busy: false,
    sidebarCollapsed: (() => { try { return localStorage.getItem('wb_sidebar_collapsed') === '1'; } catch { return false; } })(),
    identity: null,
  };

  async function rpc(method, payload) {
    const r = await WB.invoke('rpc', method, payload || {});
    if (!r || typeof r.success !== 'boolean') throw new Error('后端返回格式异常');
    if (!r.success) throw new Error((r.error && r.error.message) || '请求失败');
    return r.data;
  }
  function currentModule() {
    return state.registry ? state.registry.modules.find((m) => m.metadata.id === state.view) : null;
  }
  function enabledModules() {
    return state.registry ? state.registry.modules.filter((m) => m.state === 'enabled') : [];
  }
  function setSync(text, kind) {
    const chip = $('syncChip'), label = $('syncLabel');
    if (!chip) return;
    chip.className = 'sync-chip' + (kind ? ' is-' + kind : '');
    label.textContent = text;
  }

  // ---------- 统一刷新入口 ----------
  let refreshTimer = null;
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      // 侧边栏读的是 state.registry 内存快照，而后端 change 事件只推「有变化」、
      // 不推注册表本身。新增模块 / 写入记录后必须先重新拉一次注册表，
      // 否则左侧栏要用户手动点一下当前导航才更新（refreshChromeOnly 的老路径）。
      try { await loadRegistry(); } catch { /* 保留上一次注册表 */ }
      refreshAll({ keepView: true });
    }, 90);
  }
  function refreshAll(opts) {
    const keep = !!(opts && opts.keepView);
    const seq = ++state.seq;
    renderSidebar(seq);
    renderHead(seq);
    renderView(seq, keep);
    renderStatus(seq);
  }

  /** 只同步外壳（侧边栏计数 / 状态条），完全不碰当前视图，避免 iframe 重载 */
  async function refreshChromeOnly() {
    try { await loadRegistry(); } catch { /* 保留上一次注册表 */ }
    // 不再因期间发生 refreshAll（++state.seq）就跳过：那会让侧边栏停在旧注册表上。
    renderSidebar();
    renderStatus();
  }
  let chromeTimer = null;
  function scheduleChromeRefresh() {
    clearTimeout(chromeTimer);
    chromeTimer = setTimeout(refreshChromeOnly, 120);
  }

  /**
   * 把后端事件转发给「本地项目」iframe。
   * Electron 的 webContents.send 只送达主框架，子框架收不到 IPC；
   * 以前靠重建 iframe 整页重载来「顺带」刷新数据，代价是可见刷新和滚动归零。
   * 现在只转发数据，由内嵌页就地更新，页面本身一动不动。
   */
  function forwardLegacyEvent(evt) {
    const body = $('viewBody');
    const frame = body && body.querySelector('iframe.legacy-frame');
    if (!frame || !frame.contentWindow) return false;
    try { frame.contentWindow.postMessage({ __wbEvent: evt }, '*'); return true; }
    catch { return false; }
  }

  /** 到点提醒：系统通知之外，页面内也弹一张明确的提醒弹窗 */
  function showReminder(payload) {
    const items = (payload && payload.items) || [];
    if (!items.length) return;
    UI.toast('待办提醒', `${items.length} 条事项到点了`, 'info');
    const rows = items.map((r) => `<div class="remind-row">
      <b>${UI.esc(r.title)}</b>
      <span>${UI.esc(r.moduleName)} · ${UI.esc(UI.fmtDate(r.at))}${r.kind === 'due' ? ' · 已过截止时间' : ''}</span>
    </div>`).join('');
    UI.modal({
      eyebrow: '到点提醒', title: items.length > 1 ? `有 ${items.length} 条事项到点了` : '到点提醒',
      subtitle: '工作台按你记录的时间自动提醒，点「知道了」关闭。',
      body: `<div class="remind-list">${rows}</div>`,
      footer: `<span></span><div class="foot-right"><button class="btn btn-primary" data-close>知道了</button></div>`,
    });
  }

  function renderSidebar() {
    const nav = $('moduleNav'), sys = $('systemNav'), tabs = $('mobileTabs');
    const mods = enabledModules();
    const home = mods.find((m) => m.metadata.defaultView);
    const ordered = [...mods].sort((a, b) => (a.metadata.defaultView ? -1 : b.metadata.defaultView ? 1 : 0));
    $('moduleCount').textContent = `${mods.length}/${state.registry ? state.registry.total : 0}`;

    const item = (m, active) => `<button class="mod-item ${active ? 'is-active' : ''} ${m.metadata.defaultView ? 'is-home' : ''}" data-go="${UI.esc(m.metadata.id)}" title="${UI.esc(m.metadata.description)}">
      <span class="mod-icon">${UI.icon(m.metadata.icon || 'grid')}</span>
      <span class="mod-name">${UI.esc(m.metadata.defaultView && state.identity && state.identity.name ? state.identity.name : m.metadata.name)}</span>
      ${m.count === null || m.count === undefined ? '' : `<span class="mod-badge">${m.count}</span>`}
    </button>`;
    nav.innerHTML = ordered.length ? ordered.map((m) => item(m, m.metadata.id === state.view)).join('')
      : '<div class="hint" style="padding:8px">还没有启用的模块</div>';
    sys.innerHTML = [
      `<button class="mod-item ${state.view === 'manager' ? 'is-active' : ''}" data-go="manager"><span class="mod-icon">${UI.icon('puzzle')}</span><span class="mod-name">模块管理</span></button>`,
      `<button class="mod-item ${state.view === 'universe' ? 'is-active' : ''}" data-go="universe"><span class="mod-icon">${UI.icon('grid')}</span><span class="mod-name">模块宇宙</span></button>`,
      `<button class="mod-item ${state.view === 'settings' ? 'is-active' : ''}" data-go="settings"><span class="mod-icon">${UI.icon('settings')}</span><span class="mod-name">设置</span></button>`,
    ].join('');
    tabs.innerHTML = [...ordered.slice(0, 4).map((m) => `<button class="${m.metadata.id === state.view ? 'is-active' : ''}" data-go="${UI.esc(m.metadata.id)}">${UI.esc(m.metadata.name.slice(0, 5))}</button>`),
      `<button class="${state.view === 'manager' ? 'is-active' : ''}" data-go="manager">管理</button>`,
      `<button class="${state.view === 'settings' ? 'is-active' : ''}" data-go="settings">设置</button>`].join('');
    document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));
  }

  function renderHead() {
    const head = $('viewHead');
    const mod = currentModule();
    const isSettings = state.view === 'settings';
    const isUniverse = state.view === 'universe';
    const title = isSettings ? '设置' : state.view === 'manager' ? '模块管理'
      : isUniverse ? '模块宇宙' : mod ? mod.metadata.name : '个人 Agent 主控';
    const eyebrow = (isSettings || state.view === 'manager' || isUniverse) ? '工作台 / 系统' : mod ? `工作台 / ${mod.metadata.name}` : '工作台 / 助理';
    const desc = isSettings ? '模型接入、数据备份与工作台偏好。'
      : state.view === 'manager' ? '启用 / 停用 / 卸载 / 升级 / 权限，以及用一句话创建新模块。'
        : isUniverse ? '一切皆可模块：页面 / 数据 / 配置 / 能力 / 代码统一目录，变更可追溯、可回滚。'
          : mod ? mod.metadata.description : '你的私人秘书助理';
    // Agent 首页只保留对话与输入区；旧项目界面自带标题栏，外层不再重复渲染标题
    const embedded = !!(mod && mod.metadata.ui === 'legacy');
    head.classList.toggle('is-hidden', state.view === 'agent' || embedded);
    head.innerHTML = `<div class="view-heading">
        <div class="eyebrow">${UI.esc(eyebrow)}</div><h1>${UI.esc(title)}</h1><p>${UI.esc(desc)}</p>
      </div><div class="head-actions" id="headActions"></div>`;
  }

  function renderView(seq, keep) {
    const body = $('viewBody');
    const mod = currentModule();
    let ui = 'generic';
    if (state.view === 'manager') ui = 'manager';
    else if (state.view === 'settings') ui = 'settings';
    else if (state.view === 'universe') ui = 'universe';
    else if (mod) ui = mod.metadata.ui || 'generic';
    else ui = 'agent';
    const view = root.ModuleViews[ui] || root.ModuleViews.generic;
    body.classList.toggle('flush', ui === 'legacy');
    body.classList.toggle('is-chat', ui === 'agent');

    // 「本地项目」是 iframe：重建即整页重载，日志、选中项与滚动位置全丢。
    // 已存在时直接复用，任何刷新都不会打断用户正在看的界面。
    if (ui === 'legacy' && body.querySelector('iframe.legacy-frame')) return;
    // Agent 对话页同视图刷新时直接复用已存在的 DOM：输入框草稿、待发送图片、
    // 滚动位置都不能被一次后端 change 事件冲掉（气泡由 agent.js 自己 paint）。
    if (ui === 'agent' && keep && body.querySelector('.chat-wrap')) return;

    // 同一视图内的刷新：保留滚动位置，也不先铺「载入中」占位，做到无感
    const savedScroll = keep ? body.scrollTop : 0;
    if (!keep) body.innerHTML = '<div class="empty"><p>正在载入模块…</p></div>';
    const ctx = {
      rpc, module: mod, viewId: state.view, registry: state.registry,
      token: seq, isStale: () => state.seq !== seq,
      refresh: scheduleRefresh,
      go,
      setActions(html, bind) {
        const box = $('headActions');
        if (!box || state.seq !== seq) return;
        box.innerHTML = html;
        if (bind) bind(box);
      },
      setBusy(on) { state.busy = !!on; setSync(on ? '同步中…' : (WB.mode === 'demo' ? '演示数据 · 本地存储' : '本地已保存'), on ? 'busy' : ''); },
    };
    Promise.resolve()
      .then(() => view.render(body, ctx))
      .then(() => { if (keep && state.seq === seq) body.scrollTop = savedScroll; })
      .catch((err) => {
        if (ctx.isStale()) return;
        body.innerHTML = UI.empty('模块加载失败', err && err.message ? err.message : String(err));
        UI.toast('模块加载失败', err && err.message, 'error');
      });
  }

  function renderStatus() {
    $('demoBadge').hidden = WB.mode !== 'demo';
    setSync(WB.mode === 'demo' ? '演示数据 · 本地存储' : '本地已保存');
  }

  function go(viewId) {
    const next = viewId || 'agent';
    // 点当前导航不该触发整页重建，更不该把用户强行拽回顶部
    if (next === state.view) { scheduleChromeRefresh(); return; }
    state.view = next;
    try { history.replaceState(null, '', '#/' + state.view); } catch { /* file:// 下忽略 */ }
    refreshAll();
    $('viewBody').scrollTop = 0;
  }

  // ---------- 全局备份 ----------
  async function exportAll() {
    try {
      state.busy = true; setSync('导出中…', 'busy');
      const out = { format: 'mydesk-backup', version: 1, exportedAt: Date.now(), modules: {} };
      for (const m of state.registry.modules) {
        try {
          const r = await rpc('module.export', { moduleId: m.metadata.id });
          out.modules[m.metadata.id] = (r && r.items) || [];
        } catch { out.modules[m.metadata.id] = []; }
      }
      UI.download(`mydesk-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out, null, 2));
      UI.toast('备份已导出', `${Object.keys(out.modules).length} 个模块的数据快照`);
    } catch (err) { UI.toast('导出失败', err.message, 'error'); }
    finally { state.busy = false; renderStatus(); }
  }

  async function importAll() {
    const file = await UI.pickFile('application/json,.json');
    if (!file) return;
    let data;
    try { data = JSON.parse(file.text); } catch { UI.toast('导入失败', '文件不是合法 JSON', 'error'); return; }
    const modules = data && data.modules ? data.modules : null;
    if (!modules || typeof modules !== 'object') { UI.toast('导入失败', '缺少 modules 字段', 'error'); return; }
    const count = Object.values(modules).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
    const yes = await UI.confirm('导入并覆盖现有数据？', `将用备份中的 <strong>${count}</strong> 条记录覆盖同名模块的现有数据，此操作不可撤销。`, { danger: true, yes: '确认导入', warn: '建议先点「导出 JSON 备份」保存当前数据。' });
    if (!yes) return;
    let okCount = 0, failCount = 0;
    for (const [id, records] of Object.entries(modules)) {
      if (!Array.isArray(records) || !state.registry.modules.some((m) => m.metadata.id === id)) continue;
      try {
        const r = await rpc('module.import', { moduleId: id, records, mode: 'replace' });
        if (r && r.error) failCount++; else okCount++;
      } catch { failCount++; }
    }
    UI.toast('导入完成', `成功 ${okCount} 个模块${failCount ? `，失败 ${failCount} 个` : ''}`, failCount ? 'info' : 'ok');
    await loadRegistry();
    refreshAll();
  }

  async function loadRegistry() {
    state.registry = await rpc('registry.list');
  }

  // ---------- 初始化 ----------
  async function toggleTheme() {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = state.theme;
    $('themeBtn').innerHTML = UI.icon(state.theme === 'light' ? 'moon' : 'sun', 16);
    try { await WB.invoke('settings.update', { theme: state.theme }); } catch { /* 演示模式下忽略 */ }
  }

  function bindGlobal() {
    $('settingsBtn').innerHTML = UI.icon('settings', 16);
    $('settingsBtn').addEventListener('click', () => go('settings'));
    $('themeBtn').addEventListener('click', toggleTheme);
    const collapseBtn = $('sidebarToggle');
    collapseBtn.innerHTML = UI.icon('panelLeft', 15);
    collapseBtn.title = state.sidebarCollapsed ? '展开侧边栏' : '收起侧边栏';
    document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
    collapseBtn.addEventListener('click', () => {
      state.sidebarCollapsed = !state.sidebarCollapsed;
      document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
      collapseBtn.title = state.sidebarCollapsed ? '展开侧边栏' : '收起侧边栏';
      try { localStorage.setItem('wb_sidebar_collapsed', state.sidebarCollapsed ? '1' : '0'); } catch { /* file:// 下忽略 */ }
    });
    document.querySelectorAll('#winControls button').forEach((b) => {
      b.addEventListener('click', () => { try { WB.invoke('window.control', b.dataset.win); } catch { /* noop */ } });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
        const s = document.querySelector('.filter-bar input[type="search"], .filter-bar .grow');
        if (s) { e.preventDefault(); s.focus(); }
      }
    });
  }

  /**
   * 运行时强制正文可选（幂等）。
   * 之前只在 shell.css 写了 user-select:text，但已经开着的窗口、或打包进 asar 的旧样式表
   * 不会因磁盘文件被修改而重载，结果就是「源码改了、界面照旧选不了」。
   * 这里由 JS 注入 !important 规则：只要这份 JS 是新版，文本选择一定被放开。
   */
  function ensureTextSelection() {
    const ID = 'wb-force-text-select';
    if (document.getElementById(ID)) return;
    const style = document.createElement('style');
    style.id = ID;
    style.textContent = [
      '.view-body, .chat-scroll, .chat-msg, .chat-bubble, .chat-bubble *,',
      '.data-table td, .data-table th, .panel-body, .hint, .preview-card, .preview-card * {',
      '  -webkit-user-select: text !important; user-select: text !important;',
      '}',
      '.chat-bubble { cursor: text !important; }',
      '.chat-bubble button, .chat-bubble .btn { -webkit-user-select: none !important; user-select: none !important; }',
    ].join('\n');
    document.head.appendChild(style);
  }

  async function init() {
    try {
      await WB.init();
      ensureTextSelection();
      bindGlobal();
      try {
        const snap = await WB.invoke('snapshot');
        if (snap && snap.settings && snap.settings.theme) state.theme = snap.settings.theme;
      } catch { /* 使用默认浅色 */ }
      document.documentElement.dataset.theme = state.theme;
      $('themeBtn').innerHTML = UI.icon(state.theme === 'light' ? 'moon' : 'sun', 16);
      await loadRegistry();
      try { state.identity = await rpc('agent.identity'); } catch { /* 身份不可用时使用默认名 */ }
      const hash = (location.hash || '').replace(/^#\/?/, '');
      const valid = hash === 'manager' || hash === 'settings' || hash === 'universe'
        || enabledModules().some((m) => m.metadata.id === hash);
      state.view = valid ? hash : 'agent';
      refreshAll();
      WB.on((evt) => {
        if (!evt) return;
        // 流式 token 由聊天页自己局部更新气泡，绝不能走 scheduleRefresh 整页重绘
        if (evt.type === 'chat-stream') return;
        if (evt.type === 'reminder') { showReminder(evt.payload); return; }
        const mod = currentModule();
        if (mod && mod.metadata.ui === 'legacy') {
          // 内嵌页只通过这条转发通道接收事件（避免 IPC 直连与转发重复），
          // 状态/日志实时更新，但 iframe 不会被重建，用户看不到任何刷新。
          if (evt.type === 'change' || evt.type === 'log' || evt.type === 'state' || evt.type === 'logs-cleared') {
            forwardLegacyEvent(evt);
          }
          if (evt.type === 'change' || evt.type === 'module-changed') scheduleChromeRefresh();
          return;
        }
        if (evt.type === 'change' || evt.type === 'module-changed') scheduleRefresh();
      });
    } catch (err) {
      console.error('[shell] 初始化失败', err);
      $('viewBody').innerHTML = UI.empty('工作台启动失败', err && err.message ? err.message : String(err));
      setSync('离线模式', 'offline');
    }
  }

  function setIdentity(v) { state.identity = v; renderSidebar(); }
  root.WorkbenchShell = { state, go, refreshAll, rpc, loadRegistry, exportAll, importAll, toggleTheme, setIdentity };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof globalThis !== 'undefined' ? globalThis : this);
