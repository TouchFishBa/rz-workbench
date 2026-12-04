'use strict';
/* 模块界面 · 个人网站导航：卡片 / 搜索 / 标签筛选 / CRUD / 导入导出 */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const mid = 'navigation';

  function openUrl(url) {
    if (!/^https?:\/\//i.test(url || '')) { UI.toast('打不开', '网址不是有效的 http(s) 地址', 'error'); return; }
    if (root.WB && root.WB.mode === 'electron') {
      root.WB.invoke('open.external', url).catch(() => root.open(url, '_blank', 'noopener'));
    } else root.open(url, '_blank', 'noopener,noreferrer');
  }

  root.ModuleViews.navigation = {
    async render(container, ctx) {
      const schema = ctx.module.schema;
      const f = { search: '', tag: '' };
      container.innerHTML = `
        <div class="filter-bar">
          <input class="input grow" type="search" id="navSearch" placeholder="搜索名称、用途或网址" autocomplete="off">
          <span class="count" id="navCount"></span>
        </div>
        <div class="tag-picker" id="navTags"></div>
        <div id="navGrid"></div>`;

      ctx.setActions(`
        <button class="btn btn-outline" id="navClear">清空示例</button>
        <button class="btn btn-outline" id="navImport">${UI.icon('upload', 14)} 导入 JSON</button>
        <button class="btn btn-outline" id="navExport">${UI.icon('download', 14)} 导出 JSON</button>
        <button class="btn btn-primary" id="navAdd">${UI.icon('plus', 14)} 新增网址</button>`, (box) => {
        box.querySelector('#navAdd').addEventListener('click', () => edit(null));
        box.querySelector('#navExport').addEventListener('click', doExport);
        box.querySelector('#navImport').addEventListener('click', doImport);
        box.querySelector('#navClear').addEventListener('click', async () => {
          const yes = await UI.confirm('清空示例数据？', '只删除带示例标记的网址，你自己添加的不受影响。', { danger: true, yes: '清空示例' });
          if (!yes) return;
          try { await ctx.rpc('module.clearSamples', { moduleId: mid }); UI.toast('示例已清空'); ctx.refresh(); }
          catch (err) { UI.toast('清空失败', err.message, 'error'); }
        });
      });

      const grid = container.querySelector('#navGrid');
      const count = container.querySelector('#navCount');
      const tagsBox = container.querySelector('#navTags');
      const search = container.querySelector('#navSearch');

      async function load() {
        const params = { sortDir: 'desc' };
        if (f.search) params.search = f.search;
        if (f.tag) params.tags = f.tag;
        const [r, all] = await Promise.all([
          ctx.rpc('module.query', { moduleId: mid, params }),
          ctx.rpc('module.query', { moduleId: mid, params: { limit: 1000 } }),
        ]);
        if (ctx.isStale()) return;
        const tags = U.unique((all.items || []).flatMap((x) => U.splitTags(x.tags))).sort();
        tagsBox.innerHTML = `<button class="${f.tag ? '' : 'is-active'}" data-tag="">全部</button>` +
          tags.map((t) => `<button class="${f.tag === t ? 'is-active' : ''}" data-tag="${UI.esc(t)}">${UI.esc(t)}</button>`).join('');
        tagsBox.querySelectorAll('[data-tag]').forEach((b) => b.addEventListener('click', () => { f.tag = b.dataset.tag; load(); }));
        count.textContent = `${r.total} 个网址`;
        const items = r.items || [];
        grid.innerHTML = items.length ? `<div class="card-grid">${items.map(cardHtml).join('')}</div>`
          : UI.empty(f.search || f.tag ? '没有匹配的网址' : '还没有收藏网址',
            f.search || f.tag ? '换个关键词或标签试试。' : '点右上角「新增网址」，或者直接跟助理说「把某网站收入导航」。',
            `<button class="btn btn-primary" id="navEmptyAdd">新增网址</button>`);
        if (grid.querySelector('#navEmptyAdd')) grid.querySelector('#navEmptyAdd').addEventListener('click', () => edit(null));
        grid.querySelectorAll('[data-open]').forEach((card) => {
          const item = items.find((x) => x.id === card.dataset.open);
          card.addEventListener('click', (e) => {
            if (e.target.closest('[data-edit],[data-del]')) return;
            if (item) openUrl(item.url);
          });
          card.addEventListener('keydown', (e) => {
            if ((e.key === 'Enter' || e.key === ' ') && item) { e.preventDefault(); openUrl(item.url); }
          });
        });
        grid.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', (e) => {
          e.stopPropagation(); edit(items.find((x) => x.id === b.dataset.edit));
        }));
        grid.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async (e) => {
          e.stopPropagation();
          const item = items.find((x) => x.id === b.dataset.del);
          const yes = await UI.confirm('删除这个网址？', `将删除「<strong>${UI.esc(item.name)}</strong>」，无法撤销。`, { danger: true, yes: '删除' });
          if (!yes) return;
          try { await ctx.rpc('module.mutate', { moduleId: mid, action: 'delete', payload: { id: item.id }, expectedVersion: item.cloudVersion }); UI.toast('已删除'); load(); ctx.refresh(); }
          catch (err) { UI.toast('删除失败', err.message, 'error'); }
        }));
      }

      function cardHtml(x) {
        return `<div class="site-card" data-open="${UI.esc(x.id)}" role="link" tabindex="0" title="点击在新标签页打开 ${UI.esc(x.url)}">
          <div class="card-top" style="display:flex;align-items:center;gap:8px">
            <span class="site-name" style="flex:1;min-width:0">${UI.esc(x.name)}</span>
            <span class="row-actions">
              <button class="mini-btn" data-edit="${UI.esc(x.id)}" title="编辑">${UI.icon('edit')}</button>
              <button class="mini-btn danger" data-del="${UI.esc(x.id)}" title="删除">${UI.icon('trash')}</button>
            </span>
          </div>
          <div class="site-url">${UI.esc(x.url)}</div>
          <div class="site-desc">${UI.esc(x.description)}</div>
          ${U.splitTags(x.tags).length ? UI.tagRow(x.tags) : ''}
          <div class="site-foot"><span class="site-time">${UI.esc(UI.fmtDate(x.addedAt, 'date'))} 添加</span><span class="open-hint">${UI.icon('external', 12)} 新标签页打开</span></div>
        </div>`;
      }

      async function edit(item) {
        const payload = await UI.formModal(schema, item, {
          title: item ? '编辑网址' : '新增网址', subtitle: '填写名称、URL 与一句话用途说明',
          onSave: data => ctx.rpc('module.mutate', { moduleId: mid, action: item ? 'update' : 'create',
            expectedVersion: item?.cloudVersion, payload: item ? { id: item.id, patch: data } : data }),
        });
        if (!payload) return;
        try {
          UI.toast(item ? '已更新' : '已添加'); load(); ctx.refresh();
        } catch (err) { UI.toast('保存失败', err.message, 'error'); }
      }
      async function doExport() {
        try {
          const r = await ctx.rpc('module.export', { moduleId: mid });
          UI.download(`navigation-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ format: 'navigation', exportedAt: Date.now(), items: r.items }, null, 2));
          UI.toast('已导出', `${r.items.length} 个网址`);
        } catch (err) { UI.toast('导出失败', err.message, 'error'); }
      }
      async function doImport() {
        const file = await UI.pickFile();
        if (!file) return;
        let data;
        try { data = JSON.parse(file.text); } catch { UI.toast('导入失败', '文件不是合法 JSON', 'error'); return; }
        const records = Array.isArray(data) ? data : (data.items || data.records);
        if (!Array.isArray(records)) { UI.toast('导入失败', '缺少 items 数组', 'error'); return; }
        const yes = await UI.confirm('导入网址？', `将追加 <strong>${records.length}</strong> 条记录到现有导航。`, { yes: '确认导入' });
        if (!yes) return;
        try {
          const r = await ctx.rpc('module.import', { moduleId: mid, records, mode: 'merge' });
          UI.toast('导入完成', `成功 ${r.imported} 条${r.skipped ? `，跳过 ${r.skipped} 条` : ''}`);
          load(); ctx.refresh();
        } catch (err) { UI.toast('导入失败', err.message, 'error'); }
      }

      search.addEventListener('input', UI.debounce(() => { f.search = search.value.trim(); load(); }, 200));
      await load();
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
