'use strict';
/* ============================================================
 * Shell · 工作台主控
 * 单向调用原则：交互 → 改数据 → refreshAll() → 各渲染函数独立读最新状态
 * 渲染函数之间严禁互相调用，避免循环刷新。
 * ============================================================ */
;(function (root) {
  const UI = root.UI, WB = root.WB;
  const $ = (id) => document.getElementById(id);
  const projectCatalog = { state: 'enabled', metadata: {
    id: 'projects', name: '本地项目', icon: 'terminal', ui: 'project-catalog', description: '查看同步到当前账号的项目清单。',
  } };
  const state = {
    view: 'agent', registry: null, theme: 'light', seq: 0, busy: false,
    sidebarCollapsed: (() => { try { return localStorage.getItem('wb_sidebar_collapsed') === '1'; } catch { return false; } })(),
    sidebarOrder: [],
    fontSize: 'medium', density: 'comfortable', sidebarWidth: 260,
    identity: null,
  };
  let workspaceReady = false;

  async function rpc(method, payload) {
    const r = await WB.invoke('rpc', method, payload || {});
    if (!r || typeof r.success !== 'boolean') throw new Error('后端返回格式异常');
    if (!r.success) throw new Error((r.error && r.error.message) || '请求失败');
    return r.data;
  }
  function currentModule() {
    if (WB.isCloud && state.view === 'projects') return projectCatalog;
    return state.registry ? state.registry.modules.find((m) => m.metadata.id === state.view) : null;
  }
  function enabledModules() {
    const modules = state.registry ? state.registry.modules.filter((m) => m.state === 'enabled') : [];
    if (WB.isCloud && WB.cloud.hasSession) modules.push(projectCatalog);
    return modules;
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
    if (!workspaceReady) return;
    const keep = !!(opts && opts.keepView);
    renderSidebar();
    renderHead();
    renderView(keep);
    renderStatus();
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

  /** 旧界面是独立 iframe 文档：把当前皮肤名同步进去，项目卡片 / 日志控制台才会跟着换色 */
  function forwardTheme(theme) {
    const body = $('viewBody');
    const frame = body && body.querySelector('iframe.legacy-frame');
    if (!frame || !frame.contentWindow) return false;
    try { frame.contentWindow.postMessage({ __wbTheme: theme }, '*'); return true; }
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
    // 排序：默认首页固定最前 → 用户/Agent 设定的 sidebarOrder → 未列出的保持插入顺序（稳定排序）
    const order = state.sidebarOrder || [];
    const orderIdx = (m) => { const i = order.indexOf(m.metadata.id); return i === -1 ? order.length : i; };
    const ordered = [...mods].sort((a, b) => {
      if (!!a.metadata.defaultView !== !!b.metadata.defaultView) return a.metadata.defaultView ? -1 : 1;
      return orderIdx(a) - orderIdx(b);
    });
    const total = (state.registry?.total || 0) + Number(mods.includes(projectCatalog));
    $('moduleCount').textContent = `${mods.length}/${total}`;

    const moduleName = (m) => m.metadata.id === 'agent'
      ? state.identity?.name || (WB.isCloud ? '小爱同学' : m.metadata.name)
      : m.metadata.name;
    const item = (m, active) => `<button class="mod-item ${active ? 'is-active' : ''} ${m.metadata.defaultView ? 'is-home' : ''}" data-go="${UI.esc(m.metadata.id)}" title="${UI.esc(m.metadata.description)}">
      <span class="mod-icon">${UI.icon(m.metadata.icon || 'grid')}</span>
      <span class="mod-name">${UI.esc(moduleName(m))}</span>
      ${m.count === null || m.count === undefined ? '' : `<span class="mod-badge">${m.count}</span>`}
    </button>`;
    nav.innerHTML = ordered.length ? ordered.map((m) => item(m, m.metadata.id === state.view)).join('')
      : '<div class="hint" style="padding:8px">还没有启用的模块</div>';
    sys.innerHTML = [
      `<button class="mod-item ${state.view === 'manager' ? 'is-active' : ''}" data-go="manager"><span class="mod-icon">${UI.icon('puzzle')}</span><span class="mod-name">模块管理</span></button>`,
      `<button class="mod-item ${state.view === 'universe' ? 'is-active' : ''}" data-go="universe"><span class="mod-icon">${UI.icon('grid')}</span><span class="mod-name">模块宇宙</span></button>`,
      `<button class="mod-item ${state.view === 'settings' ? 'is-active' : ''}" data-go="settings"><span class="mod-icon">${UI.icon('settings')}</span><span class="mod-name">设置</span></button>`,
    ].join('');
    tabs.innerHTML = [...(WB.isCloud ? ordered : ordered.slice(0, 4)).map((m) => `<button class="${m.metadata.id === state.view ? 'is-active' : ''}" data-go="${UI.esc(m.metadata.id)}">${UI.esc(m.metadata.id === 'agent' ? moduleName(m) : m.metadata.name.slice(0, 5))}</button>`),
      `<button class="${state.view === 'manager' ? 'is-active' : ''}" data-go="manager">管理</button>`,
      `<button class="${state.view === 'universe' ? 'is-active' : ''}" data-go="universe">模块宇宙</button>`,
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
        : isUniverse ? (WB.isCloud ? '查看云端模块、已登记的依赖和模块变更。' : '一切皆可模块：页面 / 数据 / 配置 / 能力 / 代码统一目录，变更可追溯、可回滚。')
          : mod ? mod.metadata.description : '你的私人秘书助理';
    // Agent 首页只保留对话与输入区；旧项目界面自带标题栏，外层不再重复渲染标题
    const embedded = !!(mod && mod.metadata.ui === 'legacy');
    head.classList.toggle('is-hidden', state.view === 'agent' || embedded);
    head.innerHTML = `<div class="view-heading">
        <div class="eyebrow">${UI.esc(eyebrow)}</div><h1>${UI.esc(title)}</h1><p>${UI.esc(desc)}</p>
      </div><div class="head-actions" id="headActions"></div>`;
  }

  function renderView(keep) {
    const body = $('viewBody');
    if (WB.isCloud && !WB.cloud.hasSession) {
      state.seq += 1;
      body.innerHTML = UI.empty('云端工作台', '登录后访问你的业务数据和对话。');
      return;
    }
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
    if (ui === 'agent' && keep && body.querySelector('.chat-wrap:not([data-load-error])')) return;

    const seq = ++state.seq;
    // 同一视图内的刷新：保留滚动位置，也不先铺「载入中」占位，做到无感
    const savedScroll = keep ? body.scrollTop : 0;
    if (!keep && ui !== 'agent') body.innerHTML = '<div class="empty"><p>正在载入模块…</p></div>';
    const ctx = {
      rpc, module: mod, viewId: state.view, registry: state.registry,
      cloud: WB.isCloud,
      localProjects: WB.isCloud && WB.mode === 'electron' ? () => WB.invokeLocal('snapshot') : null,
      token: seq, isStale: () => state.seq !== seq,
      refresh: scheduleRefresh,
      go,
      setActions(html, bind) {
        const box = $('headActions');
        if (!box || state.seq !== seq) return;
        box.innerHTML = html;
        if (bind) bind(box);
      },
      setBusy(on) {
        state.busy = !!on;
        if (WB.isCloud) renderStatus();
        else setSync(on ? '同步中…' : (WB.mode === 'demo' ? '演示数据 · 本地存储' : '本地已保存'), on ? 'busy' : '');
      },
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
    if (WB.isCloud) {
      const label = !WB.cloud.hasSession ? '请登录' : !navigator.onLine ? '离线 · 云端未连接' : WB.cloudStatus || '云端已连接';
      setSync(label, !navigator.onLine || !WB.cloud.hasSession ? 'offline' : label === '保存中' ? 'busy' : '');
      return;
    }
    setSync(WB.mode === 'demo' ? '演示数据 · 本地存储' : '本地已保存');
  }

  function go(viewId) {
    if (!workspaceReady) return;
    const next = viewId || 'agent';
    if (next === 'account') {
      if (WB.cloud?.hasSession) return go('settings');
      root.CloudAccount?.open();
      return;
    }
    // 点当前导航不该触发整页重建，更不该把用户强行拽回顶部
    if (next === state.view) { scheduleChromeRefresh(); return; }
    state.view = next;
    try { history.replaceState(null, '', '#/' + state.view); } catch { /* file:// 下忽略 */ }
    refreshAll();
    $('viewBody').scrollTop = 0;
    sendUiReport();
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

  async function loadRegistry(initialize = false) {
    const context = accountContext;
    let registry;
    if (WB.isCloud && !WB.cloud.hasSession) registry = { total: 0, enabled: 0, modules: [] };
    else if (WB.isCloud && initialize) registry = await WB.cloud.initialize();
    else registry = await rpc('registry.list');
    if (context === accountContext) state.registry = registry;
  }

  async function localBundle() {
    const invoke = async (method, payload) => {
      const result = await WB.invokeLocal('rpc', method, payload || {});
      if (!result.success) throw new Error(result.error?.message || '读取本地数据失败');
      return result.data;
    };
    const registry = await invoke('registry.list');
    const modules = [];
    for (const module of registry.modules) {
      if (module.external || ['agent', 'projects'].includes(module.metadata.id)) continue;
      const id = module.metadata.id;
      const data = await invoke('module.export', { moduleId: id });
      modules.push({ id, definition: root.MyDeskCloud.cloudDefinition(module, id), records: data.items });
    }
    const { items: chat } = await invoke('agent.history', { limit: Number.MAX_SAFE_INTEGER });
    return { format: 'mydesk-cloud-backup', version: 1, modules, chat };
  }

  let accountContext, accountLoad;
  function accountChanged() {
    const key = WB.isCloud ? 'cloud:' + (WB.cloud.user?.id || '') : 'local';
    if (key === accountContext) return accountLoad || Promise.resolve();
    accountContext = key;
    document.body.dataset.mode = WB.isCloud ? 'cloud' : WB.mode;
    state.seq += 1;
    state.registry = null;
    state.identity = null;
    state.view = 'agent';
    root.resetAgentChat?.();
    $('viewBody').replaceChildren();
    renderSidebar();
    renderStatus();
    const pending = (async () => {
      await loadRegistry(true);
      if (key !== accountContext) return;
      let identity = null;
      try { identity = await rpc('agent.identity'); } catch { /* The module name is the fallback. */ }
      if (key === accountContext) {
        state.identity = identity;
        refreshAll();
      }
    })();
    accountLoad = pending;
    pending.finally(() => { if (accountLoad === pending) accountLoad = null; }).catch(() => {});
    return pending;
  }

  // 四套主题：前两套是基准「纸与墨」，后两套是完整风格皮肤（theme-skins.css）
  const THEMES = ['light', 'dark', 'kawaii', 'wild'];
  const DARK_FAMILY = ['dark', 'wild'];

  // ---------- UI 命令通道：上报状态（兼作心跳）与执行内核下发的白名单动作 ----------
  function uiReportState() {
    return {
      views: enabledModules().map((m) => m.metadata.id).concat(['manager', 'universe', 'settings']),
      currentView: state.view,
      sidebarOrder: state.sidebarOrder || [],
      sidebarCollapsed: !!state.sidebarCollapsed,
      theme: state.theme,
      fontSize: state.fontSize, density: state.density, sidebarWidth: state.sidebarWidth,
    };
  }
  let reportTimer = null;
  function sendUiReport() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => { rpc('ui.report', uiReportState()).catch(() => { /* 内核不可用时忽略 */ }); }, 80);
  }

  const THEME_LABELS = {
    light: '纸墨 · 浅色', dark: '墨夜 · 深色',
    kawaii: '糖霜午睡 · 可爱', wild: '雾林标本 · 自然图鉴',
  };
  function applyTheme(theme) {
    state.theme = THEMES.includes(theme) ? theme : 'light';
    document.documentElement.dataset.theme = state.theme;
    // 明暗族单独暴露：只读旧样式 / 遗留 iframe 无需理解皮肤名也能正确分层
    document.documentElement.dataset.themeFamily = DARK_FAMILY.includes(state.theme) ? 'dark' : 'light';
    const btn = $('themeBtn');
    btn.innerHTML = UI.icon(DARK_FAMILY.includes(state.theme) ? 'sun' : 'moon', 16);
    btn.title = `当前主题：${THEME_LABELS[state.theme]} · 点击切换`;
    forwardTheme(state.theme);
  }
  async function persistUiSetting(key, value) {
    try { await rpc('settings.set', { key, value }); } catch { /* 设置服务不可用时只影响本次会话 */ }
    // Demo 模式的旧版内嵌页仍读 DemoBackend 快照里的主题，补一次旧通道保持同步
    if (key === 'ui.theme' && WB.mode === 'demo') {
      try { await WB.invoke('settings.update', { theme: value }); } catch { /* noop */ }
    }
  }
  function applySidebarCollapsed(collapsed) {
    state.sidebarCollapsed = !!collapsed;
    document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
    const btn = $('sidebarToggle');
    if (btn) btn.title = state.sidebarCollapsed ? '展开侧边栏' : '收起侧边栏';
    try { localStorage.setItem('wb_sidebar_collapsed', state.sidebarCollapsed ? '1' : '0'); } catch { /* file:// 下忽略 */ }
  }
  const FONT_SIZES = ['small', 'medium', 'large'];
  const DENSITIES = ['compact', 'comfortable'];
  function applyAppearance(patch) {
    const p = patch || {};
    if (FONT_SIZES.includes(p.fontSize)) state.fontSize = p.fontSize;
    if (DENSITIES.includes(p.density)) state.density = p.density;
    const w = Number(p.sidebarWidth);
    if (Number.isFinite(w) && w >= 200 && w <= 360) state.sidebarWidth = Math.round(w);
    document.documentElement.dataset.fontSize = state.fontSize;
    document.documentElement.dataset.density = state.density;
    document.documentElement.style.setProperty('--sidebar-width', state.sidebarWidth + 'px');
  }

  async function handleUiCommand(cmd) {
    if (!cmd || !cmd.id) return;
    const ack = async (ok, error) => {
      try { await rpc('ui.ack', { id: cmd.id, ok, error: error || '', state: uiReportState() }); } catch { /* 回执失败内核会超时兜底 */ }
    };
    try {
      const args = cmd.args || {};
      switch (cmd.action) {
        case 'navigate':
        case 'openModule': {
          const view = cmd.action === 'openModule' ? args.moduleId : args.view;
          const valid = view === 'manager' || view === 'settings' || view === 'universe'
            || enabledModules().some((m) => m.metadata.id === view);
          if (!valid) return ack(false, `界面里没有这个视图：${view}`);
          go(view);
          break;
        }
        case 'setTheme': {
          if (!THEMES.includes(args.theme)) return ack(false, `theme 只能是 ${THEMES.join(' / ')}`);
          applyTheme(args.theme);
          await persistUiSetting('ui.theme', state.theme);
          break;
        }
        case 'setSidebarOrder': {
          if (!Array.isArray(args.order)) return ack(false, 'order 必须是模块 id 数组');
          state.sidebarOrder = args.order.map((x) => String(x)).filter(Boolean);
          renderSidebar();
          await persistUiSetting('ui.sidebarOrder', state.sidebarOrder);
          break;
        }
        case 'toggleSidebar': {
          applySidebarCollapsed(args.collapsed === undefined ? !state.sidebarCollapsed : args.collapsed === true);
          await persistUiSetting('ui.sidebarCollapsed', state.sidebarCollapsed);
          break;
        }
        case 'setAppearance': {
          applyAppearance(args);
          if (args.fontSize !== undefined) await persistUiSetting('ui.fontSize', state.fontSize);
          if (args.density !== undefined) await persistUiSetting('ui.density', state.density);
          if (args.sidebarWidth !== undefined) await persistUiSetting('ui.sidebarWidth', state.sidebarWidth);
          break;
        }
        case 'toast': {
          UI.toast(args.title || '工作台提示', args.message || '', args.kind || 'info');
          break;
        }
        default: return ack(false, `未知 UI 动作：${cmd.action}`);
      }
      ack(true);
      sendUiReport();
    } catch (err) {
      ack(false, err && err.message ? err.message : String(err));
    }
  }

  // ---------- 初始化 ----------
  /** 设置指定主题：设置页下拉与内核 ui.command 共用同一入口 */
  async function setTheme(theme) {
    applyTheme(theme);
    await persistUiSetting('ui.theme', state.theme);
    sendUiReport();
  }
  /** 顶栏按钮：在四套主题间顺序循环，一键操作仍有确定性结果 */
  async function toggleTheme() {
    await setTheme(THEMES[(THEMES.indexOf(state.theme) + 1) % THEMES.length]);
  }

  function bindChatViewport() {
    const html = document.documentElement;
    const viewport = root.visualViewport;
    const mobile = root.matchMedia('(max-width: 768px) and (pointer: coarse)');
    let restingHeight = root.innerHeight, layoutWidth = root.innerWidth, frame;

    function update() {
      frame = undefined;
      const height = viewport?.height || root.innerHeight;
      const focused = mobile.matches && document.activeElement?.id === 'chatInput';
      const zoomed = viewport && Math.abs(viewport.scale - 1) > 0.02;
      if (!focused || layoutWidth !== root.innerWidth) {
        restingHeight = root.innerHeight;
        layoutWidth = root.innerWidth;
      }
      const keyboard = focused && !zoomed && Math.max(restingHeight, root.innerHeight) - height > 100;
      html.toggleAttribute('data-chat-keyboard', keyboard);
      if (keyboard) {
        html.style.setProperty('--chat-viewport-height', `${Math.floor(height)}px`);
        html.style.setProperty('--chat-viewport-top', `${Math.max(0, viewport?.offsetTop || 0)}px`);
      } else {
        html.style.removeProperty('--chat-viewport-height');
        html.style.removeProperty('--chat-viewport-top');
      }
    }

    const schedule = () => { if (frame === undefined) frame = root.requestAnimationFrame(update); };
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    root.addEventListener('resize', schedule);
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', schedule);
    update();
  }

  function bindGlobal() {
    bindChatViewport();
    $('settingsBtn').innerHTML = UI.icon('settings', 16);
    $('settingsBtn').addEventListener('click', () => go('settings'));
    $('themeBtn').addEventListener('click', toggleTheme);
    // 旧界面 iframe 加载完成后会主动请求当前皮肤；只接受该 iframe 来源的请求
    window.addEventListener('message', (e) => {
      if (!e.data || !e.data.__wbThemeRequest) return;
      const frame = $('viewBody').querySelector('iframe.legacy-frame');
      if (frame && e.source === frame.contentWindow) forwardTheme(state.theme);
    });
    const collapseBtn = $('sidebarToggle');
    collapseBtn.innerHTML = UI.icon('panelLeft', 15);
    collapseBtn.title = state.sidebarCollapsed ? '展开侧边栏' : '收起侧边栏';
    document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
    collapseBtn.addEventListener('click', () => {
      applySidebarCollapsed(!state.sidebarCollapsed);
      persistUiSetting('ui.sidebarCollapsed', state.sidebarCollapsed);
      sendUiReport();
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
   * 运行时强制正文可选 + 用户消息选区可见（幂等）。
   * 之前只在 shell.css 写了 user-select:text，但已经开着的窗口、或打包进 asar 的旧样式表
   * 不会因磁盘文件被修改而重载，结果就是「源码改了、界面照旧选不了」。
   * 这里由 JS 注入 !important 规则：只要这份 JS 是新版，文本选择与选中高亮一定生效。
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
      '.chat-msg.is-user .chat-bubble::selection, .chat-msg.is-user .chat-bubble *::selection {',
      '  background: var(--accent) !important; color: var(--on-accent) !important;',
      '}',
    ].join('\n');
    document.head.appendChild(style);
  }

  async function init() {
    try {
      await WB.init();
      ensureTextSelection();
      if (WB.cloud && (WB.mode === 'electron' || WB.cloud.hosted)) {
        const button = $('cloudAccountBtn');
        button.hidden = false;
        button.addEventListener('click', () => go('account'));
        const entry = await root.CloudAccount.init(WB.cloud, {
          desktop: WB.mode === 'electron', onSwitch: accountChanged, onSettings: () => go('settings'),
          onLogin() {
            if (state.view !== 'agent') go('agent');
            else {
              try { history.replaceState(null, '', '#/agent'); } catch { /* file:// 下忽略 */ }
            }
          },
          onRefresh: scheduleRefresh, localBundle: WB.mode === 'electron' ? localBundle : null,
          setCloudConnection: WB.mode === 'electron' ? (url, key) => WB.cloud.setCloudConnection(url, key) : null,
          restoreLocal: WB.mode === 'electron' ? async (bundle) => {
            const result = await WB.invokeLocal('cloud.backup.restore', bundle);
            if (!result.success) throw new Error(result.error?.message || '恢复失败');
            return result.data;
          } : null,
        });
        if (entry) document.body.dataset.mode = WB.isCloud ? 'cloud' : WB.mode;
        if (entry === 'cloud') {
          try { history.replaceState(null, '', '#/agent'); } catch { /* file:// 下忽略 */ }
        }
        accountContext = WB.isCloud ? 'cloud:' + (WB.cloud.user?.id || '') : 'local';
        WB.cloud.subscribeSession(() => {
          accountChanged().catch(err => { UI.toast('云端工作台加载失败', err.message, 'error'); renderStatus(); });
          if (WB.isCloud && !WB.cloud.hasSession) root.CloudAccount.open();
        });
      }
      try {
        const snap = await WB.invoke('snapshot');
        if (snap && snap.settings && snap.settings.theme) state.theme = snap.settings.theme;
      } catch { /* 使用默认浅色 */ }
      // 统一配置服务上线后，主题与侧边栏顺序以它为真相源（Demo 初次运行时回落到旧快照）
      try {
        const t = await rpc('settings.get', { key: 'ui.theme' });
        if (t && t.value) state.theme = t.value;
      } catch { /* 旧后端没有 settings RPC */ }
      try {
        const od = await rpc('settings.get', { key: 'ui.sidebarOrder' });
        if (od && Array.isArray(od.value)) state.sidebarOrder = od.value;
      } catch { /* 保持默认顺序 */ }
      try {
        const ap = await rpc('settings.get', { key: 'ui.fontSize' });
        const de = await rpc('settings.get', { key: 'ui.density' });
        const sw = await rpc('settings.get', { key: 'ui.sidebarWidth' });
        applyAppearance({ fontSize: ap && ap.value, density: de && de.value, sidebarWidth: sw && sw.value });
      } catch { /* 保持默认外观 */ }
      applyTheme(state.theme);
      try { await loadRegistry(true); }
      catch (err) {
        if (!WB.isCloud) throw err;
        state.registry = { total: 0, enabled: 0, modules: [] };
        UI.toast('云端数据暂时不可用', err.message, 'error');
      }
      try { state.identity = await rpc('agent.identity'); } catch { /* 身份不可用时使用默认名 */ }
      const hash = (location.hash || '').replace(/^#\/?/, '');
      if (hash === 'account' && !WB.cloud?.hasSession) root.CloudAccount?.open();
      const valid = ['manager', 'universe', 'settings', 'account'].includes(hash)
        || enabledModules().some((m) => m.metadata.id === hash);
      state.view = valid ? (hash === 'account' ? 'settings' : hash) : 'agent';
      workspaceReady = true;
      bindGlobal();
      refreshAll();
      sendUiReport();
      // 心跳：内核超过 60s 没收到上报会认为界面已离开，30s 一次保持在线
      setInterval(sendUiReport, 30000);
      WB.on((evt) => {
        if (!evt) return;
        if (evt.type === 'cloud-status') { renderStatus(); return; }
        if (evt.type === 'cloud-changed') {
          if (WB.isCloud && WB.cloud.hasSession) scheduleRefresh();
          return;
        }
        // 流式 token 由聊天页自己局部更新气泡，绝不能走 scheduleRefresh 整页重绘
        if (evt.type === 'chat-stream') return;
        if (evt.type === 'ui-command') { handleUiCommand(evt.payload); return; }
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
      root.addEventListener('online', () => {
        if (!WB.isCloud) return;
        renderStatus();
        if (WB.cloud.hasSession) WB.cloud.initialize().then(scheduleRefresh).catch(() => {});
      });
      root.addEventListener('offline', () => { if (WB.isCloud) renderStatus(); });
    } catch (err) {
      console.error('[shell] 初始化失败', err);
      $('viewBody').innerHTML = UI.empty('工作台启动失败', err && err.message ? err.message : String(err));
      setSync('离线模式', 'offline');
    }
  }

  function setIdentity(v) { state.identity = v; renderSidebar(); }
  root.WorkbenchShell = { state, go, refreshAll, rpc, loadRegistry, exportAll, importAll, toggleTheme, setTheme, setIdentity };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof globalThis !== 'undefined' ? globalThis : this);
