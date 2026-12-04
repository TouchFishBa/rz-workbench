'use strict';
/* ============================================================
 * 模块宇宙管理页 · 一切皆可模块
 *
 * 架构遵循单向调用链（避免渲染函数互相调用形成环）：
 *   交互 → act() 写数据 → loadData() → refreshAll() → 各 renderX() 独立读 state
 * 首屏提供导出/导入备份，「需要关注」区置顶显示最近变更与一键撤销。
 * 模块目录与关系图使用实时数据，零外部依赖。
 * ============================================================ */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const KIND_LABEL = { page: '页面', data: '数据', config: '配置', capability: '能力', code: '代码', composite: '组合', workspace: '工作区' };
  const KIND_COLOR = { page: '#6B42B5', data: '#1B62B5', config: '#C2521F', capability: '#1F7A45', code: '#3C4652', composite: '#B0392F', workspace: '#8A6D3B' };
  const PAGE_SIZE = 5;

  function drawRelations(canvas, buttons, links, focus) {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.ceil(bounds.width * ratio);
    canvas.height = Math.ceil(bounds.height * ratio);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.scale(ratio, ratio);
    const css = getComputedStyle(canvas);
    const style = { normal: css.getPropertyValue('--text-3').trim(), selected: css.getPropertyValue('--accent').trim() };
    const boxes = new Map([...buttons].map(([id, button]) => {
      const box = button.getBoundingClientRect();
      return [id, { x: box.left - bounds.left + box.width / 2, y: box.top - bounds.top + box.height / 2,
        halfWidth: box.width / 2, halfHeight: box.height / 2 }];
    }));
    for (const { from, to, type } of links) {
      const a = boxes.get(from), b = boxes.get(to);
      const horizontal = Math.abs(a.x - b.x) > Math.abs(a.y - b.y) * .6;
      const sign = Math.sign(horizontal ? b.x - a.x : b.y - a.y) || 1;
      const x1 = a.x + (horizontal ? sign * a.halfWidth : 0), x2 = b.x - (horizontal ? sign * b.halfWidth : 0);
      const y1 = a.y + (horizontal ? 0 : sign * a.halfHeight), y2 = b.y - (horizontal ? 0 : sign * b.halfHeight);
      const midX = (x1 + x2) / 2, midY = (y1 + y2) / 2;
      const selected = focus === from || focus === to;
      context.strokeStyle = selected ? style.selected : style.normal;
      context.globalAlpha = focus && !selected ? .24 : .9;
      context.lineWidth = selected ? 2 : 1.3;
      context.setLineDash(type === 'dep' ? [] : [4, 4]);
      context.beginPath();
      context.moveTo(x1, y1);
      context.bezierCurveTo(horizontal ? midX : x1, horizontal ? y1 : midY,
        horizontal ? midX : x2, horizontal ? y2 : midY, x2, y2);
      context.stroke();
      const dx = horizontal ? sign : 0, dy = horizontal ? 0 : sign;
      context.setLineDash([]);
      context.beginPath();
      context.moveTo(x2 - dx * 7 + dy * 3, y2 - dy * 7 - dx * 3);
      context.lineTo(x2, y2);
      context.lineTo(x2 - dx * 7 - dy * 3, y2 - dy * 7 + dx * 3);
      context.stroke();
    }
  }

  root.ModuleViews.universe = {
    async render(container, ctx) {
      const cloud = ctx.cloud;
      const state = { scope: null, inspect: null, modules: [], graph: { nodes: [], edges: [] },
        log: [], verify: null, filter: '', kind: '', page: 1, graphFocus: '' };
      let cloudHistory, cloudHistoryError;
      let graphView;

      /**
       * 外壳 shell.js#rpc 已经统一拆过信封：失败抛 Error、成功直接返回数据体。
       * 这里曾经误把「已拆封的结果」再当完整信封判一次，于是每个工具
       * 都恒定抛「操作失败」，首屏直接塌成空态。错误前缀带上工具名，便于定位。
       */
      async function call(tool, args) {
        try {
          return await ctx.rpc('universe.call', { tool, args: args || {}, actor: 'user' });
        } catch (err) {
          throw new Error(`${tool}：${err && err.message ? err.message : err}`);
        }
      }
      async function loadData() {
        const [scope, inspect, modules, graph, log, verify] = await Promise.all([
          ctx.rpc('universe.scope', {}),
          call('inspect_workspace', {}),
          call('list_universe', { includeDeleted: true }),
          call('query_graph', {}),
          call('audit_log', { limit: 60 }),
          call('verify_audit', {}),
        ]);
        state.scope = scope;
        state.inspect = inspect;
        state.modules = modules.items || [];
        state.graph = graph || { nodes: [], edges: [] };
        state.log = log.items || [];
        state.verify = verify || {};
      }
      async function act(tool, args, okMsg) {
        try {
          const data = await call(tool, args);
          UI.toast(okMsg || '已完成', data && data.changeId ? `变更 ${data.changeId} 已记入审计，可撤销` : '', 'ok');
          await loadData();
          refreshAll();
          return data;
        } catch (err) { UI.toast('操作失败', err.message, 'error'); return null; }
      }

      container.innerHTML = `
        <div class="uni-wrap">
          ${cloud ? '' : `<div class="panel uni-toolbar">
            <div class="uni-scope" id="uniScope"></div>
            <div class="uni-actions">
              <button class="btn btn-outline" id="uniExport">${UI.icon('download', 14)} 导出 JSON 备份</button>
              <button class="btn btn-outline" id="uniImport">${UI.icon('upload', 14)} 导入恢复</button>
              <button class="btn btn-outline" id="uniStable">${UI.icon('shield', 14)} 标记稳定点</button>
              <button class="btn btn-outline" id="uniRollback">${UI.icon('refresh', 14)} 回滚上一步</button>
              <button class="btn btn-outline" id="uniStableBack">回到稳定点</button>
              <button class="btn btn-outline" id="uniClear">清空目录</button>
            </div>
          </div>
          <div class="panel uni-attention" id="uniAttention"></div>`}
          <div class="stat-grid" id="uniStats"></div>
          <div class="uni-grid">
            <section class="panel uni-catalog">
              <div class="panel-head"><h2>模块目录</h2>${cloud ? '' : '<span class="hint">页面 / 数据 / 配置 / 能力 / 代码 统一管理</span>'}</div>
              <div class="panel-body">
                <div class="filter-bar">
                  <input class="input grow" type="search" id="uniSearch" placeholder="搜索模块名称、描述或标签" autocomplete="off">
                  <select class="select" id="uniKind" style="min-width:130px"><option value="">全部类型</option></select>
                  ${cloud ? '' : `<button class="btn btn-primary" id="uniAdd">${UI.icon('plus', 14)} 新建模块</button>`}
                </div>
                <div class="table-wrap" id="uniTable"></div>
                <nav class="uni-pagination" aria-label="模块目录分页" hidden>
                  <span class="hint" id="uniPageRange" aria-live="polite"></span>
                  <div class="uni-page-buttons">
                    <button type="button" class="btn btn-outline" id="uniPrev" aria-controls="uniTable">上一页</button>
                    <span class="hint" id="uniPageNumber"></span>
                    <button type="button" class="btn btn-outline" id="uniNext" aria-controls="uniTable">下一页</button>
                  </div>
                </nav>
              </div>
            </section>
            <section class="panel uni-relationships">
              <div class="panel-head"><h2>${cloud ? '模块依赖' : '依赖与代码关系'}</h2><span class="hint" id="uniGraphCount"></span></div>
              <div class="panel-body"><div id="uniGraph"></div></div>
            </section>
          </div>
          <section class="panel" style="margin-top:var(--s4)">
            <div class="panel-head"><h2>${cloud ? '模块变更记录' : '变更审计'}</h2><span class="hint" id="uniChain"></span></div>
            <div class="panel-body"><div id="uniAudit"></div></div>
          </section>
        </div>`;

      // ---------- 渲染层：只读 state，互不调用 ----------
      function renderScope() {
        const s = state.scope || {};
        const box = container.querySelector('#uniScope');
        if (!box) return;
        box.innerHTML = `<span class="tag is-accent">工作区 ${UI.esc(s.scope && s.scope.workspaceId)}</span>
          <span class="tag">用户 ${UI.esc(s.scope && s.scope.userId)}</span>
          <span class="tag">根目录 ${UI.esc(s.scope && s.scope.root)}</span>
          <span class="hint" style="margin-left:8px">${UI.esc(String(s.permission || '').split('\n')[1] || '')}</span>`;
      }
      function renderAttention() {
        const box = container.querySelector('#uniAttention');
        if (!box) return;
        const changes = state.log.filter((e) => e.kind === 'change');
        const undone = new Set(state.log.filter((e) => e.kind === 'undo').map((e) => e.targetChangeId));
        const pending = changes.filter((e) => !undone.has(e.changeId)).slice(-3).reverse();
        const stables = (state.inspect && state.inspect.stables) || [];
        box.innerHTML = `<div class="uni-att-head">${UI.icon('alert', 15)} <b>需要关注</b>
            <span class="hint">最近 ${pending.length} 条未撤销变更${stables.length ? ` · 稳定点 ${stables.length} 个` : ''}</span></div>
          ${pending.length ? `<div class="uni-att-list">${pending.map((e) => `
            <div class="uni-att-row ${e.status === 'failed' ? 'is-err' : ''}">
              <span class="tag">#${e.seq}</span>
              <b>${UI.esc(e.tool)}</b>
              <span>${UI.esc(e.reason || e.targets.map((t) => t.target).join('、'))}</span>
              <span class="hint">${UI.esc(UI.fmtDate(e.at))} · ${UI.esc(e.actor)}</span>
              <button class="mini-btn" data-undo="${UI.esc(e.changeId)}" title="撤销这条变更">${UI.icon('refresh', 13)}</button>
            </div>`).join('')}</div>` : '<div class="hint" style="margin-top:8px">暂无待处理变更，所有写入都在审计链里。</div>'}`;
        box.querySelectorAll('[data-undo]').forEach((b) => b.addEventListener('click', () => act('undo_change', { changeId: b.dataset.undo, reason: '从管理页撤销' }, '已撤销')));
      }
      function renderStats() {
        const box = container.querySelector('#uniStats');
        if (!box) return;
        const st = (state.inspect && state.inspect.stats) || { total: 0, byKind: {} };
        const g = (state.inspect && state.inspect.graph) || { nodes: 0, edges: 0 };
        const cells = cloud ? [
          ['模块总数', st.total, 'is-accent'], ['系统页面', st.byKind.page || 0, ''],
          ['数据模块', st.byKind.data || 0, ''], ['模块依赖', g.edges, 'is-income'],
        ] : [
          ['模块总数', st.total, 'is-accent'], ['页面模块', st.byKind.page || 0, ''],
          ['代码模块', st.byKind.code || 0, ''], ['依赖 / 引用边', g.edges, 'is-income'],
        ];
        box.innerHTML = cells.map(([label, val, cls]) => `<div class="stat-card"><span class="lbl">${label}</span><b class="val ${cls}">${val}</b><span class="sub">当前工作区</span></div>`).join('');
      }
      function renderKindOptions() {
        const sel = container.querySelector('#uniKind');
        if (!sel || sel.dataset.ready) return;
        const kinds = cloud ? ['page', 'data'] : Object.keys(KIND_LABEL);
        sel.innerHTML = `<option value="">全部类型</option>${kinds.map((k) => `<option value="${k}">${KIND_LABEL[k]}</option>`).join('')}`;
        sel.dataset.ready = '1';
      }
      function renderModules() {
        renderKindOptions();
        const box = container.querySelector('#uniTable');
        if (!box) return;
        const q = state.filter.toLowerCase();
        const list = state.modules.filter((m) => (!state.kind || m.kind === state.kind)
          && (!q || (m.name + ' ' + (m.description || '') + ' ' + (m.tags || []).join(' ')).toLowerCase().includes(q)));
        const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
        state.page = Math.max(1, Math.min(state.page, pageCount));
        const start = (state.page - 1) * PAGE_SIZE;
        const page = list.slice(start, start + PAGE_SIZE);
        container.querySelector('.uni-pagination').hidden = !list.length;
        container.querySelector('#uniPrev').disabled = state.page === 1;
        container.querySelector('#uniNext').disabled = state.page === pageCount;
        container.querySelector('#uniPageRange').textContent = `${start + 1}–${start + page.length} / ${list.length} 项`;
        container.querySelector('#uniPageNumber').textContent = `${state.page} / ${pageCount}`;
        if (!list.length) { box.innerHTML = UI.empty('没有匹配的模块', cloud ? '试试其他关键词或类型。' : '换个关键词，或点「新建模块」创建一个。'); return; }
        box.innerHTML = `<table class="data-table uni-table">
          <colgroup><col class="c-name"><col class="c-kind"><col class="c-status">${cloud ? '' : '<col class="c-act">'}</colgroup>
          <thead><tr><th>名称</th><th>类型</th><th>状态</th>${cloud ? '' : '<th></th>'}</tr></thead>
          <tbody>${page.map((m) => `<tr>
            <td><button type="button" class="uni-name" data-detail="${UI.esc(m.id)}" title="${UI.esc(m.name)} · 查看关系">${UI.esc(m.name)}</button>${m.description ? `<div class="uni-desc" title="${UI.esc(m.description)}">${UI.esc(m.description)}</div>` : ''}</td>
            <td><span class="tag" style="white-space:nowrap;color:${KIND_COLOR[m.kind] || '#555'}">${UI.esc(KIND_LABEL[m.kind] || m.kind)}</span></td>
            <td><span class="tag ${m.status === 'enabled' ? 'is-ok' : m.status === 'deleted' ? 'is-err' : ''}" style="white-space:nowrap">${UI.esc(m.status)}</span></td>
            ${cloud ? '' : `<td><div class="row-actions">
              <button class="mini-btn" data-ren="${UI.esc(m.id)}" title="重命名">${UI.icon('edit', 13)}</button>
              ${m.status === 'deleted'
                ? `<button class="mini-btn" data-restore="${UI.esc(m.id)}" title="恢复">${UI.icon('refresh', 13)}</button>`
                : `<button class="mini-btn danger" data-del="${UI.esc(m.id)}" title="删除">${UI.icon('trash', 13)}</button>`}
            </div></td>`}</tr>`).join('')}</tbody></table>`;
        box.querySelectorAll('[data-ren]').forEach((b) => b.addEventListener('click', () => openRename(b.dataset.ren)));
        box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => openDelete(b.dataset.del)));
        box.querySelectorAll('[data-restore]').forEach((b) => b.addEventListener('click', () => act('restore_module', { id: b.dataset.restore }, '已恢复模块')));
        box.querySelectorAll('[data-detail]').forEach((b) => b.addEventListener('click', () => graphView?.select(b.dataset.detail, true)));
      }
      function renderGraph() {
        const box = container.querySelector('#uniGraph');
        if (!box) return;
        const g = state.graph || { nodes: [], edges: [] };
        if (graphView?.data === g) return;
        graphView?.dispose();
        graphView = null;
        container.querySelector('#uniGraphCount').textContent = `${g.nodes.length} 个模块 · ${g.edges.length} 条关系`;
        if (!g.nodes.length) { box.innerHTML = '<div class="hint">还没有模块节点。</div>'; return; }
        const nodes = new Map(g.nodes.map((node) => [node.id, node]));
        const links = [];
        for (const edge of g.edges) {
          if (!nodes.has(edge.from)) continue;
          let to = edge.to;
          if (edge.type === 'external' || !nodes.has(to)) {
            to = `external:${edge.to}`;
            if (!nodes.has(to)) nodes.set(to, { id: to, name: edge.to, kind: 'external' });
          }
          links.push({ ...edge, to });
        }
        const labels = { ...KIND_LABEL, external: '外部引用' };
        const groups = new Map(Object.keys(labels).map((kind) => [kind, []]));
        for (const node of nodes.values()) {
          const kind = groups.has(node.kind) ? node.kind : 'other';
          if (!groups.has(kind)) groups.set(kind, []);
          groups.get(kind).push(node);
        }
        box.innerHTML = `<div class="uni-graph-legend">
            <span><i></i> 模块依赖</span>${cloud ? '' : '<span><i class="dashed"></i> 代码引用</span>'}
          </div>
          <div class="uni-graph-stage">
            <canvas aria-hidden="true"></canvas>
            <div class="uni-graph-scroll" tabindex="0" aria-label="模块关系图">
              <div class="uni-graph-groups">${[...groups].filter(([, list]) => list.length).map(([kind, list]) => `
                <section class="uni-graph-group" aria-label="${UI.esc(labels[kind] || '其他')}">
                  <h3>${UI.esc(labels[kind] || '其他')}</h3>
                  ${list.map((node) => `<button type="button" class="uni-graph-node${node.status === 'deleted' ? ' is-deleted' : ''}"
                    data-node="${UI.esc(node.id)}" title="${UI.esc(node.name)}" aria-pressed="false">${UI.esc(node.name)}</button>`).join('')}
                </section>`).join('')}</div>
            </div>
          </div>
          <div class="uni-graph-detail" aria-live="polite" hidden></div>`;
        const canvas = box.querySelector('canvas');
        const viewport = box.querySelector('.uni-graph-scroll');
        const detail = box.querySelector('.uni-graph-detail');
        const buttons = new Map([...box.querySelectorAll('[data-node]')].map((button) => [button.dataset.node, button]));
        let frame;
        function queueDraw() {
          if (frame !== undefined) return;
          frame = requestAnimationFrame(() => {
            frame = undefined;
            if (!canvas.isConnected) { dispose(); return; }
            drawRelations(canvas, buttons, links, state.graphFocus);
          });
        }
        const resize = new ResizeObserver(queueDraw);
        const theme = new MutationObserver(queueDraw);
        resize.observe(viewport);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        viewport.addEventListener('scroll', queueDraw, { passive: true });
        function dispose() {
          resize.disconnect();
          theme.disconnect();
          if (frame !== undefined) cancelAnimationFrame(frame);
        }
        function select(id, reveal = false) {
          state.graphFocus = nodes.has(id) ? id : '';
          for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === state.graphFocus));
          const node = nodes.get(state.graphFocus);
          detail.hidden = !node;
          if (node) {
            const related = links.filter((link) => link.from === id || link.to === id);
            detail.innerHTML = `<strong>${UI.esc(node.name)}</strong>${related.length
              ? `<ul>${related.map((link) => {
                const outgoing = link.from === id;
                const target = nodes.get(outgoing ? link.to : link.from);
                const label = link.type === 'dep' ? (outgoing ? '依赖' : '被依赖') : (outgoing ? '引用' : '被引用');
                return `<li><span>${label}</span><button type="button" data-related="${UI.esc(target.id)}"
                  title="${UI.esc(link.via || target.name)}">${UI.esc(target.name)}</button></li>`;
              }).join('')}</ul>` : `<p class="hint">${cloud ? '这个模块暂无已登记的依赖。' : '这个模块暂无依赖或代码引用。'}</p>`}`;
            if (reveal) {
              const area = viewport.getBoundingClientRect(), button = buttons.get(id).getBoundingClientRect();
              if (button.top < area.top) viewport.scrollTop += button.top - area.top;
              else if (button.bottom > area.bottom) viewport.scrollTop += button.bottom - area.bottom;
            }
          }
          queueDraw();
        }
        for (const [id, button] of buttons) button.addEventListener('click', () => select(id));
        detail.addEventListener('click', (event) => {
          const id = event.target.closest('[data-related]')?.dataset.related;
          if (id) { select(id, true); buttons.get(id).focus({ preventScroll: true }); }
        });
        graphView = { data: g, select, dispose };
        select(state.graphFocus);
      }
      function renderAudit() {
        const box = container.querySelector('#uniAudit');
        const chain = container.querySelector('#uniChain');
        if (!box) return;
        if (cloud) {
          const names = { create: '创建', update: '更新', delete: '删除' };
          chain.textContent = cloudHistory?.length ? `最近 ${cloudHistory.length} 条` : '';
          if (cloudHistoryError) box.textContent = '变更记录暂时无法加载。';
          else if (!cloudHistory) box.textContent = '正在读取变更记录…';
          else if (!cloudHistory.length) box.textContent = '还没有变更记录。';
          else box.innerHTML = `<ul class="cloud-project-list">${cloudHistory.map(event => `<li><div>
            <span class="tag">${UI.esc(names[event.operation] || '变更')}</span><strong>${UI.esc(event.name)}</strong>
            <span class="hint">版本 ${UI.esc(event.revision)}${event.byAgent ? ' · Agent' : ''}${event.undone ? ' · 已撤回' : ''}</span>
          </div></li>`).join('')}</ul>`;
          return;
        }
        const v = state.verify || {};
        if (chain) chain.textContent = v.integrity === 'intact' ? `哈希链完整 · ${v.length || 0} 条事件` : '审计链校验失败';
        const list = state.log.slice().reverse();
        if (!list.length) { box.innerHTML = '<div class="hint">还没有变更记录。</div>'; return; }
        box.innerHTML = `<div class="uni-timeline">${list.map((e) => `
          <div class="uni-event ${e.kind}">
            <span class="tag">#${e.seq}</span>
            <span class="tag ${e.kind === 'stable' ? 'is-ok' : e.kind === 'undo' ? 'is-info' : ''}">${UI.esc(e.kind)}</span>
            <b>${UI.esc(e.tool)}</b>
            <span>${UI.esc(e.reason || (e.targets || []).map((t) => t.target).join('、') || e.label || '')}</span>
            <span class="hint">${UI.esc(UI.fmtDate(e.at))} · ${UI.esc(e.actor)} · ${UI.esc(String(e.hash || '').slice(0, 8))}</span>
          </div>`).join('')}</div>`;
      }
      // 统一刷新入口：渲染函数之间不互相调用
      function refreshAll({ auditOnly = false } = {}) {
        if (!auditOnly) {
          renderScope(); renderAttention(); renderStats();
          renderModules(); renderGraph();
        }
        renderAudit();
      }

      // ---------- 交互 ----------
      function openCreate() {
        const kinds = Object.keys(KIND_LABEL).map((k) => `<option value="${k}">${KIND_LABEL[k]}</option>`).join('');
        const m = UI.modal({
          eyebrow: '模块宇宙', title: '新建模块',
          subtitle: '页面、数据、配置、能力、代码都是同一种模块；创建会记入审计链，可随时撤销。',
          body: `<div class="field"><label class="field-label">类型</label><select class="select" id="umKind">${kinds}</select></div>
            <div class="field"><label class="field-label">名称 *</label><input class="input" id="umName" placeholder="例如：周报生成页"></div>
            <div class="field"><label class="field-label">说明</label><input class="input" id="umDesc" placeholder="这个模块是做什么的"></div>
            <div class="field"><label class="field-label">关联文件（相对路径，逗号分隔）</label><input class="input" id="umFiles" placeholder="renderer/modules/weekly.js"></div>
            <div class="field"><label class="field-label">依赖模块 id（逗号分隔）</label><input class="input" id="umDeps" placeholder="um_sys_agent"></div>
            <div class="hint">只能引用当前工作区内的相对路径；绝对路径、跨盘与审计目录会被拒绝。</div>`,
          footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>创建</button></div>`,
        });
        m.foot.querySelector('[data-no]').addEventListener('click', UI.closeModal);
        m.foot.querySelector('[data-yes]').addEventListener('click', async () => {
          const name = m.body.querySelector('#umName').value.trim();
          if (!name) { UI.toast('还差一点', '请填写模块名称', 'error'); return; }
          const split = (id) => m.body.querySelector(id).value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
          UI.closeModal();
          await act('create_module', {
            kind: m.body.querySelector('#umKind').value, name,
            description: m.body.querySelector('#umDesc').value.trim(),
            files: split('#umFiles'), deps: split('#umDeps'), reason: '从模块宇宙管理页创建',
          }, '模块已创建');
        });
      }
      function openRename(id) {
        const m = UI.modal({
          eyebrow: '模块宇宙', title: '重命名模块',
          body: `<div class="field"><label class="field-label">新名称</label><input class="input" id="umNew"></div>`,
          footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>保存</button></div>`,
        });
        m.foot.querySelector('[data-no]').addEventListener('click', UI.closeModal);
        m.foot.querySelector('[data-yes]').addEventListener('click', async () => {
          const name = m.body.querySelector('#umNew').value.trim();
          if (!name) { UI.toast('还差一点', '名称不能为空', 'error'); return; }
          UI.closeModal();
          await act('rename_module', { id, name }, '已重命名');
        });
        setTimeout(() => m.body.querySelector('#umNew').focus(), 30);
      }
      async function openDelete(id) {
        const yes = await UI.confirm('删除这个模块？', '软删除，之后可在目录里恢复；仍有依赖方时需要级联停用。', { danger: true, yes: '删除' });
        if (!yes) return;
        const r = await call('delete_module', { id, force: true, reason: '从管理页删除' }).catch((e) => ({ __err: e.message }));
        if (r && r.__err) { UI.toast('删除失败', r.__err, 'error'); return; }
        UI.toast('已删除', r && r.changeId ? `变更 ${r.changeId} 可撤销` : '', 'ok');
        await loadData(); refreshAll();
      }
      async function doExport() {
        try {
          const data = await ctx.rpc('universe.export', {});
          UI.download(`mydesk-universe-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2));
          UI.toast('备份已导出', `${(data.modules.modules || []).length} 个模块 + ${(data.audit.events || []).length} 条审计`);
        } catch (err) { UI.toast('导出失败', err.message, 'error'); }
      }
      async function doImport() {
        const file = await UI.pickFile('application/json,.json');
        if (!file) return;
        let data;
        try { data = JSON.parse(file.text); } catch { UI.toast('导入失败', '文件不是合法 JSON', 'error'); return; }
        const yes = await UI.confirm('导入并覆盖模块目录？', '当前目录会被备份内容替换；这次导入本身也是一条可撤销的变更。', { danger: true, yes: '确认导入' });
        if (!yes) return;
        try { await ctx.rpc('universe.import', { backup: data }); UI.toast('导入完成'); await loadData(); refreshAll(); }
        catch (err) { UI.toast('导入失败', err.message, 'error'); }
      }
      async function doClear() {
        const yes = await UI.confirm('清空模块目录？', '所有模块定义会被移除（业务数据不动）。此操作本身可撤销，建议先导出备份。', { danger: true, yes: '清空', warn: '清空后可用「回滚上一步」恢复。' });
        if (!yes) return;
        try {
          await ctx.rpc('universe.import', { backup: { modules: { version: 1, seq: 0, modules: [] } } });
          UI.toast('目录已清空'); await loadData(); refreshAll();
        } catch (err) { UI.toast('清空失败', err.message, 'error'); }
      }

      if (!cloud) {
        container.querySelector('#uniAdd').addEventListener('click', openCreate);
        container.querySelector('#uniExport').addEventListener('click', doExport);
        container.querySelector('#uniImport').addEventListener('click', doImport);
        container.querySelector('#uniClear').addEventListener('click', doClear);
        container.querySelector('#uniStable').addEventListener('click', () => act('mark_stable', { label: '手动稳定点' }, '稳定点已记录'));
        container.querySelector('#uniRollback').addEventListener('click', () => act('rollback_changes', { steps: 1, reason: '从管理页回滚上一步' }, '已回滚一步'));
        container.querySelector('#uniStableBack').addEventListener('click', () => act('rollback_changes', { toStable: true, reason: '回到上一稳定点' }, '已回到稳定点'));
      }
      container.querySelector('#uniPrev').addEventListener('click', () => { state.page -= 1; refreshAll(); });
      container.querySelector('#uniNext').addEventListener('click', () => { state.page += 1; refreshAll(); });
      container.querySelector('#uniSearch').addEventListener('input', UI.debounce((e) => {
        state.filter = e.target.value.trim();
        state.page = 1;
        refreshAll();
      }, 200));
      container.querySelector('#uniKind').addEventListener('change', (e) => {
        state.kind = e.target.value;
        state.page = 1;
        refreshAll();
      });

      if (cloud) {
        state.graph = await ctx.rpc('universe.summary');
        state.modules = state.graph.nodes;
        const byKind = { page: 0, data: 0 };
        for (const row of state.modules) byKind[row.kind]++;
        state.inspect = { stats: { total: state.modules.length, byKind }, graph: { edges: state.graph.edges.length } };
      } else await loadData();
      if (ctx.isStale()) return;
      refreshAll();
      if (cloud) {
        try { cloudHistory = await ctx.rpc('universe.history'); }
        catch { cloudHistoryError = true; }
        if (!ctx.isStale()) refreshAll({ auditOnly: true });
      }
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
