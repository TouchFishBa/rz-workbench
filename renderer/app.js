'use strict';
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const I = window.ICONS;
  const LOG = window.WBLogLevel; // 按内容判定级别，不再把 stderr 一律当错误
  const IS_EMBEDDED = new URLSearchParams(location.search).has('embed');
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const state = {
    snapshot: null,
    category: 'all',
    filter: 'all',
    search: '',
    selectedId: null,
    logs: [],
    pending: [],
    logQuery: '',
    logStream: 'all',
    paused: false,
    autoScroll: true,
    theme: 'light',
  };

  // ---------------- helpers ----------------
  const pad = (n) => String(n).padStart(2, '0');
  function fmtTime(ts) { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
  function fmtDate(ts) { const d = new Date(ts); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  function relTime(ts) {
    if (!ts) return '从未启动';
    const d = Date.now() - ts;
    if (d < 60000) return '刚刚';
    if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`;
    if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`;
    if (d < 172800000) return '昨天';
    return fmtDate(ts);
  }
  const STATUS = { running: '运行中', starting: '启动中', stopped: '已停止', failed: '启动失败' };
  const statusLabel = (s) => STATUS[s] || '已停止';

  function cats() { return state.snapshot ? state.snapshot.categories : []; }
  function projects() { return state.snapshot ? state.snapshot.projects : []; }
  function catOf(id) { return cats().find((c) => c.id === id) || null; }
  function projectById(id) { return projects().find((p) => p.id === id) || null; }
  function selected() { return projectById(state.selectedId); }

  function toast(title, msg, kind = 'ok') {
    const el = document.createElement('div');
    el.className = 'toast'; el.dataset.kind = kind;
    el.innerHTML = `<div><b>${esc(title)}</b>${msg ? `<span>${esc(msg)}</span>` : ''}</div>`;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.classList.add('is-out'); setTimeout(() => el.remove(), 220); }, 3400);
  }
  const report = (err, title) => toast(title || '操作失败', err && err.message ? err.message : String(err), 'error');

  function applyTheme(skipPersist) {
    document.documentElement.dataset.theme = state.theme;
    $('#themeBtn').innerHTML = ['dark', 'wild'].includes(state.theme) ? I.sun : I.moon;
    // 嵌入态的主题属于外层 Shell，不写自己的 localStorage，避免污染独立打开时的偏好
    if (skipPersist) return;
    try { localStorage.setItem('wb-theme', state.theme); } catch { /* file:// 下可能不可用 */ }
  }

  // ---------------- render ----------------
  function render() {
    if (!state.snapshot) return;
    renderChrome(); renderCategories(); renderStats(); renderProjects(); renderConsoleHead();
  }

  function activeCategoryName() {
    if (state.category === 'all') return '全部项目';
    if (state.category === 'uncategorized') return '未分类';
    return catOf(state.category)?.name || '全部项目';
  }

  function renderChrome() {
    const n = state.snapshot.runningCount || 0;
    const chip = $('#runtimeChip');
    chip.classList.toggle('has-running', n > 0);
    chip.innerHTML = `<span class="pulse"></span><span>${n} 运行中</span>`;
    $('#viewEyebrow').textContent = `工作区 / ${activeCategoryName()}`;
    $('#viewTitle').textContent = activeCategoryName();
    $('#viewSubtitle').textContent = state.category === 'all'
      ? '登记本机项目，一键启动并实时查看输出。'
      : `仅显示「${activeCategoryName()}」中的项目，状态与日志实时同步。`;
  }

  function renderCategories() {
    const nav = $('#categoryNav');
    const top = nav.scrollTop;
    const list = [
      { id: 'all', name: '全部项目', count: projects().length, tone: 'accent' },
      ...cats().map((c) => ({ id: c.id, name: c.name, count: projects().filter((p) => p.categoryId === c.id).length, tone: c.tone })),
      { id: 'uncategorized', name: '未分类', count: projects().filter((p) => !p.categoryId).length, tone: 'slate' },
    ];
    $('#categoryNav').innerHTML = list.map((c) => `
      <div class="cat-item ${state.category === c.id ? 'is-active' : ''}" data-cat="${esc(c.id)}" role="button" tabindex="0" aria-pressed="${state.category === c.id}">
        <span class="cat-swatch" style="background:${c.tone === 'accent' ? 'var(--accent)' : c.tone === 'clay' ? 'var(--accent)' : c.tone === 'indigo' ? 'var(--info)' : c.tone === 'sage' ? 'var(--ok)' : c.tone === 'ochre' ? 'var(--warn)' : 'var(--text-3)'}"></span>
        <span class="cat-label">${esc(c.name)}</span>
        <span class="cat-count">${c.count}</span>
        ${c.id !== 'all' && c.id !== 'uncategorized' ? `
          <span class="cat-actions">
            <button data-action="cat-edit" data-cat-id="${esc(c.id)}" title="编辑分类" aria-label="编辑分类">${I.edit}</button>
            <button class="danger" data-action="cat-delete" data-cat-id="${esc(c.id)}" title="删除分类" aria-label="删除分类">${I.trash}</button>
          </span>` : ''}
      </div>`).join('');
    nav.scrollTop = top;
  }

  function renderStats() {
    const rows = [
      ['运行中', projects().filter((p) => p.status === 'running' || p.status === 'starting').length, 'var(--ok)'],
      ['已停止', projects().filter((p) => p.status === 'stopped').length, 'var(--text-3)'],
      ['启动失败', projects().filter((p) => p.status === 'failed').length, 'var(--err)'],
      ['项目总数', projects().length, 'var(--accent)'],
    ];
    $('#stats').innerHTML = rows.map(([label, n, color]) => `
      <div class="stat-row"><span><i class="stat-dot" style="background:${color}"></i>${label}</span><b>${n}</b></div>`).join('');
  }

  function getVisibleProjects() {
    const q = state.search.trim().toLowerCase();
    return projects().filter((p) => {
      if (state.category === 'uncategorized' && p.categoryId) return false;
      if (state.category !== 'all' && state.category !== 'uncategorized' && p.categoryId !== state.category) return false;
      if (state.filter === 'running' && p.status !== 'running' && p.status !== 'starting') return false;
      if (state.filter === 'failed' && p.status !== 'failed') return false;
      if (q && ![p.name, p.description, p.command, p.path].some((v) => String(v || '').toLowerCase().includes(q))) return false;
      return true;
    });
  }

  function renderProjects() {
    const list = getVisibleProjects();
    const has = list.length > 0;
    $('#emptyState').hidden = has;
    const head = $('#listHead');
    head.style.display = has ? '' : 'none';
    head.innerHTML = `<span class="eyebrow">项目卡片</span><span class="hint">${list.length} 个项目 · 点击卡片查看实时日志</span>`;
    $('#projectList').style.display = has ? '' : 'none';
    if (!has) {
      const filtered = state.search || state.filter !== 'all' || state.category !== 'all';
      $('#emptyTitle').textContent = filtered ? '没有符合条件的项目' : '工作台还是空的';
      $('#emptyText').textContent = filtered
        ? '试试清空搜索词，或切换到「全部项目」与其他状态筛选。'
        : '选择一个本地项目文件夹即可登记。批量登记会读取 package.json、pyproject.toml 等文件，自动推断名称与启动命令。';
      $('.empty-actions').style.display = filtered ? 'none' : '';
      return;
    }
    $('#projectList').innerHTML = list.map((p, i) => {
      const c = catOf(p.categoryId);
      const isOn = p.status === 'running' || p.status === 'starting';
      const tag = c
        ? `<span class="cat-tag" data-tone="${esc(c.tone)}">${esc(c.name)}</span>`
        : '<span class="cat-tag" data-tone="slate">未分类</span>';
      return `
        <div class="project-row project-card ${state.selectedId === p.id ? 'is-selected' : ''}" data-id="${esc(p.id)}" data-status="${esc(p.status)}" role="listitem" tabindex="0">
          <div class="card-top">
            <span class="prj-index">${pad(i + 1)}</span>
            <span class="prj-name" title="${esc(p.name)}">${esc(p.name)}</span>
            <span class="status-badge" data-status="${esc(p.status)}"><span class="s-dot"></span>${statusLabel(p.status)}</span>
          </div>
          <div class="card-desc" title="${esc(p.description)}">${esc(p.description || '暂无描述')}</div>
          <div class="card-meta">${tag}<span class="prj-command" title="${esc(p.command)}">${esc(p.command || '未配置命令')}</span></div>
          <div class="prj-path" title="${esc(p.path)}">${esc(p.path)}</div>
          <div class="card-foot">
            <div class="last-start">${p.lastStartedAt ? `${esc(relTime(p.lastStartedAt))}<small>${esc(fmtDate(p.lastStartedAt))}</small>` : '<span style="color:var(--text-3)">从未启动</span>'}</div>
            <div class="row-actions">
              <button class="row-btn ${isOn ? 'stop' : 'run'}" data-action="${isOn ? 'stop' : 'start'}" title="${isOn ? '停止进程' : '启动项目'}">${isOn ? I.stop : I.play}${isOn ? '停止' : '启动'}</button>
              <button class="row-btn icon" data-action="edit" title="编辑项目信息" aria-label="编辑项目信息">${I.edit}</button>
              <button class="row-btn icon" data-action="delete" title="删除项目" aria-label="删除项目">${I.trash}</button>
            </div>
          </div>
        </div>`;
    }).join('');
  }

  /** 重建卡片但保住滚动位置与焦点（仅在卡片集合真的变化时调用） */
  function rebuildProjectsSeamlessly() {
    const list = $('#projectList');
    const top = list.scrollTop;
    const active = document.activeElement;
    const holder = active && active.closest ? active.closest('[data-id]') : null;
    const id = holder && holder.dataset.id;
    const action = active && active.dataset ? active.dataset.action : null;
    renderProjects();
    list.scrollTop = top;
    if (id && action) {
      const safe = window.CSS && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
      const btn = list.querySelector(`[data-id="${safe}"] [data-action="${action}"]`);
      if (btn && btn.focus) btn.focus({ preventScroll: true });
    }
  }

  /** 状态变化只改卡片里的文字/徽标/按钮，不替换 DOM，用户看不到重绘 */
  function patchProjectCards() {
    for (const row of $$('#projectList .project-row')) {
      const p = projectById(row.dataset.id);
      if (!p) { rebuildProjectsSeamlessly(); return; }
      const isOn = p.status === 'running' || p.status === 'starting';
      row.dataset.status = p.status;
      row.classList.toggle('is-selected', state.selectedId === p.id);
      const badge = row.querySelector('.status-badge');
      if (badge) { badge.dataset.status = p.status; badge.innerHTML = `<span class="s-dot"></span>${esc(statusLabel(p.status))}`; }
      const btn = row.querySelector('.row-btn[data-action]');
      if (btn) {
        const want = isOn ? 'stop' : 'start';
        if (btn.dataset.action !== want) {
          btn.dataset.action = want;
          btn.className = `row-btn ${isOn ? 'stop' : 'run'}`;
          btn.title = isOn ? '停止进程' : '启动项目';
          btn.innerHTML = (isOn ? I.stop : I.play) + (isOn ? '停止' : '启动');
        }
      }
      const name = row.querySelector('.prj-name');
      if (name) { name.textContent = p.name; name.title = p.name; }
      const desc = row.querySelector('.card-desc');
      if (desc) { desc.textContent = p.description || '暂无描述'; desc.title = p.description || ''; }
      const cmd = row.querySelector('.prj-command');
      if (cmd) { cmd.textContent = p.command || '未配置命令'; cmd.title = p.command || ''; }
      const path = row.querySelector('.prj-path');
      if (path) { path.textContent = p.path || ''; path.title = p.path || ''; }
      const tag = row.querySelector('.cat-tag');
      if (tag) { const c = catOf(p.categoryId); tag.textContent = c ? c.name : '未分类'; tag.dataset.tone = c ? c.tone : 'slate'; }
      const last = row.querySelector('.last-start');
      if (last) last.innerHTML = p.lastStartedAt
        ? `${esc(relTime(p.lastStartedAt))}<small>${esc(fmtDate(p.lastStartedAt))}</small>`
        : '<span style="color:var(--text-3)">从未启动</span>';
    }
  }

  /**
   * 后端 change 事件：只做增量更新。旧实现直接 render() 重铺全部 innerHTML，
   * 会让项目列表闪烁、滚动归零、按钮失焦——看起来就像整页刷新。
   */
  function applySnapshot(snap) {
    const prev = state.snapshot;
    state.snapshot = snap;
    if (!prev) { render(); return; }

    const sig = (s) => (s.categories || []).map((c) => `${c.id}:${c.name}:${c.tone}`).join('|');
    if (sig(prev) !== sig(snap)) renderCategories();
    renderChrome();
    renderStats();
    renderConsoleHead();

    const visible = getVisibleProjects();
    const ids = $$('#projectList .project-row').map((r) => r.dataset.id);
    const hint = `${visible.length} 个项目 · 点击卡片查看实时日志`;
    const headHint = $('#listHead .hint');
    if (headHint) headHint.textContent = hint;
    if (!visible.length || ids.length !== visible.length || visible.some((p, i) => p.id !== ids[i])) {
      rebuildProjectsSeamlessly();
      return;
    }
    patchProjectCards();
  }

  function renderConsoleHead() {
    const p = selected();
    $('#consoleTarget').textContent = p ? p.name : '未选择项目';
    const st = $('#consoleState');
    st.textContent = p ? statusLabel(p.status) : '';
    st.dataset.status = p ? p.status : '';
    $('#pauseBtn').textContent = state.paused ? '继续刷新' : '暂停刷新';
    $('#pauseBtn').classList.toggle('is-paused', state.paused);
    $('#scrollBtn').classList.toggle('is-on', state.autoScroll);
    updateLogMeta();
  }

  // ---------------- logs ----------------
  // 页签按「内容级别」筛选：输出 = 正常行，异常 = 错误 / 警告。
  // 很多程序把 INFO 写到 stderr，按流筛选会把正常日志全塞进「错误」页签。
  function matchesFilter(line) {
    const lv = line.level || LOG.levelOf(line);
    const problem = lv === 'error' || lv === 'warn';
    if ((state.logStream === 'normal' || state.logStream === 'stdout') && problem) return false;
    if ((state.logStream === 'problem' || state.logStream === 'stderr') && !problem) return false;
    if (state.logQuery && !String(line.text || '').toLowerCase().includes(state.logQuery.toLowerCase())) return false;
    return true;
  }

  function highlight(node, text, q) {
    if (!q) { node.textContent = text; return; }
    const lower = text.toLowerCase(), needle = q.toLowerCase();
    let i = 0, idx;
    while ((idx = lower.indexOf(needle, i)) !== -1) {
      node.appendChild(document.createTextNode(text.slice(i, idx)));
      const mark = document.createElement('mark');
      mark.textContent = text.slice(idx, idx + needle.length);
      node.appendChild(mark);
      i = idx + needle.length;
    }
    node.appendChild(document.createTextNode(text.slice(i)));
  }

  function buildLogLine(line) {
    const lv = line.level || LOG.levelOf(line);
    const el = document.createElement('div');
    el.className = 'log-line'; el.dataset.stream = line.stream; el.dataset.level = lv;
    const no = document.createElement('span'); no.className = 'log-no'; no.textContent = String(line.id).padStart(4, '0');
    const time = document.createElement('span'); time.className = 'log-time'; time.textContent = fmtTime(line.ts);
    const tag = document.createElement('span'); tag.className = 'log-tag';
    tag.textContent = LOG.TAGS[lv] || 'OUT';
    tag.title = line.stream === 'stderr' ? '来自标准错误流（stderr），内容未检出错误'
      : line.stream === 'system' ? '工作台系统消息' : '标准输出（stdout）';
    const text = document.createElement('span'); text.className = 'log-text';
    highlight(text, line.text, state.logQuery);
    el.append(no, time, tag, text);
    return el;
  }

  function scrollToEnd() { const b = $('#logBody'); b.scrollTop = b.scrollHeight; }

  function updateLogMeta() {
    const visible = state.logs.filter(matchesFilter).length;
    const problems = state.logs.filter((l) => l.level === 'error' || l.level === 'warn').length;
    const p = selected();
    $('#logMeta').textContent = `${visible} / ${state.logs.length} 行${problems ? ` · ${problems} 条异常` : ''}${state.paused ? ' · 已暂停刷新' : ''}`;
    $('#logHint').textContent = state.paused && state.pending.length
      ? `${state.pending.length} 条新日志待显示`
      : (p && p.status === 'failed' ? `进程异常退出，code=${p.lastExitCode == null ? '—' : p.lastExitCode}` : '');
  }

  function renderLogs() {
    const body = $('#logBody');
    // 关闭「自动滚动」时用户正在翻看历史，重绘不能把控制台拽回顶部
    const keepTop = state.autoScroll ? null : body.scrollTop;
    LOG.decorate(state.logs); // 带上下文（Python traceback 缩进续行）回填级别
    body.innerHTML = '';
    const list = state.logs.filter(matchesFilter);
    if (!list.length) {
      body.innerHTML = `<div class="log-empty">${state.selectedId ? '暂无匹配日志 · 启动项目后输出会实时出现在这里' : '选择左侧项目并点击「启动」，标准输出与错误日志会实时出现在这里'}</div>`;
    } else {
      const frag = document.createDocumentFragment();
      list.forEach((l) => frag.appendChild(buildLogLine(l)));
      body.appendChild(frag);
      if (keepTop !== null) {
        // 控制台默认平滑滚动，重绘时恢复位置必须瞬时，否则会出现一段可见的「跳回」动画
        body.style.scrollBehavior = 'auto';
        body.scrollTop = keepTop;
        body.style.scrollBehavior = '';
      } else scrollToEnd();
    }
    updateLogMeta();
  }

  function appendLog(line) {
    const prev = state.logs.length ? state.logs[state.logs.length - 1].level : null;
    line.level = LOG.levelOf(line, prev);
    state.logs.push(line);
    if (state.logs.length > 2500) state.logs.shift();
    if (state.paused) { state.pending.push(line); updateLogMeta(); return; }
    if (matchesFilter(line)) {
      const empty = $('.log-empty', $('#logBody'));
      if (empty) empty.remove();
      $('#logBody').appendChild(buildLogLine(line));
      if (state.autoScroll) scrollToEnd();
    }
    updateLogMeta();
  }

  function resumeLogs() {
    state.paused = false;
    const pending = state.pending.filter(matchesFilter);
    state.pending = [];
    if (pending.length) {
      const empty = $('.log-empty', $('#logBody'));
      if (empty) empty.remove();
      const frag = document.createDocumentFragment();
      pending.forEach((l) => frag.appendChild(buildLogLine(l)));
      $('#logBody').appendChild(frag);
      if (state.autoScroll) scrollToEnd();
    }
    renderConsoleHead();
  }

  /** 无感刷新：只重取数据快照并就地打补丁，绝不重建 iframe / 不重置滚动 */
  async function refreshSnapshotSilently() {
    try {
      const snap = await WB.invoke('snapshot');
      if (snap) applySnapshot(snap);
    } catch { /* 瞬时失败忽略，下一次事件会重试 */ }
  }

  function onBackendEvent({ type, payload }) {
    if (type === 'change') { applySnapshot(payload); }
    else if (type === 'log') { if (payload.projectId === state.selectedId) appendLog(payload); }
    else if (type === 'logs-cleared') {
      if (payload.projectId === state.selectedId) { state.logs = []; state.pending = []; renderLogs(); }
    } else if (type === 'state') {
      // 状态变化（启动中 / 运行中 / 已停止）必须刷新数据，但只更新视图内容
      refreshSnapshotSilently().then(renderConsoleHead);
      if (payload.status === 'failed') toast('进程异常退出', `项目启动失败：${payload.error || '非零退出码'}`, 'error');
      else if (payload.status === 'stopped' && payload.exitCode === 0) { /* 正常停止，不打扰 */ }
    }
  }

  // ---------------- modal ----------------
  let lastFocus = null;
  function openModal({ eyebrow, title, desc, bodyHTML, footHTML, wide, onMount }) {
    lastFocus = document.activeElement;
    const modal = $('#modal');
    modal.className = 'modal' + (wide ? ' wide' : '');
    modal.innerHTML = `
      <div class="modal-head">
        <div><div class="eyebrow">${esc(eyebrow || '')}</div><h2 id="modalTitle">${esc(title)}</h2>${desc ? `<p>${esc(desc)}</p>` : ''}</div>
        <button class="modal-close" data-close="1" aria-label="关闭">&times;</button>
      </div>
      <div class="modal-body">${bodyHTML || ''}</div>
      ${footHTML ? `<div class="modal-foot">${footHTML}</div>` : ''}`;
    $('#modalRoot').hidden = false;
    if (onMount) onMount(modal);
    const first = modal.querySelector('.modal-body input:not([type=hidden]), .modal-body select, .modal-body textarea');
    if (first) first.focus();
  }
  function closeModal() {
    $('#modalRoot').hidden = true;
    $('#modal').innerHTML = '';
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch { /* noop */ }
  }
  function confirmModal({ title, text, warn, confirmText = '确认', danger = false, onConfirm }) {
    openModal({
      eyebrow: '请确认', title,
      bodyHTML: `<div class="confirm-text">${esc(text)}</div>${warn ? `<div class="confirm-warn">${esc(warn)}</div>` : ''}`,
      footHTML: `<span class="hint">此操作会立即生效</span><div class="foot-right"><button class="btn btn-ghost" data-close="1">取消</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="confirmBtn">${esc(confirmText)}</button></div>`,
      onMount: (m) => $('#confirmBtn', m).addEventListener('click', async () => { closeModal(); await onConfirm(); }),
    });
  }

  // ---------------- 文件夹选择 ----------------
  function pickFolders({ multiple = true, onPick, defaultPath }) {
    if (WB.capabilities.nativePicker) {
      WB.invoke('folder.pick', { multiple, defaultPath })
        .then((folders) => { if (folders && folders.length) onPick(folders); })
        .catch((err) => report(err, '无法打开文件夹选择器'));
    } else {
      openFolderBrowser({ multiple, onPick, initial: defaultPath || '' });
    }
  }

  function openFolderBrowser({ multiple, onPick, initial = '' }) {
    let current = initial;
    let data = { current: '', parent: null, entries: [] };
    const selected = new Set();

    function updateSel(m) {
      $('#browserSel', m).textContent = multiple
        ? (selected.size ? `已勾选 ${selected.size} 个文件夹` : '勾选左侧复选框可批量加入')
        : (data.current ? `当前：${data.current}` : '点击目录逐层进入');
    }

    function paint(m) {
      $('#browserPath', m).value = data.current || '';
      const crumbs = [`<button class="crumb" data-go="">⌂ 本机位置</button>`];
      if (data.parent !== null && data.current) crumbs.push(`<button class="crumb" data-go="${esc(data.parent)}">↑ 上级</button>`);
      if (data.current) crumbs.push(`<span class="crumb">${esc(data.current)}</span>`);
      $('#browserCrumbs', m).innerHTML = crumbs.join('');
      $('#browserList', m).innerHTML = data.entries.length
        ? data.entries.map((e) => `
            <div class="browser-item" data-path="${esc(e.path)}" tabindex="0" role="button">
              ${multiple
                ? `<input type="checkbox" class="checkbox" data-check="${esc(e.path)}" ${selected.has(e.path) ? 'checked' : ''} aria-label="选择 ${esc(e.name)}">`
                : '<span class="bi-icon" aria-hidden="true">▣</span>'}
              <span class="bi-name">${esc(e.name)}</span>
              <span class="bi-enter">进入 →</span>
            </div>`).join('')
        : '<div class="browser-empty">该目录下没有子文件夹，可点击「选择当前文件夹」</div>';
      updateSel(m);
    }

    async function load(m, path) {
      try { data = await WB.invoke('folder.browse', path); current = data.current; }
      catch (err) { report(err, '无法读取该路径'); return; }
      paint(m);
    }

    openModal({
      eyebrow: '文件夹路径', title: multiple ? '选择项目文件夹（可多选）' : '选择项目文件夹',
      desc: WB.capabilities.nativePicker ? '仅允许选择文件夹。' : '仅允许选择文件夹，不能选择文件；也可直接粘贴本机绝对路径。',
      wide: true,
      bodyHTML: `
        <div class="browser-bar">
          <input class="input mono" id="browserPath" placeholder="D:\\GitProjects\\my-app" spellcheck="false">
          <button class="btn btn-outline" id="browserGo">前往</button>
          <button class="btn btn-ghost" id="browserUp">上级</button>
        </div>
        <div class="browser-crumbs" id="browserCrumbs"></div>
        <div class="browser-list" id="browserList"></div>
        <div class="hint">点击目录名进入下一级；${multiple ? '勾选复选框可一次加入多个项目文件夹。' : '选定目录后点击「选择当前文件夹」。'}</div>`,
      footHTML: `
        <span class="hint" id="browserSel"></span>
        <div class="foot-right">
          <button class="btn btn-ghost" data-close="1">取消</button>
          <button class="btn btn-outline" id="browserCurrent">选择当前文件夹</button>
          ${multiple ? '<button class="btn btn-primary" id="browserConfirm">添加选中项</button>' : ''}
        </div>`,
      onMount: (m) => {
        const list = $('#browserList', m);
        list.addEventListener('click', (e) => {
          const cb = e.target.closest('[data-check]');
          if (cb) { e.stopPropagation(); cb.checked ? selected.add(cb.dataset.check) : selected.delete(cb.dataset.check); updateSel(m); return; }
          const item = e.target.closest('[data-path]');
          if (item) load(m, item.dataset.path);
        });
        list.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && e.target.matches('.browser-item')) load(m, e.target.dataset.path);
        });
        $('#browserCrumbs', m).addEventListener('click', (e) => {
          const b = e.target.closest('[data-go]');
          if (b) load(m, b.dataset.go);
        });
        $('#browserGo', m).addEventListener('click', () => load(m, $('#browserPath', m).value.trim()));
        $('#browserPath', m).addEventListener('keydown', (e) => { if (e.key === 'Enter') load(m, e.target.value.trim()); });
        $('#browserUp', m).addEventListener('click', () => load(m, data.parent || ''));
        $('#browserCurrent', m).addEventListener('click', () => {
          const val = $('#browserPath', m).value.trim() || current;
          if (!val) { toast('尚未选择文件夹', '请先进入一个目录或粘贴绝对路径', 'info'); return; }
          closeModal(); onPick([val]);
        });
        const confirm = $('#browserConfirm', m);
        if (confirm) confirm.addEventListener('click', () => {
          if (!selected.size) { toast('尚未勾选文件夹', '可勾选多个目录后批量登记', 'info'); return; }
          closeModal(); onPick([...selected]);
        });
        load(m, initial);
      },
    });
  }

  // ---------------- 项目表单 ----------------
  function categoryOptions(value) {
    return `<option value="">未分类</option>` + cats().map((c) =>
      `<option value="${esc(c.id)}" ${value === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  }

  function openProjectForm(project, presetPath) {
    const isEdit = !!project;
    const p = project || { name: '', description: '', categoryId: '', command: '', path: presetPath || '' };
    const autoInspect = async (m, folder) => {
      if (!folder) { toast('请先选择文件夹', '', 'info'); return; }
      try {
        const info = await WB.invoke('folder.inspect', folder);
        $('#fName', m).value = info.name || '';
        $('#fDesc', m).value = info.description || '';
        $('#fCmd', m).value = info.command || '';
        const cat = cats().find((c) => c.name === info.categoryHint);
        $('#fCat', m).value = cat ? cat.id : '';
        $('#inspectNote', m).innerHTML = `<div class="inspect-note">${I.check}<span>已识别 <b>${esc(info.stack)}</b> · 推断命令 <b>${esc(info.command || '需手动填写')}</b></span></div>`;
      } catch (err) { report(err, '自动识别失败'); }
    };

    openModal({
      eyebrow: isEdit ? '项目信息' : '单个登记', title: isEdit ? `编辑 · ${p.name}` : '登记本地项目',
      desc: '只需指定本机文件夹路径，不会上传或复制任何源码。',
      wide: true,
      bodyHTML: `
        <div class="field"><label class="field-label" for="fName">项目名称<span class="req">*</span></label>
          <input class="input" id="fName" value="${esc(p.name)}" placeholder="my-awesome-project"></div>
        <div class="field"><label class="field-label" for="fDesc">项目描述</label>
          <textarea class="textarea" id="fDesc" placeholder="一句话说明这个项目是做什么的">${esc(p.description)}</textarea></div>
        <div class="field-row">
          <div class="field"><label class="field-label" for="fCat">项目分类</label>
            <select class="select" id="fCat">${categoryOptions(p.categoryId)}</select></div>
          <div class="field"><label class="field-label" for="fCmd">启动命令<span class="req">*</span></label>
            <input class="input mono" id="fCmd" value="${esc(p.command)}" placeholder="npm run dev" spellcheck="false"></div>
        </div>
        <div class="field"><label class="field-label" for="fPath">项目文件夹路径<span class="req">*</span></label>
          <div class="input-row">
            <input class="input mono" id="fPath" value="${esc(p.path)}" placeholder="D:\\GitProjects\\my-app" spellcheck="false">
            <button class="btn btn-outline" id="fPick">${I.folder} ${isEdit ? '重新选择' : '选择文件夹'}</button>
          </div>
          <div class="hint">只允许文件夹，不允许选择文件；支持随时修改并重新选择路径。</div>
        </div>
        <button class="btn btn-outline" id="fInspect">${I.refresh} 从文件夹自动识别信息</button>
        <div id="inspectNote"></div>`,
      footHTML: `
        <span class="hint">本地 JSON 存储 · 状态实时同步</span>
        <div class="foot-right">
          ${isEdit ? `<button class="btn btn-ghost" id="fRestart">${I.restart} 重启</button>` : ''}
          <button class="btn btn-ghost" data-close="1">取消</button>
          <button class="btn btn-primary" id="fSave">${isEdit ? '保存修改' : '登记项目'}</button>
        </div>`,
      onMount: (m) => {
        $('#fPick', m).addEventListener('click', () => pickFolders({
          multiple: false, defaultPath: $('#fPath', m).value.trim(),
          onPick: ([folder]) => { $('#fPath', m).value = folder; autoInspect(m, folder); },
        }));
        $('#fInspect', m).addEventListener('click', () => autoInspect(m, $('#fPath', m).value.trim()));
        $('#fSave', m).addEventListener('click', async () => {
          const input = {
            name: $('#fName', m).value.trim(), description: $('#fDesc', m).value.trim(),
            categoryId: $('#fCat', m).value || null, command: $('#fCmd', m).value.trim(),
            path: $('#fPath', m).value.trim(),
          };
          try {
            if (isEdit) await WB.invoke('project.update', p.id, input);
            else await WB.invoke('project.create', input);
            closeModal(); toast(isEdit ? '已保存' : '项目已登记', input.name);
          } catch (err) { report(err, isEdit ? '保存失败' : '登记失败'); }
        });
        const restart = $('#fRestart', m);
        if (restart) restart.addEventListener('click', async () => {
          closeModal();
          try { await WB.invoke('project.restart', p.id); toast('正在重启', p.name); }
          catch (err) { report(err, '重启失败'); }
        });
        if (!isEdit && presetPath) autoInspect(m, presetPath);
      },
    });
  }

  // ---------------- 批量登记向导 ----------------
  function startBatch() {
    pickFolders({
      multiple: true,
      onPick: async (folders) => {
        const infos = [];
        for (const folder of folders) {
          try { infos.push(await WB.invoke('folder.inspect', folder)); }
          catch (err) {
            infos.push({ path: folder, name: folder.split(/[\\/]/).filter(Boolean).pop() || '未命名',
              description: '', command: '', categoryHint: '其他', stack: '未识别', error: err.message });
          }
        }
        openBatchWizard(infos);
      },
    });
  }

  function openBatchWizard(infos) {
    const items = infos.map((info) => ({
      info, path: info.path, enabled: !info.error,
      name: info.name || '', description: info.description || '', command: info.command || '',
      categoryId: cats().find((c) => c.name === info.categoryHint)?.id || '',
      stack: info.stack || '未识别',
    }));
    const listHTML = items.map((it, i) => `
      <div class="wizard-item ${it.enabled ? '' : 'is-off'}" data-i="${i}">
        <input type="checkbox" class="checkbox" data-wz-check="${i}" ${it.enabled ? 'checked' : ''} aria-label="登记 ${esc(it.path)}">
        <div class="wz-body">
          <div class="wz-full" style="display:flex;justify-content:space-between;gap:8px;align-items:center">
            <span class="wz-path" title="${esc(it.path)}">${esc(it.path)}</span>
            <span class="wz-stack">${esc(it.stack)}</span>
          </div>
          <input class="input" data-wz-name="${i}" value="${esc(it.name)}" placeholder="项目名称" aria-label="项目名称">
          <input class="input mono" data-wz-cmd="${i}" value="${esc(it.command)}" placeholder="启动命令" aria-label="启动命令">
          <input class="input" data-wz-desc="${i}" value="${esc(it.description)}" placeholder="项目描述" aria-label="项目描述">
          <select class="select" data-wz-cat="${i}" aria-label="项目分类">${categoryOptions(it.categoryId)}</select>
          ${it.info.error ? `<div class="wz-full hint" style="color:var(--err)">${esc(it.info.error)}</div>` : ''}
        </div>
      </div>`).join('');

    openModal({
      eyebrow: '批量登记', title: `已解析 ${items.length} 个文件夹`,
      desc: '已读取各目录的配置文件推断名称与启动命令，可在登记前逐项修正。',
      wide: true,
      bodyHTML: `<div class="inspect-note">${I.check}<span>识别依据：package.json / pyproject.toml / go.mod / Cargo.toml / Makefile 等。未识别的条目请手动补全命令。</span></div>
        <div class="wizard-list" id="wzList">${listHTML}</div>`,
      footHTML: `<span class="hint" id="wzCount">已选择 ${items.filter((i) => i.enabled).length} 个项目</span>
        <div class="foot-right"><button class="btn btn-ghost" data-close="1">取消</button><button class="btn btn-primary" id="wzSubmit">批量登记</button></div>`,
      onMount: (m) => {
        const sync = () => { $('#wzCount', m).textContent = `已选择 ${$$('[data-wz-check]:checked', m).length} 个项目`; };
        $('#wzList', m).addEventListener('change', sync);
        $('#wzSubmit', m).addEventListener('click', async () => {
          const chosen = [];
          $$('[data-wz-check]', m).forEach((cb) => {
            const i = Number(cb.dataset.wzCheck);
            if (!cb.checked) return;
            const it = items[i];
            chosen.push({
              ...it,
              name: $(`[data-wz-name="${i}"]`, m).value.trim(),
              command: $(`[data-wz-cmd="${i}"]`, m).value.trim(),
              description: $(`[data-wz-desc="${i}"]`, m).value.trim(),
              categoryId: $(`[data-wz-cat="${i}"]`, m).value || null,
            });
          });
          if (!chosen.length) { toast('尚未选择项目', '至少勾选一个文件夹', 'info'); return; }
          const btn = $('#wzSubmit', m); btn.disabled = true; btn.textContent = '登记中…';
          try {
            const res = await WB.invoke('project.batch', chosen.map((it) => it.path));
            const byPath = new Map((res.created || []).map((p) => [String(p.path).toLowerCase(), p]));
            for (const it of chosen) {
              const created = byPath.get(it.path.toLowerCase());
              if (!created) continue;
              const patch = {};
              if (it.name !== it.info.name) patch.name = it.name;
              if (it.description !== it.info.description) patch.description = it.description;
              if (it.command !== it.info.command) patch.command = it.command;
              if ((it.categoryId || null) !== (created.categoryId || null)) patch.categoryId = it.categoryId || null;
              if (Object.keys(patch).length) await WB.invoke('project.update', created.id, patch);
            }
            closeModal();
            const parts = [`新增 ${(res.created || []).length} 个`];
            if ((res.skipped || []).length) parts.push(`跳过 ${res.skipped.length} 个（已登记）`);
            if ((res.failed || []).length) parts.push(`失败 ${res.failed.length} 个`);
            toast('批量登记完成', parts.join(' · '), (res.failed || []).length ? 'error' : 'ok');
          } catch (err) { btn.disabled = false; btn.textContent = '批量登记'; report(err, '批量登记失败'); }
        });
      },
    });
  }

  // ---------------- 分类管理 ----------------
  function openCategoryForm(cat, after) {
    const isEdit = !!cat;
    let tone = cat?.tone || 'slate';
    openModal({
      eyebrow: '分类管理', title: isEdit ? `编辑分类 · ${cat.name}` : '新建分类',
      bodyHTML: `
        <div class="field"><label class="field-label" for="cName">分类名称<span class="req">*</span></label>
          <input class="input" id="cName" value="${esc(cat?.name || '')}" placeholder="例如：客户端项目"></div>
        <div class="field"><label class="field-label">标识颜色</label>
          <div class="tone-picker" id="tonePicker">
            ${['clay', 'indigo', 'sage', 'ochre', 'slate'].map((t) =>
              `<button class="tone-dot ${tone === t ? 'is-active' : ''}" data-tone="${t}" aria-label="${t}"></button>`).join('')}
          </div></div>`,
      footHTML: `<span class="hint">删除分类不会删除项目，项目会归入「未分类」</span>
        <div class="foot-right"><button class="btn btn-ghost" data-close="1">取消</button><button class="btn btn-primary" id="cSave">${isEdit ? '保存' : '创建'}</button></div>`,
      onMount: (m) => {
        $('#tonePicker', m).addEventListener('click', (e) => {
          const b = e.target.closest('[data-tone]'); if (!b) return;
          tone = b.dataset.tone;
          $$('.tone-dot', m).forEach((d) => d.classList.toggle('is-active', d === b));
        });
        $('#cSave', m).addEventListener('click', async () => {
          const name = $('#cName', m).value.trim();
          try {
            if (isEdit) await WB.invoke('category.update', cat.id, { name, tone });
            else await WB.invoke('category.create', { name, tone });
            closeModal(); toast(isEdit ? '分类已更新' : '分类已创建', name);
            if (after) after();
          } catch (err) { report(err, '保存失败'); }
        });
      },
    });
  }

  function openCategoryManager() {
    openModal({
      eyebrow: '分类管理', title: '项目分类',
      desc: '创建、重命名或删除分类；删除后其中的项目会归入「未分类」。',
      bodyHTML: `<div class="cat-manage" id="cmList"></div>
        <button class="btn btn-outline" id="cmAdd" style="margin-top:12px">${I.plus} 新建分类</button>`,
      footHTML: `<span class="hint">共 ${cats().length} 个分类</span><div class="foot-right"><button class="btn btn-primary" data-close="1">完成</button></div>`,
      onMount: (m) => {
        const paint = () => {
          $('#cmList', m).innerHTML = cats().map((c) => {
            const n = projects().filter((p) => p.categoryId === c.id).length;
            return `<div class="cat-manage-row" data-id="${esc(c.id)}">
              <span class="cat-swatch" style="background:${c.tone === 'clay' ? 'var(--accent)' : c.tone === 'indigo' ? 'var(--info)' : c.tone === 'sage' ? 'var(--ok)' : c.tone === 'ochre' ? 'var(--warn)' : 'var(--text-3)'}"></span>
              <span class="cm-name">${esc(c.name)}</span><span class="cm-count">${n} 个项目</span>
              <button class="icon-btn tiny" data-cm="edit" data-id="${esc(c.id)}" title="编辑">${I.edit}</button>
              <button class="icon-btn tiny" data-cm="delete" data-id="${esc(c.id)}" title="删除">${I.trash}</button>
            </div>`;
          }).join('') || '<div class="browser-empty">还没有分类</div>';
        };
        paint();
        $('#cmList', m).addEventListener('click', (e) => {
          const b = e.target.closest('[data-cm]'); if (!b) return;
          const c = catOf(b.dataset.id); if (!c) return;
          // 子弹窗会复用同一个 #modal 容器并清空其内容，因此回调必须重新打开管理弹窗，
          // 不能持有已被清空的 DOM 引用去局部重绘。
          if (b.dataset.cm === 'edit') openCategoryForm(c, openCategoryManager);
          else confirmModal({
            title: `删除分类「${c.name}」`, text: `该分类下的 ${projects().filter((p) => p.categoryId === c.id).length} 个项目不会被删除，将归入「未分类」。`,
            confirmText: '删除分类', danger: true,
            onConfirm: async () => {
              try { await WB.invoke('category.delete', c.id); toast('分类已删除', c.name); openCategoryManager(); }
              catch (err) { report(err, '删除失败'); }
            },
          });
        });
        $('#cmAdd', m).addEventListener('click', () => openCategoryForm(null, openCategoryManager));
      },
    });
  }

  // ---------------- 批量分析与整理 ----------------
  async function openAnalysis() {
    let a;
    try { a = await WB.invoke('project.analyze', null); }
    catch (err) { return report(err, '分析失败'); }
    const bars = (rows, max) => rows.length
      ? rows.map((r) => `<div class="analysis-row"><span class="ar-name" title="${esc(r.name)}">${esc(r.name)}</span>
          <span class="analysis-bar"><i style="width:${max ? Math.max(4, (r.count / max) * 100) : 0}%"></i></span>
          <span class="ar-num">${r.count}</span></div>`).join('')
      : '<div class="hint">暂无数据</div>';
    const ids = getVisibleProjects().map((p) => p.id);
    openModal({
      eyebrow: '批量整理', title: '项目信息分析',
      desc: '汇总当前项目的分类、命令与运行状态，并支持一键批量归类。',
      wide: true,
      bodyHTML: `
        <div class="analysis-grid">
          <div class="analysis-card"><b>${a.total}</b><span>项目总数</span></div>
          <div class="analysis-card"><b style="color:var(--ok)">${a.running}</b><span>运行中</span></div>
          <div class="analysis-card"><b style="color:var(--err)">${a.failed}</b><span>启动失败</span></div>
        </div>
        <div class="analysis-sect"><h3>分类分布</h3>${bars(a.byCategory, Math.max(1, ...a.byCategory.map((r) => r.count)))}</div>
        <div class="analysis-sect"><h3>启动命令分布</h3>${bars(a.byCommand, Math.max(1, ...a.byCommand.map((r) => r.count)))}</div>
        ${a.missingCommand ? `<div class="confirm-warn">${a.missingCommand} 个项目尚未配置启动命令，启动前需先编辑补全。</div>` : ''}
        <div class="categorize-bar" style="margin-top:16px">
          <span class="hint" style="margin:0;flex:none">批量归类</span>
          <select class="select" id="anCat"><option value="">未分类</option>${cats().map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>
          <button class="btn btn-outline" id="anApply">应用到当前列表</button>
        </div>
        <div class="hint">将对当前筛选结果中的 ${ids.length} 个项目生效（分类：${esc(activeCategoryName())}）。</div>`,
      footHTML: `<span class="hint">数据来自本地登记记录，不读取项目源码</span><div class="foot-right"><button class="btn btn-primary" data-close="1">完成</button></div>`,
      onMount: (m) => $('#anApply', m).addEventListener('click', async () => {
        if (!ids.length) { toast('当前列表为空', '请先调整筛选条件', 'info'); return; }
        try {
          const r = await WB.invoke('project.categorize', ids, $('#anCat', m).value || null);
          toast('批量归类完成', `已更新 ${r.updated} 个项目`);
          closeModal();
        } catch (err) { report(err, '归类失败'); }
      }),
    });
  }

  // ---------------- actions ----------------
  async function selectProject(id) {
    state.selectedId = id; state.pending = [];
    try { state.logs = (await WB.invoke('logs.get', id)) || []; }
    catch { state.logs = []; }
    rebuildProjectsSeamlessly(); renderConsoleHead(); renderLogs();
  }

  async function actStart(id) {
    const p = projectById(id);
    if (state.selectedId !== id) await selectProject(id);
    try { await WB.invoke('project.start', id); toast('正在启动', p ? p.name : ''); }
    catch (err) { report(err, '启动失败'); }
  }
  async function actStop(id) {
    try { await WB.invoke('project.stop', id); toast('已发送停止指令', '', 'info'); }
    catch (err) { report(err, '停止失败'); }
  }
  function actEdit(id) { const p = projectById(id); if (p) openProjectForm(p); }
  function actDelete(id) {
    const p = projectById(id); if (!p) return;
    confirmModal({
      title: `删除项目「${p.name}」`, text: `将从工作台移除该登记记录。`,
      warn: '运行中的进程会先被停止；本地文件夹与源码不会被删除。',
      confirmText: '删除项目', danger: true,
      onConfirm: async () => {
        try {
          await WB.invoke('project.delete', id);
          if (state.selectedId === id) { state.selectedId = null; state.logs = []; renderLogs(); }
          toast('项目已移除', p.name);
        } catch (err) { report(err, '删除失败'); }
      },
    });
  }

  // ---------------- bindings ----------------
  function bind() {
    $('#globalSearch').addEventListener('input', (e) => { state.search = e.target.value; renderProjects(); });
    $('#statusFilter').addEventListener('click', (e) => {
      const b = e.target.closest('[data-filter]'); if (!b) return;
      state.filter = b.dataset.filter;
      $$('#statusFilter button').forEach((x) => x.classList.toggle('is-active', x === b));
      renderProjects();
    });
    $('#streamTabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-stream]'); if (!b) return;
      state.logStream = b.dataset.stream;
      $$('#streamTabs button').forEach((x) => x.classList.toggle('is-active', x === b));
      renderLogs();
    });
    $('#logSearch').addEventListener('input', (e) => { state.logQuery = e.target.value.trim(); renderLogs(); });
    $('#pauseBtn').addEventListener('click', () => {
      if (state.paused) resumeLogs(); else { state.paused = true; renderConsoleHead(); }
    });
    $('#scrollBtn').addEventListener('click', () => {
      state.autoScroll = !state.autoScroll;
      $('#scrollBtn').classList.toggle('is-on', state.autoScroll);
      if (state.autoScroll) scrollToEnd();
    });
    $('#clearBtn').addEventListener('click', async () => {
      if (!state.selectedId) { toast('尚未选择项目', '', 'info'); return; }
      try {
        await WB.invoke('logs.clear', state.selectedId);
        state.logs = []; state.pending = []; renderLogs();
      } catch (err) { report(err, '清空失败'); }
    });
    $('#collapseBtn').addEventListener('click', () => {
      document.body.classList.toggle('console-collapsed');
      if (!document.body.classList.contains('console-collapsed') && state.autoScroll) setTimeout(scrollToEnd, 300);
    });

    $('#singleBtn').addEventListener('click', () => pickFolders({ multiple: false, onPick: ([folder]) => openProjectForm(null, folder) }));
    $('#batchBtn').addEventListener('click', startBatch);
    $('#emptyBatchBtn').addEventListener('click', startBatch);
    $('#emptySingleBtn').addEventListener('click', () => pickFolders({ multiple: false, onPick: ([folder]) => openProjectForm(null, folder) }));
    $('#addCategoryBtn').addEventListener('click', () => openCategoryForm(null, () => {}));
    $('#analyzeBtn').addEventListener('click', openAnalysis);
    $('#themeBtn').addEventListener('click', async () => {
      state.theme = state.theme === 'light' ? 'dark' : 'light';
      applyTheme();
      try { await WB.invoke('settings.update', { theme: state.theme }); } catch { /* 忽略 */ }
    });
    $('#winControls').addEventListener('click', (e) => {
      const b = e.target.closest('[data-win]'); if (!b) return;
      WB.invoke('window.control', b.dataset.win).catch(() => {});
    });

    $('#projectList').addEventListener('click', (e) => {
      const row = e.target.closest('.project-row'); if (!row) return;
      const id = row.dataset.id;
      const btn = e.target.closest('[data-action]');
      if (btn) {
        const a = btn.dataset.action;
        if (a === 'start') actStart(id);
        else if (a === 'stop') actStop(id);
        else if (a === 'edit') actEdit(id);
        else if (a === 'delete') actDelete(id);
        return;
      }
      if (state.selectedId !== id) selectProject(id);
    });
    $('#projectList').addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.project-row')) {
        e.preventDefault(); selectProject(e.target.dataset.id);
      }
    });

    $('#categoryNav').addEventListener('click', (e) => {
      const act = e.target.closest('[data-action]');
      if (act) {
        e.stopPropagation();
        const c = catOf(act.dataset.catId); if (!c) return;
        if (act.dataset.action === 'cat-edit') openCategoryForm(c, render);
        else confirmModal({
          title: `删除分类「${c.name}」`, text: '分类下的项目将归入「未分类」，不会被删除。',
          confirmText: '删除', danger: true,
          onConfirm: async () => {
            try { await WB.invoke('category.delete', c.id); if (state.category === c.id) state.category = 'all'; toast('分类已删除', c.name); }
            catch (err) { report(err, '删除失败'); }
          },
        });
        return;
      }
      const item = e.target.closest('[data-cat]'); if (!item) return;
      state.category = item.dataset.cat; render();
    });
    $('#categoryNav').addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.cat-item')) {
        e.preventDefault(); state.category = e.target.dataset.cat; render();
      }
    });

    $('#modalRoot').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#modalRoot').hidden) { closeModal(); return; }
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
      if ((e.key === '/' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) && !typing) {
        e.preventDefault(); $('#globalSearch').focus();
      }
    });
  }

  // ---------------- boot ----------------
  async function boot() {
    await WB.init();
    $('#demoBadge').hidden = WB.mode !== 'demo';
    $('#modeLabel').textContent = WB.mode === 'electron' ? '本地 JSON 存储 · 桌面模式'
      : WB.mode === 'web' ? '本地 JSON 存储 · 浏览器模式' : '演示数据 · 不会保存';
    const q = new URLSearchParams(location.search);
    const THEMES = ['light', 'dark', 'kawaii', 'wild'];
    const urlTheme = THEMES.includes(q.get('theme')) ? q.get('theme') : null;
    try {
      const saved = localStorage.getItem('wb-theme');
      const snap = await WB.invoke('snapshot');
      state.theme = (IS_EMBEDDED && urlTheme) || saved || snap.settings?.theme || 'light';
    } catch { state.theme = (IS_EMBEDDED && urlTheme) || 'light'; }
    applyTheme(IS_EMBEDDED);
    if (IS_EMBEDDED) {
      // 桌面版 IPC 只到主框架，iframe 自己收不到事件；统一由外层 Shell 转发。
      // 内嵌页不再自行订阅，避免同一事件被处理两次（日志重复）。
      window.addEventListener('message', (e) => {
        if (e.source !== window.parent) return;
        const d = e && e.data;
        if (d && d.__wbTheme && THEMES.includes(d.__wbTheme)) {
          state.theme = d.__wbTheme;
          applyTheme(true);
          return;
        }
        if (d && d.__wbEvent) onBackendEvent(d.__wbEvent);
      });
      // iframe 何时加载完成由浏览器决定：主动向父窗口要一次当前主题，避免错过切换消息
      window.parent.postMessage({ __wbThemeRequest: 1 }, '*');
    } else {
      WB.on(onBackendEvent);
    }
    try { state.snapshot = await WB.invoke('snapshot'); } catch (err) { report(err, '无法加载工作台数据'); }
    render(); bind(); renderLogs();
    const first = projects().find((p) => p.status === 'running') || projects()[0];
    if (first) await selectProject(first.id);
  }

  boot();
})();
