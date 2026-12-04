'use strict';
/* 模块界面 · 动态模块默认界面（列表 + 表单 + 筛选）与旧项目能力 iframe */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;

  root.ModuleViews.generic = {
    async render(container, ctx) {
      const meta = ctx.module.metadata, schema = ctx.module.schema, mid = meta.id;
      const f = { search: '', tag: '' };
      const cols = schema.fields.filter((x) => x.type !== 'textarea').slice(0, 6);
      // 有枚举「状态」字段时按状态分栏展示；截止时间已过且未完成的事项归入「已过期」
      const statusField = schema.fields.find((x) => x.type === 'enum' && /状态|status/i.test(x.key + ' ' + x.label));
      const boardKey = statusField ? statusField.key : null;
      const statusOptions = boardKey
        ? (statusField.options || []).map((o) => U.str(typeof o === 'string' ? o : (o.value !== undefined ? o.value : o))).filter(Boolean)
        : [];
      const boardCols = U.unique(statusOptions.concat(['已过期', '未分类']));
      const dueField = schema.fields.find((x) => (x.type === 'datetime' || x.type === 'date')
        && /due|截止|到期|deadline/i.test(x.key + ' ' + x.label));
      container.innerHTML = `
        <div class="filter-bar">
          <input class="input grow" type="search" id="gSearch" placeholder="搜索${UI.esc(schema.title || '记录')}" autocomplete="off">
          ${schema.tagField ? `<select class="select" id="gTags" style="min-width:140px"><option value="">全部标签</option></select>` : ''}
          <span class="count" id="gCount"></span>
        </div>
        ${boardKey ? '<div class="board-grid" id="gBoard"></div>' : ''}
        <div class="panel"><div class="panel-head"><h2>全部记录</h2><span class="hint">${boardKey ? '上方按状态分组，这里保留可搜索的全量列表' : '列表 + 筛选 + 增删改查'}</span></div>
          <div class="table-wrap" id="gTable"></div></div>`;

      ctx.setActions(`
        <button class="btn btn-outline" id="gClear">清空示例</button>
        <button class="btn btn-outline" id="gImport">导入 JSON</button>
        <button class="btn btn-outline" id="gExport">${UI.icon('download', 14)} 导出 JSON</button>
        <button class="btn btn-primary" id="gAdd">${UI.icon('plus', 14)} 新增${UI.esc(schema.title || '记录')}</button>`, (box) => {
        box.querySelector('#gAdd').addEventListener('click', () => edit(null));
        box.querySelector('#gExport').addEventListener('click', doExport);
        box.querySelector('#gImport').addEventListener('click', doImport);
        box.querySelector('#gClear').addEventListener('click', async () => {
          const yes = await UI.confirm('清空示例数据？', '只删除带示例标记的记录，你自己新增的不受影响。', { danger: true, yes: '清空示例' });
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
        if (ctx.isStale()) return;
        const items = r.items || [];
        if (schema.tagField) {
          const tags = U.unique(items.flatMap((x) => U.splitTags(x[schema.tagField]))).sort();
          const sel = container.querySelector('#gTags');
          sel.innerHTML = `<option value="">全部标签</option>${tags.map((t) => `<option value="${UI.esc(t)}" ${f.tag === t ? 'selected' : ''}>${UI.esc(t)}</option>`).join('')}`;
        }
        container.querySelector('#gCount').textContent = `${r.total} 条`;
        if (boardKey) renderBoard(items);
        const box = container.querySelector('#gTable');
        if (!items.length) {
          box.innerHTML = UI.empty('这里还是空的', '点右上角新增一条，或者直接跟助理说要记点什么。', `<button class="btn btn-primary" id="gEmptyAdd">新增记录</button>`);
          const b = box.querySelector('#gEmptyAdd'); if (b) b.addEventListener('click', () => edit(null));
          return;
        }
        box.innerHTML = `<table class="data-table"><thead><tr>${cols.map((c) => `<th>${UI.esc(c.label)}</th>`).join('')}<th></th></tr></thead>
          <tbody>${items.map((x) => `<tr>${cols.map((c) => `<td>${cell(x, c)}</td>`).join('')}
            <td><div class="row-actions"><button class="mini-btn" data-edit="${UI.esc(x.id)}" title="编辑">${UI.icon('edit')}</button><button class="mini-btn danger" data-del="${UI.esc(x.id)}" title="删除">${UI.icon('trash')}</button></div></td></tr>`).join('')}</tbody></table>`;
        box.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => edit(items.find((x) => x.id === b.dataset.edit))));
        box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => removeRecord(b.dataset.del, items.find(x => x.id === b.dataset.del)?.cloudVersion)));
      }

      async function removeRecord(id, expectedVersion) {
        const yes = await UI.confirm('删除这条记录？', '删除后无法撤销。', { danger: true, yes: '删除' });
        if (!yes) return;
        try {
          await ctx.rpc('module.mutate', { moduleId: mid, action: 'delete', payload: { id }, expectedVersion });
          UI.toast('已删除'); load(); ctx.refresh();
        } catch (err) { UI.toast('删除失败', err.message, 'error'); }
      }

      function boardCard(row, expired) {
        const meta = cols.filter((c) => c.key !== boardKey && c.key !== schema.primary).slice(0, 3).map((c) => {
          if (c.type === 'datetime' || c.type === 'date') {
            const over = expired && /due|截止|到期/i.test(c.key + ' ' + c.label);
            return `<span class="${over ? 'is-overdue' : ''}">${UI.esc(c.label)} ${UI.esc(UI.fmtDate(row[c.key]))}</span>`;
          }
          if (c.type === 'tags') return U.splitTags(row[c.key]).slice(0, 2).map((t) => `<span class="tag">${UI.esc(t)}</span>`).join('');
          if (c.type === 'image') return row[c.key] ? `<img class="board-thumb" src="${UI.esc(row[c.key])}" alt="${UI.esc(c.label)}">` : '';
          return `<span>${UI.esc(c.label)} ${UI.esc(U.str(row[c.key], 20))}</span>`;
        }).join('');
        return `<div class="board-card">
          <div class="board-card-title">${UI.esc(U.str(row[schema.primary] || '未命名'))}</div>
          <div class="board-card-meta">${meta || '<span>—</span>'}</div>
          <div class="board-card-actions">
            <button class="mini-btn" data-bedit="${UI.esc(row.id)}" title="编辑">${UI.icon('edit', 13)}</button>
            <button class="mini-btn danger" data-bdel="${UI.esc(row.id)}" title="删除">${UI.icon('trash', 13)}</button>
          </div>
        </div>`;
      }

      /** 按状态分栏；截止时间已过且未完成 → 自动归到「已过期」列 */
      function renderBoard(items) {
        const box = container.querySelector('#gBoard');
        if (!box) return;
        const now = Date.now();
        const buckets = new Map();
        for (const c of boardCols) buckets.set(c, []);
        for (const row of items) {
          const raw = U.str(row[boardKey]);
          const ts = dueField ? U.toTime(row[dueField.key]) : null;
          const done = /已完成|已取消|done|已结束/i.test(raw);
          const expired = ts !== null && ts < now && !done && !/已过期/.test(raw);
          const key = expired ? '已过期' : (raw && boardCols.includes(raw) ? raw : '未分类');
          if (!buckets.has(key)) buckets.set(key, []);
          buckets.get(key).push({ row, expired });
        }
        box.innerHTML = [...buckets.keys()].map((name) => {
          const list = buckets.get(name) || [];
          return `<div class="board-col ${name === '已过期' ? 'is-overdue' : ''}">
            <div class="board-col-head"><b>${UI.esc(name)}</b><span class="count">${list.length} 条</span></div>
            <div class="board-col-body">${list.length
              ? list.map((x) => boardCard(x.row, x.expired)).join('')
              : '<div class="board-empty">暂无记录</div>'}</div>
          </div>`;
        }).join('');
        box.querySelectorAll('[data-bedit]').forEach((b) => b.addEventListener('click', () => edit(items.find((x) => x.id === b.dataset.bedit))));
        box.querySelectorAll('[data-bdel]').forEach((b) => b.addEventListener('click', () => removeRecord(b.dataset.bdel)));
      }
      function cell(row, fld) {
        const v = row[fld.key];
        if (fld.type === 'tags') return U.splitTags(v).map((t) => `<span class="tag">${UI.esc(t)}</span>`).join(' ');
        if (fld.type === 'boolean') return v ? '<span class="tag is-ok">是</span>' : '<span class="tag">否</span>';
        if (fld.type === 'number') return `<span style="font-family:var(--font-mono)">${UI.esc(v)}</span>`;
        if (fld.type === 'enum') return `<span class="tag is-info">${UI.esc(v)}</span>`;
        if (fld.type === 'datetime' || fld.type === 'date') return `<span style="white-space:nowrap">${UI.esc(UI.fmtDate(v))}</span>`;
        if (fld.type === 'url') return `<a href="${UI.esc(v)}" target="_blank" rel="noopener" style="color:var(--info)">${UI.esc(v)}</a>`;
        if (fld.type === 'image') return v ? `<img class="cell-thumb" src="${UI.esc(v)}" alt="${UI.esc(fld.label)}">` : '<span>—</span>';
        return `<span ${fld.key === schema.primary ? 'style="font-weight:650;color:var(--text)"' : ''}>${UI.esc(U.str(v, 80) || '—')}</span>`;
      }
      async function edit(item) {
        const payload = await UI.formModal(schema, item, {
          title: item ? `编辑${schema.title}` : `新增${schema.title}`, wide: true,
          onSave: data => {
            if (item && root.WB?.isCloud) {
              for (const field of schema.fields) {
                if (field.type === 'image' && data[field.key] === item[field.key]) delete data[field.key];
              }
            }
            return ctx.rpc('module.mutate', { moduleId: mid, action: item ? 'update' : 'create',
              expectedVersion: item?.cloudVersion, payload: item ? { id: item.id, patch: data } : data });
          },
        });
        if (!payload) return;
        try {
          UI.toast(item ? '已更新' : '已新增'); load(); ctx.refresh();
        } catch (err) { UI.toast('保存失败', err.message, 'error'); }
      }
      async function doExport() {
        try {
          const r = await ctx.rpc('module.export', { moduleId: mid });
          UI.download(`${mid}-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ format: mid, exportedAt: Date.now(), items: r.items }, null, 2));
          UI.toast('已导出', `${r.items.length} 条记录`);
        } catch (err) { UI.toast('导出失败', err.message, 'error'); }
      }
      async function doImport() {
        const file = await UI.pickFile(); if (!file) return;
        let data; try { data = JSON.parse(file.text); } catch { UI.toast('导入失败', '文件不是合法 JSON', 'error'); return; }
        const records = Array.isArray(data) ? data : (data.items || data.records);
        if (!Array.isArray(records)) { UI.toast('导入失败', '缺少 items 数组', 'error'); return; }
        try {
          const r = await ctx.rpc('module.import', { moduleId: mid, records, mode: 'merge' });
          UI.toast('导入完成', `成功 ${r.imported} 条${r.skipped ? `，跳过 ${r.skipped} 条` : ''}`); load(); ctx.refresh();
        } catch (err) { UI.toast('导入失败', err.message, 'error'); }
      }
      container.querySelector('#gSearch').addEventListener('input', UI.debounce((e) => { f.search = e.target.value.trim(); load(); }, 220));
      const tagSel = container.querySelector('#gTags');
      if (tagSel) tagSel.addEventListener('change', (e) => { f.tag = e.target.value; load(); });
      await load();
    },
  };

  /** 原有「本地项目启动」界面：嵌入时隐藏与外层重复的标题栏元素，业务能力零迁移 */
  root.ModuleViews.legacy = {
    render(container) {
      const theme = (root.WorkbenchShell && root.WorkbenchShell.state && root.WorkbenchShell.state.theme) || 'light';
      container.innerHTML = `<div style="display:flex;flex-direction:column;height:100%">
        <iframe class="legacy-frame" src="legacy.html?embed=1&theme=${encodeURIComponent(theme)}" title="本地项目启动工作台" style="flex:1;min-height:0"></iframe>
      </div>`;
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
