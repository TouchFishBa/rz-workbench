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
    refreshTimer = setTimeout(refreshAll, 90);
  }
  function refreshAll() {
    const seq = ++state.seq;
    renderSidebar(seq);
    renderHead(seq);
    renderView(seq);
    renderStatus(seq);
  }

  function renderSidebar() {
    const nav = $('moduleNav'), sys = $('systemNav'), tabs = $('mobileTabs');
    const mods = enabledModules();
    const home = mods.find((m) => m.metadata.defaultView);
    const ordered = [...mods].sort((a, b) => (a.metadata.defaultView ? -1 : b.metadata.defaultView ? 1 : 0));
    $('moduleCount').textContent = `${mods.length}/${state.registry ? state.registry.total : 0}`;

    const item = (m, active) => `<button class="mod-item ${active ? 'is-active' : ''} ${m.metadata.defaultView ? 'is-home' : ''}" data-go="${UI.esc(m.metadata.id)}" title="${UI.esc(m.metadata.description)}">
      <span class="mod-icon">${UI.icon(m.metadata.icon || 'grid')}</span>
      <span class="mod-name">${UI.esc(m.metadata.name)}</span>
      ${m.count === null || m.count === undefined ? '' : `<span class="mod-badge">${m.count}</span>`}
    </button>`;
    nav.innerHTML = ordered.length ? ordered.map((m) => item(m, m.metadata.id === state.view)).join('')
      : '<div class="hint" style="padding:8px">还没有启用的模块</div>';
    sys.innerHTML = `<button class="mod-item ${state.view === 'manager' ? 'is-active' : ''}" data-go="manager">
      <span class="mod-icon">${UI.icon('settings')}</span><span class="mod-name">模块管理</span></button>`;
    tabs.innerHTML = [...ordered.slice(0, 4).map((m) => `<button class="${m.metadata.id === state.view ? 'is-active' : ''}" data-go="${UI.esc(m.metadata.id)}">${UI.esc(m.metadata.name.slice(0, 5))}</button>`),
      `<button class="${state.view === 'manager' ? 'is-active' : ''}" data-go="manager">管理</button>`].join('');
    document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));
  }

  function renderHead() {
    const head = $('viewHead');
    const mod = currentModule();
    const title = state.view === 'manager' ? '模块管理' : mod ? mod.metadata.name : '个人 Agent 主控';
    const eyebrow = state.view === 'manager' ? '工作台 / 系统' : mod ? `工作台 / ${mod.metadata.name}` : '工作台 / 助理';
    const desc = state.view === 'manager' ? '启用 / 停用 / 卸载 / 升级 / 权限，以及用一句话创建新模块。'
      : mod ? mod.metadata.description : '你的私人秘书助理';
    head.innerHTML = `<div class="view-heading">
        <div class="eyebrow">${UI.esc(eyebrow)}</div><h1>${UI.esc(title)}</h1><p>${UI.esc(desc)}</p>
      </div><div class="head-actions" id="headActions"></div>`;
  }

  function renderView(seq) {
    const body = $('viewBody');
    const mod = currentModule();
    let ui = 'generic';
    if (state.view === 'manager') ui = 'manager';
    else if (mod) ui = mod.metadata.ui || 'generic';
    else ui = 'agent';
    const view = root.ModuleViews[ui] || root.ModuleViews.generic;
    body.classList.toggle('flush', ui === 'legacy');
    body.classList.toggle('is-chat', ui === 'agent');
    body.innerHTML = '<div class="empty"><p>正在载入模块…</p></div>';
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
      .catch((err) => {
        if (ctx.isStale()) return;
        body.innerHTML = UI.empty('模块加载失败', err && err.message ? err.message : String(err));
        UI.toast('模块加载失败', err && err.message, 'error');
      });
  }

  function renderStatus() {
    const total = state.registry ? state.registry.modules.reduce((n, m) => n + (m.count || 0), 0) : 0;
    const tip = $('backupTip');
    if (tip) {
      tip.hidden = total < 30;
      if (total >= 30) tip.textContent = `数据已积累 ${total} 条，建议点左下角「导出 JSON 备份」保存一份快照`;
    }
    $('demoBadge').hidden = WB.mode !== 'demo';
    $('modeLabel').textContent = WB.mode === 'demo' ? '演示数据 · 本地存储' : WB.mode === 'web' ? '本地 Web 服务' : '本地 JSON 存储';
    setSync(WB.mode === 'demo' ? '演示数据 · 本地存储' : '本地已保存');
  }

  function go(viewId) {
    state.view = viewId || 'agent';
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
  function bindGlobal() {
    $('themeBtn').innerHTML = UI.icon('moon', 16);
    $('themeBtn').addEventListener('click', async () => {
      state.theme = state.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = state.theme;
      $('themeBtn').innerHTML = UI.icon(state.theme === 'light' ? 'moon' : 'sun', 16);
      try { await WB.invoke('settings.update', { theme: state.theme }); } catch { /* 演示模式下忽略 */ }
    });
    document.querySelectorAll('#winControls button').forEach((b) => {
      b.addEventListener('click', () => { try { WB.invoke('window.control', b.dataset.win); } catch { /* noop */ } });
    });
    $('exportAllBtn').addEventListener('click', exportAll);
    $('importAllBtn').addEventListener('click', importAll);
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
        const s = document.querySelector('.filter-bar input[type="search"], .filter-bar .grow');
        if (s) { e.preventDefault(); s.focus(); }
      }
    });
  }

  async function init() {
    try {
      await WB.init();
      bindGlobal();
      try {
        const snap = await WB.invoke('snapshot');
        if (snap && snap.settings && snap.settings.theme) state.theme = snap.settings.theme;
      } catch { /* 使用默认浅色 */ }
      document.documentElement.dataset.theme = state.theme;
      $('themeBtn').innerHTML = UI.icon(state.theme === 'light' ? 'moon' : 'sun', 16);
      await loadRegistry();
      const hash = (location.hash || '').replace(/^#\/?/, '');
      const valid = hash === 'manager' || enabledModules().some((m) => m.metadata.id === hash);
      state.view = valid ? hash : 'agent';
      refreshAll();
      WB.on((evt) => {
        if (evt && (evt.type === 'change' || evt.type === 'module-changed')) scheduleRefresh();
      });
    } catch (err) {
      console.error('[shell] 初始化失败', err);
      $('viewBody').innerHTML = UI.empty('工作台启动失败', err && err.message ? err.message : String(err));
      setSync('离线模式', 'offline');
    }
  }

  root.WorkbenchShell = { state, go, refreshAll, rpc, loadRegistry };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof globalThis !== 'undefined' ? globalThis : this);
