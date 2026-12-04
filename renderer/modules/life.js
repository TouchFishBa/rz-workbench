'use strict';
/* 模块界面 · 生活琐事日志：事件模板 / 时间线 / 搜索与标签筛选 / 编辑删除 */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const mid = 'life';

  root.ModuleViews.life = {
    async render(container, ctx) {
      const schema = ctx.module.schema;
      const templates = ctx.module.templates || [];
      const f = { search: '', tag: '' };
      let items = [];

      container.innerHTML = `
        <div class="filter-bar">
          <input class="input grow" type="search" id="lifeSearch" placeholder="搜索标题、地点、参与人或描述" autocomplete="off">
          <span class="count" id="lifeCount"></span>
        </div>
        <div class="tag-picker" id="lifeTags"></div>
        <div class="section-title"><h2>快速记录</h2><span class="hint">点模板会自动填好常用字段</span></div>
        <div class="template-row" id="lifeTemplates">
          ${templates.map((t) => `<button class="template-btn" data-tpl="${UI.esc(t.id)}" title="${UI.esc(t.description)}">${UI.icon(t.icon || 'list', 14)} ${UI.esc(t.name)}</button>`).join('')}
          <button class="template-btn" id="lifeBlank">${UI.icon('plus', 14)} 空白记录</button>
        </div>
        <div class="section-title"><h2>时间线</h2><span class="hint">按发生时间倒序</span></div>
        <div id="lifeTimeline"></div>`;

      ctx.setActions(`
        <button class="btn btn-outline" id="lifeClear">清空示例</button>
        <button class="btn btn-outline" id="lifeImport">导入 JSON</button>
        <button class="btn btn-outline" id="lifeExport">${UI.icon('download', 14)} 导出 JSON</button>
        <button class="btn btn-primary" id="lifeAdd">${UI.icon('plus', 14)} 新增事件</button>`, (box) => {
        box.querySelector('#lifeAdd').addEventListener('click', () => edit(null));
        box.querySelector('#lifeExport').addEventListener('click', doExport);
        box.querySelector('#lifeImport').addEventListener('click', doImport);
        box.querySelector('#lifeClear').addEventListener('click', async () => {
          const yes = await UI.confirm('清空示例数据？', '只删除带示例标记的事件，你自己记录的不受影响。', { danger: true, yes: '清空示例' });
          if (!yes) return;
          try { await ctx.rpc('module.clearSamples', { moduleId: mid }); UI.toast('示例已清空'); ctx.refresh(); }
          catch (err) { UI.toast('清空失败', err.message, 'error'); }
        });
      });

      async function load() {
        const params = { sortDir: 'desc', limit: 10000 };
        if (f.search) params.search = f.search;
        if (f.tag) params.tags = f.tag;
        const r = await ctx.rpc('module.query', { moduleId: mid, params });
        const all = r.allTags ? null : await ctx.rpc('module.query', { moduleId: mid, params: { limit: 10000 } });
        if (ctx.isStale()) return;
        items = r.items || [];
        const tags = r.allTags || U.unique((all?.items || []).flatMap((x) => U.splitTags(x.tags))).sort();
        container.querySelector('#lifeTags').innerHTML = `<button class="${f.tag ? '' : 'is-active'}" data-tag="">全部标签</button>` +
          tags.map((t) => `<button class="${f.tag === t ? 'is-active' : ''}" data-tag="${UI.esc(t)}">${UI.esc(t)}</button>`).join('');
        container.querySelector('#lifeTags').querySelectorAll('[data-tag]').forEach((b) => b.addEventListener('click', () => { f.tag = b.dataset.tag; load(); }));
        container.querySelector('#lifeCount').textContent = `${r.total} 件事`;
        const groups = r.timeline || [];
        container.querySelector('#lifeTimeline').innerHTML = groups.length
          ? `<div class="timeline">${groups.map(groupHtml).join('')}</div>`
          : UI.empty(f.search || f.tag ? '没有匹配的事件' : '还没有生活记录',
            f.search || f.tag ? '换个关键词或标签试试。' : '点上方模板快速记一件事，或者直接跟助理说「记一下今天去爬山」。',
            `<button class="btn btn-primary" id="lifeEmptyAdd">新增事件</button>`);
        const ea = container.querySelector('#lifeEmptyAdd');
        if (ea) ea.addEventListener('click', () => edit(null));
        container.querySelector('#lifeTimeline').querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => edit(items.find((x) => x.id === b.dataset.edit))));
        container.querySelector('#lifeTimeline').querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
          const item = items.find((x) => x.id === b.dataset.del);
          const yes = await UI.confirm('删除这条事件？', `将删除「<strong>${UI.esc(item.title)}</strong>」，无法撤销。`, { danger: true, yes: '删除' });
          if (!yes) return;
          try { await ctx.rpc('module.mutate', { moduleId: mid, action: 'delete', payload: { id: item.id }, expectedVersion: item.cloudVersion }); UI.toast('已删除'); load(); ctx.refresh(); }
          catch (err) { UI.toast('删除失败', err.message, 'error'); }
        }));
      }

      function groupHtml(g) {
        return `<div class="tl-day"><span class="tl-date">${UI.esc(g.label)}</span>
          ${g.items.map((x) => `<div class="tl-item">
            <div class="tl-main">
              <div class="tl-title">${UI.esc(x.title)}</div>
              <div class="tl-meta">
                <span>${UI.esc(UI.fmtDate(x.occurredAt)).slice(11)}</span>
                ${x.location ? `<span>${UI.icon('clock', 11)} ${UI.esc(x.location)}</span>` : ''}
                ${U.splitTags(x.participants).length ? `<span>参与：${UI.esc(U.splitTags(x.participants).join('、'))}</span>` : ''}
              </div>
              ${x.description ? `<div class="tl-desc">${UI.esc(x.description)}</div>` : ''}
              ${U.splitTags(x.tags).length ? `<div style="margin-top:8px">${UI.tagRow(x.tags, 'is-info')}</div>` : ''}
            </div>
            <div class="row-actions">
              <button class="mini-btn" data-edit="${UI.esc(x.id)}" title="编辑">${UI.icon('edit')}</button>
              <button class="mini-btn danger" data-del="${UI.esc(x.id)}" title="删除">${UI.icon('trash')}</button>
            </div>
          </div>`).join('')}
        </div>`;
      }

      function templateValues(tpl) {
        if (!tpl) return { occurredAt: Date.now(), participants: ['自己'], tags: [] };
        const v = { occurredAt: Date.now() };
        for (const [k, val] of Object.entries(tpl.fields || {})) v[k] = U.clone(val);
        return v;
      }
      async function edit(item, tpl) {
        const payload = await UI.formModal(schema, item || templateValues(tpl), {
          title: item ? '编辑事件' : (tpl ? `${tpl.name} · 新增事件` : '新增生活事件'),
          subtitle: item ? '' : (tpl ? tpl.description : '记录发生了什么、在哪、和谁。'), wide: true,
          onSave: data => ctx.rpc('module.mutate', { moduleId: mid, action: item ? 'update' : 'create',
            expectedVersion: item?.cloudVersion, payload: item ? { id: item.id, patch: data } : data }),
        });
        if (!payload) return;
        try {
          UI.toast(item ? '已更新' : '已记下'); load(); ctx.refresh();
        } catch (err) { UI.toast('保存失败', err.message, 'error'); }
      }
      async function doExport() {
        try {
          const r = await ctx.rpc('module.export', { moduleId: mid });
          UI.download(`life-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ format: 'life', exportedAt: Date.now(), items: r.items }, null, 2));
          UI.toast('已导出', `${r.items.length} 件事件`);
        } catch (err) { UI.toast('导出失败', err.message, 'error'); }
      }
      async function doImport() {
        const file = await UI.pickFile();
        if (!file) return;
        let data;
        try { data = JSON.parse(file.text); } catch { UI.toast('导入失败', '文件不是合法 JSON', 'error'); return; }
        const records = Array.isArray(data) ? data : (data.items || data.records);
        if (!Array.isArray(records)) { UI.toast('导入失败', '缺少 items 数组', 'error'); return; }
        const yes = await UI.confirm('导入事件？', `将追加 <strong>${records.length}</strong> 条记录。`, { yes: '确认导入' });
        if (!yes) return;
        try {
          const r = await ctx.rpc('module.import', { moduleId: mid, records, mode: 'merge' });
          UI.toast('导入完成', `成功 ${r.imported} 条${r.skipped ? `，跳过 ${r.skipped} 条` : ''}`);
          load(); ctx.refresh();
        } catch (err) { UI.toast('导入失败', err.message, 'error'); }
      }

      container.querySelectorAll('[data-tpl]').forEach((b) => b.addEventListener('click', () => edit(null, templates.find((t) => t.id === b.dataset.tpl))));
      container.querySelector('#lifeBlank').addEventListener('click', () => edit(null));
      container.querySelector('#lifeSearch').addEventListener('input', UI.debounce((e) => { f.search = e.target.value.trim(); load(); }, 220));
      await load();
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
