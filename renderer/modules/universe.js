'use strict';
/* ============================================================
 * 模块宇宙管理页 · 一切皆可模块
 *
 * 架构遵循单向调用链（避免渲染函数互相调用形成环）：
 *   交互 → act() 写数据 → loadData() → refreshAll() → 各 renderX() 独立读 state
 * 首屏提供导出/导入备份，「需要关注」区置顶显示最近变更与一键撤销。
 * 全内联、SVG 图标与依赖图，零外部依赖。
 * ============================================================ */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const KIND_LABEL = { page: '页面', data: '数据', config: '配置', capability: '能力', code: '代码', composite: '组合', workspace: '工作区' };
  const KIND_COLOR = { page: '#6B42B5', data: '#1B62B5', config: '#C2521F', capability: '#1F7A45', code: '#3C4652', composite: '#B0392F', workspace: '#8A6D3B' };

  root.ModuleViews.universe = {
    async render(container, ctx) {
      const state = { scope: null, inspect: null, modules: [], graph: { nodes: [], edges: [] }, log: [], verify: null, filter: '', kind: '' };

      async function call(tool, args) {
        const r = await ctx.rpc('universe.call', { tool, args: args || {}, actor: 'user' });
        if (!r || !r.success) throw new Error((r && r.error && r.error.message) || '操作失败');
        return r.data;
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
          <div class="panel uni-toolbar">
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
          <div class="panel uni-attention" id="uniAttention"></div>
          <div class="stat-grid" id="uniStats"></div>
          <div class="uni-grid">
            <section class="panel">
              <div class="panel-head"><h2>模块目录</h2><span class="hint">页面 / 数据 / 配置 / 能力 / 代码 统一管理</span></div>
              <div class="panel-body">
                <div class="filter-bar">
                  <input class="input grow" type="search" id="uniSearch" placeholder="搜索模块名称、描述或标签" autocomplete="off">
                  <select class="select" id="uniKind" style="min-width:130px"><option value="">全部类型</option></select>
                  <button class="btn btn-primary" id="uniAdd">${UI.icon('plus', 14)} 新建模块</button>
                </div>
                <div class="table-wrap" id="uniTable"></div>
              </div>
            </section>
            <section class="panel">
              <div class="panel-head"><h2>依赖与代码关系</h2><span class="hint">空间可组合</span></div>
              <div class="panel-body"><div id="uniGraph"></div></div>
            </section>
          </div>
          <section class="panel" style="margin-top:var(--s4)">
            <div class="panel-head"><h2>变更审计</h2><span class="hint" id="uniChain"></span></div>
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
        const cells = [
          ['模块总数', st.total, 'is-accent'], ['页面模块', st.byKind.page || 0, ''],
          ['代码模块', st.byKind.code || 0, ''], ['依赖 / 引用边', g.edges, 'is-income'],
        ];
        box.innerHTML = cells.map(([label, val, cls]) => `<div class="stat-card"><span class="lbl">${label}</span><b class="val ${cls}">${val}</b><span class="sub">当前工作区</span></div>`).join('');
      }
      function renderKindOptions() {
        const sel = container.querySelector('#uniKind');
        if (!sel || sel.dataset.ready) return;
        sel.innerHTML = `<option value="">全部类型</option>${Object.keys(KIND_LABEL).map((k) => `<option value="${k}">${KIND_LABEL[k]}</option>`).join('')}`;
        sel.dataset.ready = '1';
      }
      function renderModules() {
        renderKindOptions();
        const box = container.querySelector('#uniTable');
        if (!box) return;
        const q = state.filter.toLowerCase();
        const list = state.modules.filter((m) => (!state.kind || m.kind === state.kind)
          && (!q || (m.name + ' ' + (m.description || '') + ' ' + (m.tags || []).join(' ')).toLowerCase().includes(q)));
        if (!list.length) { box.innerHTML = UI.empty('没有匹配的模块', '换个关键词，或点「新建模块」创建一个。'); return; }
        box.innerHTML = `<table class="data-table"><thead><tr><th>名称</th><th>类型</th><th>状态</th><th>依赖</th><th>关联文件</th><th></th></tr></thead>
          <tbody>${list.map((m) => `<tr>
            <td><b>${UI.esc(m.name)}</b><div class="hint">${UI.esc(m.description || '')}</div></td>
            <td><span class="tag" style="color:${KIND_COLOR[m.kind] || '#555'}">${UI.esc(KIND_LABEL[m.kind] || m.kind)}</span></td>
            <td><span class="tag ${m.status === 'enabled' ? 'is-ok' : m.status === 'deleted' ? 'is-err' : ''}">${UI.esc(m.status)}</span></td>
            <td class="hint">${m.deps && m.deps.length ? UI.esc(m.deps.length + ' 个') : '—'}</td>
            <td class="hint">${m.files && m.files.length ? UI.esc(m.files.slice(0, 2).join('、')) : '—'}</td>
            <td><div class="row-actions">
              <button class="mini-btn" data-ren="${UI.esc(m.id)}" title="重命名">${UI.icon('edit', 13)}</button>
              ${m.status === 'deleted'
                ? `<button class="mini-btn" data-restore="${UI.esc(m.id)}" title="恢复">${UI.icon('refresh', 13)}</button>`
                : `<button class="mini-btn danger" data-del="${UI.esc(m.id)}" title="删除">${UI.icon('trash', 13)}</button>`}
            </div></td></tr>`).join('')}</tbody></table>`;
        box.querySelectorAll('[data-ren]').forEach((b) => b.addEventListener('click', () => openRename(b.dataset.ren)));
        box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => openDelete(b.dataset.del)));
        box.querySelectorAll('[data-restore]').forEach((b) => b.addEventListener('click', () => act('restore_module', { id: b.dataset.restore }, '已恢复模块')));
      }
      function graphSvg(nodes, edges) {
        const kinds = Object.keys(KIND_LABEL).filter((k) => nodes.some((n) => n.kind === k));
        const colW = 150, rowH = 34, pad = 16;
        const pos = new Map();
        kinds.forEach((k, ci) => {
          nodes.filter((n) => n.kind === k).slice(0, 12).forEach((n, ri) => {
            pos.set(n.id, { x: pad + ci * colW, y: pad + ri * rowH });
          });
        });
        const w = pad * 2 + Math.max(1, kinds.length) * colW;
        const h = pad * 2 + Math.max(1, Math.max(...kinds.map((k) => nodes.filter((n) => n.kind === k).length), 1)) * rowH;
        const lines = edges.filter((e) => pos.has(e.from) && pos.has(e.to)).slice(0, 60).map((e) => {
          const a = pos.get(e.from), b = pos.get(e.to);
          return `<line x1="${a.x + 132}" y1="${a.y + 11}" x2="${b.x}" y2="${b.y + 11}" stroke="var(--border)" stroke-width="1.2" ${e.type === 'dep' ? '' : 'stroke-dasharray="3 3"'}><title>${UI.esc(e.type)}</title></line>`;
        }).join('');
        const rects = [...pos.entries()].map(([id, p]) => {
          const n = nodes.find((x) => x.id === id) || {};
          return `<g><rect x="${p.x}" y="${p.y}" width="132" height="23" rx="5" fill="var(--panel)" stroke="${KIND_COLOR[n.kind] || '#888'}" stroke-width="1.2" opacity="${n.status === 'deleted' ? '.45' : '1'}"/>
            <text x="${p.x + 7}" y="${p.y + 15}" font-size="10.5" fill="var(--text)">${UI.esc(String(n.name || id).slice(0, 15))}</text><title>${UI.esc(n.name + ' · ' + (KIND_LABEL[n.kind] || n.kind))}</title></g>`;
        }).join('');
        const heads = kinds.map((k, ci) => `<text x="${pad + ci * colW}" y="${h - 3}" font-size="9.5" fill="var(--text-3)">${UI.esc(KIND_LABEL[k])}</text>`).join('');
        return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${Math.min(320, h)}" role="img" aria-label="模块依赖图" style="max-width:100%">${lines}${rects}${heads}</svg>`;
      }
      function renderGraph() {
        const box = container.querySelector('#uniGraph');
        if (!box) return;
        const g = state.graph || { nodes: [], edges: [] };
        if (!g.nodes.length) { box.innerHTML = '<div class="hint">还没有模块节点。</div>'; return; }
        box.innerHTML = graphSvg(g.nodes, g.edges)
          + `<div class="hint" style="margin-top:8px">${g.nodes.length} 个节点 · ${g.edges.length} 条边（实线=依赖，虚线=代码引用）</div>`;
      }
      function renderAudit() {
        const box = container.querySelector('#uniAudit');
        const chain = container.querySelector('#uniChain');
        if (!box) return;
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
      function refreshAll() {
        renderScope(); renderAttention(); renderStats();
        renderModules(); renderGraph(); renderAudit();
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

      container.querySelector('#uniAdd').addEventListener('click', openCreate);
      container.querySelector('#uniExport').addEventListener('click', doExport);
      container.querySelector('#uniImport').addEventListener('click', doImport);
      container.querySelector('#uniClear').addEventListener('click', doClear);
      container.querySelector('#uniStable').addEventListener('click', () => act('mark_stable', { label: '手动稳定点' }, '稳定点已记录'));
      container.querySelector('#uniRollback').addEventListener('click', () => act('rollback_changes', { steps: 1, reason: '从管理页回滚上一步' }, '已回滚一步'));
      container.querySelector('#uniStableBack').addEventListener('click', () => act('rollback_changes', { toStable: true, reason: '回到上一稳定点' }, '已回到稳定点'));
      // 交互只改 state，统一交给 refreshAll() 调度，渲染函数之间不互相调用
      container.querySelector('#uniSearch').addEventListener('input', UI.debounce((e) => { state.filter = e.target.value.trim(); refreshAll(); }, 200));
      container.querySelector('#uniKind').addEventListener('change', (e) => { state.kind = e.target.value; refreshAll(); });

      await loadData();
      if (ctx.isStale()) return;
      refreshAll();
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
