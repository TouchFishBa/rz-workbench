'use strict';
/* 模块界面 · 收支记账：日/周/月/年统计 + 柱/饼 SVG 图（柱顶显示金额）+ 组合筛选 */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const mid = 'ledger';
  const PERIODS = [['day', '按日'], ['week', '按周'], ['month', '按月'], ['year', '按年']];
  const RANGES = [['all', '全部'], ['today', '今天'], ['week', '本周'], ['month', '本月'], ['year', '今年']];

  function rangeToDates(key) {
    const now = Date.now();
    if (key === 'today') return { from: U.startOfDay(now), to: U.startOfDay(now) + 86399999 };
    if (key === 'week') return { from: U.startOfWeek(now), to: now };
    if (key === 'month') return { from: U.startOfMonth(now), to: now };
    if (key === 'year') return { from: U.startOfYear(now), to: now };
    return { from: '', to: '' };
  }
  function dateInput(ts) { const t = U.toTime(ts); return t ? new Date(t).toISOString().slice(0, 10) : ''; }

  root.ModuleViews.ledger = {
    async render(container, ctx) {
      const schema = ctx.module.schema;
      const f = { period: 'day', range: 'all', category: '', type: '', minAmount: '', maxAmount: '', from: '', to: '', search: '' };
      let lastResult = null;
      let loadVersion = 0;

      container.innerHTML = `
        <div class="filter-bar">
          <div class="seg" id="periodSeg">${PERIODS.map(([k, l]) => `<button data-period="${k}" class="${f.period === k ? 'is-active' : ''}">${l}</button>`).join('')}</div>
          <div class="seg" id="rangeSeg">${RANGES.map(([k, l]) => `<button data-range="${k}" class="${f.range === k ? 'is-active' : ''}">${l}</button>`).join('')}</div>
          <input class="input" type="date" id="fFrom" title="起始日期">
          <input class="input" type="date" id="fTo" title="结束日期">
        </div>
        <div class="filter-bar">
          <input class="input grow" type="search" id="fSearch" placeholder="搜索备注或分类" autocomplete="off">
          <input class="input" id="fCategory" list="catOptions" placeholder="分类（可自定义）" style="min-width:150px">
          <datalist id="catOptions"></datalist>
          <select class="select" id="fType" style="min-width:110px"><option value="">全部类型</option><option value="expense">支出</option><option value="income">收入</option></select>
          <input class="input" type="number" id="fMin" placeholder="最小金额" style="min-width:112px">
          <input class="input" type="number" id="fMax" placeholder="最大金额" style="min-width:112px">
          <span class="count" id="ledgerCount" role="status">正在读取账目…</span>
        </div>
        <div class="stat-grid" id="statGrid" aria-busy="true">
          ${['收入合计', '支出合计', '结余', '记录数'].map(label => `<div class="stat-card"><span class="lbl">${label}</span><b class="val">—</b><span class="sub" aria-hidden="true">&nbsp;</span></div>`).join('')}
        </div>
        <div class="chart-grid">
          <div class="panel chart-box"><div class="panel-head"><h2>收支构成 · 柱状图</h2><span class="hint" id="chartPeriod"></span></div><div class="panel-body" id="chartBar" aria-busy="true"><div class="chart-pending" aria-hidden="true"></div></div></div>
          <div class="panel chart-box"><div class="panel-head"><h2>收支分类 · 环形图</h2><span class="hint">收入 / 支出占比</span></div><div class="panel-body" id="chartPie" aria-busy="true"><div class="chart-pending" aria-hidden="true"></div></div></div>
        </div>
        <div class="section-title"><h2>账目明细</h2><span class="hint">支出显示为红色，收入为绿色</span></div>
        <div class="panel"><div class="table-wrap" id="ledgerTable"></div></div>`;

      ctx.setActions(`
        <button class="btn btn-outline" id="ledgerClear">清空示例</button>
        <button class="btn btn-outline" id="ledgerCsv">${UI.icon('download', 14)} 导出 CSV</button>
        <button class="btn btn-outline" id="ledgerImport">导入 JSON</button>
        <button class="btn btn-outline" id="ledgerExport">导出 JSON</button>
        <button class="btn btn-primary" id="ledgerAdd">${UI.icon('plus', 14)} 记一笔</button>`, (box) => {
        box.querySelector('#ledgerAdd').addEventListener('click', () => edit(null));
        box.querySelector('#ledgerCsv').addEventListener('click', doCsv);
        box.querySelector('#ledgerExport').addEventListener('click', doExport);
        box.querySelector('#ledgerImport').addEventListener('click', doImport);
        box.querySelector('#ledgerClear').addEventListener('click', async () => {
          const yes = await UI.confirm('清空示例数据？', '只删除带示例标记的账目，你自己记的不受影响。', { danger: true, yes: '清空示例' });
          if (!yes) return;
          try { await ctx.rpc('module.clearSamples', { moduleId: mid }); UI.toast('示例已清空'); ctx.refresh(); }
          catch (err) { UI.toast('清空失败', err.message, 'error'); }
        });
      });

      function params(extra) {
        const p = { period: f.period, limit: 10000, sortDir: 'desc', ...extra };
        if (f.search) p.search = f.search;
        if (f.category) p.category = f.category;
        if (f.type) p.type = f.type;
        if (f.minAmount !== '') p.minAmount = f.minAmount;
        if (f.maxAmount !== '') p.maxAmount = f.maxAmount;
        if (f.from) p.from = U.toTime(f.from + 'T00:00:00');
        if (f.to) p.to = U.toTime(f.to + 'T23:59:59');
        else if (f.from) p.to = U.toTime(f.from + 'T23:59:59');
        return p;
      }

      async function load() {
        const version = ++loadVersion;
        const r = await ctx.rpc('module.query', { moduleId: mid, params: params() });
        if (ctx.isStale() || version !== loadVersion) return;
        lastResult = r;
        const s = r.stats || { income: 0, expense: 0, balance: 0, count: 0, series: [], categories: [] };
        const cats = s.categoriesPreset || { expense: [], income: [] };
        container.querySelector('#catOptions').innerHTML = [...new Set([...(cats.expense || []), ...(cats.income || []), ...s.categories.map((c) => c.key)])].map((c) => `<option value="${UI.esc(c)}"></option>`).join('');
        container.querySelector('#ledgerCount').textContent = `${r.total} 笔`;
        container.querySelector('#chartPeriod').textContent = PERIODS.find((p) => p[0] === f.period)[1] + '汇总';
        container.querySelector('#statGrid').innerHTML = `
          <div class="stat-card"><span class="lbl">收入合计</span><b class="val is-income">${UI.esc(U.fmtMoney(s.income))}</b><span class="sub">${r.total} 笔记录中</span></div>
          <div class="stat-card"><span class="lbl">支出合计</span><b class="val is-expense">${UI.esc(U.fmtMoney(s.expense))}</b><span class="sub">按当前筛选条件</span></div>
          <div class="stat-card"><span class="lbl">结余</span><b class="val ${s.balance >= 0 ? 'is-income' : 'is-expense'}">${UI.esc(U.fmtMoney(s.balance))}</b><span class="sub">收入 − 支出</span></div>
          <div class="stat-card"><span class="lbl">记录数</span><b class="val is-accent">${r.total}</b><span class="sub">${s.series.length} 个时间分组</span></div>`;
        container.querySelector('#chartBar').innerHTML = UI.charts.bar(s.series);
        container.querySelector('#chartPie').innerHTML = UI.charts.pie(s.categories);
        for (const panel of container.querySelectorAll('#statGrid, #chartBar, #chartPie')) panel.removeAttribute('aria-busy');
        renderTable(r.items || []);
      }

      function renderTable(items) {
        const box = container.querySelector('#ledgerTable');
        if (!items.length) { box.innerHTML = UI.empty('没有符合条件的账目', '调整筛选条件，或者点「记一笔」新增。'); return; }
        box.innerHTML = `<table class="data-table"><thead><tr>
          <th>发生时间</th><th>类型</th><th>分类</th><th style="text-align:right">金额</th><th>备注</th><th></th>
        </tr></thead><tbody>${items.map((x) => `<tr>
          <td style="white-space:nowrap">${UI.esc(UI.fmtDate(x.occurredAt))}</td>
          <td><span class="tag ${x.type === 'income' ? 'is-ok' : 'is-err'}">${x.type === 'income' ? '收入' : '支出'}</span></td>
          <td>${UI.esc(x.category)}</td>
          <td class="num" style="color:${x.type === 'income' ? 'var(--ok)' : 'var(--err)'};font-weight:700">${x.type === 'income' ? '+' : '−'}${UI.esc(U.fmtMoney(x.amount))}</td>
          <td style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${UI.esc(x.note)}">${UI.esc(x.note || '—')}</td>
          <td><div class="row-actions"><button class="mini-btn" data-edit="${UI.esc(x.id)}" title="编辑">${UI.icon('edit')}</button><button class="mini-btn danger" data-del="${UI.esc(x.id)}" title="删除">${UI.icon('trash')}</button></div></td>
        </tr>`).join('')}</tbody></table>`;
        box.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => edit(items.find((x) => x.id === b.dataset.edit))));
        box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
          const item = items.find((x) => x.id === b.dataset.del);
          const yes = await UI.confirm('删除这笔账？', `将删除 <strong>${UI.esc(item.category)} ${UI.esc(U.fmtMoney(item.amount))}</strong>，无法撤销。`, { danger: true, yes: '删除' });
          if (!yes) return;
          try { await ctx.rpc('module.mutate', { moduleId: mid, action: 'delete', payload: { id: item.id }, expectedVersion: item.cloudVersion }); UI.toast('已删除'); load(); ctx.refresh(); }
          catch (err) { UI.toast('删除失败', err.message, 'error'); }
        }));
      }

      async function edit(item) {
        const preset = ['餐饮', '交通', '购物', '居住', '娱乐', '医疗', '学习', '人情', '工资', '奖金', '其他'];
        const m = UI.modal({
          eyebrow: '收支记账', title: item ? '编辑账目' : '记一笔',
          subtitle: '分类可以自由填写新值，不必局限于预设项。',
          body: UI.form(schema, item || { type: 'expense', occurredAt: Date.now() }) + `<datalist id="ledgerCats">${preset.map((c) => `<option value="${UI.esc(c)}"></option>`).join('')}</datalist>`,
          footer: `<span class="hint" style="margin:0">带 * 为必填项</span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>保存</button></div>`,
        });
        const cat = m.body.querySelector('[data-field="category"]');
        if (cat) cat.setAttribute('list', 'ledgerCats');
        m.foot.querySelector('[data-no]').addEventListener('click', UI.closeModal);
        const save = m.foot.querySelector('[data-yes]');
        save.addEventListener('click', async () => {
          const payload = UI.collect(m.body, schema);
          if (!payload.amount || !payload.category) { UI.toast('还差一点', '请填写金额和分类', 'error'); return; }
          save.disabled = true;
          try {
            await ctx.rpc('module.mutate', { moduleId: mid, action: item ? 'update' : 'create',
              expectedVersion: item?.cloudVersion, payload: item ? { id: item.id, patch: payload } : payload });
            if (save.isConnected) UI.closeModal();
            UI.toast(item ? '已更新' : '已记上'); load(); ctx.refresh();
          } catch (err) { UI.toast('未保存', err.message, 'error'); }
          finally { save.disabled = false; }
        });
      }

      async function doExport() {
        try {
          const r = await ctx.rpc('module.export', { moduleId: mid });
          UI.download(`ledger-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ format: 'ledger', exportedAt: Date.now(), items: r.items }, null, 2));
          UI.toast('已导出', `${r.items.length} 笔账目`);
        } catch (err) { UI.toast('导出失败', err.message, 'error'); }
      }
      function doCsv() {
        const items = (lastResult && lastResult.items) || [];
        const rows = [['发生时间', '类型', '分类', '金额', '备注'], ...items.map((x) => [UI.fmtDate(x.occurredAt), x.type === 'income' ? '收入' : '支出', x.category, x.amount, x.note || ''])];
        UI.download(`ledger-${new Date().toISOString().slice(0, 10)}.csv`, UI.csv(rows), 'text/csv;charset=utf-8');
        UI.toast('CSV 已导出', `${items.length} 笔账目`);
      }
      async function doImport() {
        const file = await UI.pickFile();
        if (!file) return;
        let data;
        try { data = JSON.parse(file.text); } catch { UI.toast('导入失败', '文件不是合法 JSON', 'error'); return; }
        const records = Array.isArray(data) ? data : (data.items || data.records);
        if (!Array.isArray(records)) { UI.toast('导入失败', '缺少 items 数组', 'error'); return; }
        const yes = await UI.confirm('导入账目？', `将追加 <strong>${records.length}</strong> 笔记录。`, { yes: '确认导入' });
        if (!yes) return;
        try {
          const r = await ctx.rpc('module.import', { moduleId: mid, records, mode: 'merge' });
          UI.toast('导入完成', `成功 ${r.imported} 笔${r.skipped ? `，跳过 ${r.skipped} 笔` : ''}`);
          load(); ctx.refresh();
        } catch (err) { UI.toast('导入失败', err.message, 'error'); }
      }

      container.querySelectorAll('#periodSeg [data-period]').forEach((b) => b.addEventListener('click', () => {
        f.period = b.dataset.period;
        container.querySelectorAll('#periodSeg button').forEach((x) => x.classList.toggle('is-active', x === b));
        load();
      }));
      container.querySelectorAll('#rangeSeg [data-range]').forEach((b) => b.addEventListener('click', () => {
        f.range = b.dataset.range;
        const d = rangeToDates(f.range);
        f.from = d.from ? dateInput(d.from) : ''; f.to = d.to ? dateInput(d.to) : '';
        container.querySelector('#fFrom').value = f.from;
        container.querySelector('#fTo').value = f.to;
        container.querySelectorAll('#rangeSeg button').forEach((x) => x.classList.toggle('is-active', x === b));
        load();
      }));
      const bindInput = (id, key) => container.querySelector(id).addEventListener('input', UI.debounce((e) => { f[key] = e.target.value.trim(); load(); }, 220));
      bindInput('#fSearch', 'search'); bindInput('#fCategory', 'category'); bindInput('#fMin', 'minAmount'); bindInput('#fMax', 'maxAmount');
      container.querySelector('#fType').addEventListener('change', (e) => { f.type = e.target.value; load(); });
      container.querySelector('#fFrom').addEventListener('change', (e) => { f.from = e.target.value; load(); });
      container.querySelector('#fTo').addEventListener('change', (e) => { f.to = e.target.value; load(); });
      await load();
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
