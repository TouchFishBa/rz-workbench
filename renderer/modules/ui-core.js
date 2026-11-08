'use strict';
/* ============================================================
 * UI-Core · 通用界面组件（零外部依赖）
 * 表单 / 弹窗 / 确认 / Toast / 文件导入导出 / 手写内联 SVG 图表
 * ============================================================ */
;(function (root) {
  const W = root.WBCore;
  const U = W.Util;
  const E = W.Errors;

  const PATHS = {
    grid: '<rect x="2.5" y="2.5" width="6" height="6" rx="1"/><rect x="11.5" y="2.5" width="6" height="6" rx="1"/><rect x="2.5" y="11.5" width="6" height="6" rx="1"/><rect x="11.5" y="11.5" width="6" height="6" rx="1"/>',
    spark: '<path d="M10 2.2l1.7 5.1 5.1 1.7-5.1 1.7L10 15.8l-1.7-5.1L3.2 9l5.1-1.7z"/><path d="M16 2.2v2.4M17.2 3.4h-2.4"/>',
    link: '<path d="M8.2 11.8a3.4 3.4 0 0 0 4.8 0l2.6-2.6a3.4 3.4 0 1 0-4.8-4.8l-1.4 1.4"/><path d="M11.8 8.2a3.4 3.4 0 0 0-4.8 0l-2.6 2.6a3.4 3.4 0 1 0 4.8 4.8l1.4-1.4"/>',
    wallet: '<rect x="2.5" y="5" width="15" height="11" rx="2"/><path d="M2.5 8h15M13.5 11.5h1.5"/>',
    clock: '<circle cx="10" cy="10" r="7.3"/><path d="M10 5.8V10l2.8 1.8"/>',
    terminal: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.6"/><path d="m6 8 2.4 2L6 12M10.5 12.5h3.5"/>',
    settings: '<circle cx="10" cy="10" r="2.6"/><path d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M15.3 4.7L14 6M6 14l-1.3 1.3"/>',
    plus: '<path d="M10 4.5v11M4.5 10h11"/>',
    search: '<circle cx="9" cy="9" r="5.6"/><path d="m13.2 13.2 4 4"/>',
    edit: '<path d="M12.8 4.6 15.4 7.2M4 16l.9-3.4 8-8a1.6 1.6 0 0 1 2.3 0l1.2 1.2a1.6 1.6 0 0 1 0 2.3l-8 8z"/>',
    trash: '<path d="M4.5 6.1h11M8.2 6.1V4.4h3.6v1.7M6.1 6.1l.6 9.8h6.6l.6-9.8"/>',
    download: '<path d="M10 3.2v9M6.5 9l3.5 3.5L13.5 9M4 15.5h12"/>',
    upload: '<path d="M10 12.8v-9M6.5 7.3 10 3.8l3.5 3.5M4 15.5h12"/>',
    external: '<path d="M11 3.5h5.5V9M16.5 3.5 9 11M14 12.5v3.2a1 1 0 0 1-1 1H4.3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3.2"/>',
    check: '<path d="m4.5 10.5 3.4 3.4 7.6-8"/>',
    close: '<path d="M5 5l10 10M15 5 5 15"/>',
    chart: '<path d="M3 16.5h14M5.5 13.5V8.8M10 13.5V4.5M14.5 13.5v-3.2"/>',
    filter: '<path d="M3 5h14l-5.5 6.2v4.3l-3 1.4v-5.7z"/>',
    refresh: '<path d="M16.2 8.4A6.4 6.4 0 1 0 16 12"/><path d="M16.4 4.4v4.2h-4.2"/>',
    power: '<path d="M10 2.8v6.4M6 5.2a6 6 0 1 0 8 0"/>',
    save: '<path d="M3.5 3.5h10.2L16.5 6v10.5h-13z"/><path d="M6.5 3.5v5h7v-5M6.5 16.5v-5h7v5"/>',
    info: '<circle cx="10" cy="10" r="7.3"/><path d="M10 9v4.4M10 6.4v.2"/>',
    users: '<circle cx="7.5" cy="7.3" r="2.6"/><path d="M2.8 16.3c0-2.6 2.1-4.2 4.7-4.2s4.7 1.6 4.7 4.2M13 5.2a2.6 2.6 0 0 1 0 5M14 12.4c1.9.4 3.2 1.8 3.2 3.9"/>',
    heart: '<path d="M10 16.5S3.2 12.6 3.2 8.1A3.5 3.5 0 0 1 10 6a3.5 3.5 0 0 1 6.8 2.1c0 4.5-6.8 8.4-6.8 8.4z"/>',
    gamepad: '<rect x="2.3" y="6.5" width="15.4" height="8" rx="3"/><path d="M6.3 9v3.2M4.7 10.6h3.2M13.4 9.8v.2M15 12v.2"/>',
    film: '<rect x="2.5" y="3.8" width="15" height="12.4" rx="1.4"/><path d="M6.2 3.8v12.4M13.8 3.8v12.4M2.5 10h15"/>',
    activity: '<path d="M2.5 10h3l2-5 3.4 10 2.2-5h4.4"/>',
    list: '<path d="M7 5.5h10M7 10h10M7 14.5h10M3.4 5.5h.2M3.4 10h.2M3.4 14.5h.2"/>',
    shield: '<path d="M10 2.6 16 5v4.4c0 3.6-2.4 6.2-6 8-3.6-1.8-6-4.4-6-8V5z"/><path d="m7.5 10 1.8 1.8 3.4-3.6"/>',
    puzzle: '<path d="M8.5 2.8h3v1.9a1.6 1.6 0 1 0 3.2 0h2.5v3.1h-2a1.6 1.6 0 1 0 0 3.2h2v6.2h-6.2v-2a1.6 1.6 0 1 0-3.2 0v2H2.8v-3h1.9a1.6 1.6 0 1 0 0-3.2H2.8v-3z"/>',
    send: '<path d="M2.8 10 17.2 3.4 13 17l-3.4-5.2z"/><path d="m9.6 11.8 7.6-8.4"/>',
    sun: '<circle cx="10" cy="10" r="3.4"/><path d="M10 2.2v1.6M10 16.2v1.6M2.2 10h1.6M16.2 10h1.6M4.5 4.5l1.1 1.1M14.4 14.4l1.1 1.1M15.5 4.5l-1.1 1.1M5.6 14.4l-1.1 1.1"/>',
    moon: '<path d="M16 12.4A6.7 6.7 0 0 1 7.6 4a6.8 6.8 0 1 0 8.4 8.4z"/>',
  };

  function icon(name, size) {
    const s = size || 16;
    return `<svg viewBox="0 0 20 20" width="${s}" height="${s}" aria-hidden="true" style="fill:none;stroke:currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${PATHS[name] || PATHS.grid}</svg>`;
  }
  function esc(v) { return U.esc(v); }
  function fmtDate(v, style) { return U.fmtDate(v, style); }
  function fmtMoney(v) { return U.fmtMoney(v); }

  // ---------- Toast ----------
  function toast(title, message, kind) {
    const box = document.getElementById('toasts');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.kind = kind || 'ok';
    el.innerHTML = `<b>${esc(title)}</b>${message ? `<span>${esc(message)}</span>` : ''}`;
    box.appendChild(el);
    setTimeout(() => { el.classList.add('is-out'); setTimeout(() => el.remove(), 220); }, 3200);
  }
  function failToast(result, fallback) {
    const msg = result && result.error ? result.error.message : (fallback || '操作失败');
    toast('没成功', msg, 'error');
  }

  // ---------- Modal ----------
  let modalCloser = null;
  function closeModal() {
    const r = document.getElementById('modalRoot');
    if (r) r.hidden = true;
    if (modalCloser) { const fn = modalCloser; modalCloser = null; try { fn(); } catch { /* noop */ } }
  }
  /** @returns {{close:Function, body:HTMLElement, foot:HTMLElement, box:HTMLElement}} */
  function modal(options) {
    const o = options || {};
    const rootEl = document.getElementById('modalRoot');
    const box = document.getElementById('modal');
    if (modalCloser) { try { modalCloser(); } catch { /* noop */ } }
    modalCloser = o.onClose || null;
    box.className = 'modal' + (o.wide ? ' wide' : '');
    box.innerHTML = `
      <div class="modal-head">
        <div><div class="eyebrow">${esc(o.eyebrow || '工作台')}</div><h2 id="modalTitle">${esc(o.title || '')}</h2>${o.subtitle ? `<p>${esc(o.subtitle)}</p>` : ''}</div>
        <button class="modal-close" data-modal-close aria-label="关闭">&times;</button>
      </div>
      <div class="modal-body" id="modalBody">${o.body || ''}</div>
      <div class="modal-foot" id="modalFoot">${o.footer || ''}</div>`;
    rootEl.hidden = false;
    const close = () => closeModal();
    box.querySelector('[data-modal-close]').addEventListener('click', close);
    rootEl.querySelector('.modal-backdrop').addEventListener('click', close, { once: true });
    box.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
    return { close, body: box.querySelector('#modalBody'), foot: box.querySelector('#modalFoot'), box };
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { const r = document.getElementById('modalRoot'); if (r && !r.hidden) closeModal(); } });

  /** 二次确认，返回 Promise<boolean> */
  function confirm(title, message, options) {
    const o = options || {};
    return new Promise((resolve) => {
      const m = modal({
        eyebrow: o.eyebrow || '请确认', title, subtitle: o.subtitle,
        body: `<div class="confirm-text">${message}</div>${o.warn ? `<div class="confirm-warn">${esc(o.warn)}</div>` : ''}`,
        footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn ${o.danger ? 'btn-danger' : 'btn-primary'}" data-yes>${esc(o.yes || '确认')}</button></div>`,
        onClose: () => resolve(false),
      });
      m.foot.querySelector('[data-no]').addEventListener('click', () => { modalCloser = null; closeModal(); resolve(false); });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => { modalCloser = null; closeModal(); resolve(true); });
    });
  }

  // ---------- 表单 ----------
  function toInput(ts) {
    const t = U.toTime(ts) || Date.now();
    const d = new Date(t);
    const p = (n) => (n < 10 ? '0' + n : String(n));
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fieldInput(f, value) {
    const v = value === undefined || value === null ? '' : value;
    const req = f.required ? '<span class="req">*</span>' : '';
    const label = `<label class="field-label" for="f_${esc(f.key)}">${esc(f.label)}${req}</label>`;
    let ctrl;
    if (f.type === 'textarea') ctrl = `<textarea class="textarea" id="f_${esc(f.key)}" data-field="${esc(f.key)}" placeholder="${esc(f.placeholder || '')}">${esc(v)}</textarea>`;
    else if (f.type === 'enum') {
      const opts = (f.options || []).map((op) => {
        const val = typeof op === 'string' ? op : op.value, lab = typeof op === 'string' ? op : (op.label || op.value);
        return `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(lab)}</option>`;
      }).join('');
      ctrl = `<select class="select" id="f_${esc(f.key)}" data-field="${esc(f.key)}">${opts}</select>`;
    } else if (f.type === 'boolean') ctrl = `<label style="display:flex;align-items:center;gap:8px;font-size:13px"><input type="checkbox" id="f_${esc(f.key)}" data-field="${esc(f.key)}" ${v ? 'checked' : ''} style="width:16px;height:16px"> 是</label>`;
    else if (f.type === 'tags') ctrl = `<input class="input" id="f_${esc(f.key)}" data-field="${esc(f.key)}" value="${esc(Array.isArray(v) ? v.join(', ') : v)}" placeholder="${esc(f.placeholder || '多个用逗号分隔')}">`;
    else if (f.type === 'date' || f.type === 'datetime') ctrl = `<input class="input" type="datetime-local" id="f_${esc(f.key)}" data-field="${esc(f.key)}" value="${esc(toInput(v))}">`;
    else if (f.type === 'number') ctrl = `<input class="input" type="number" step="any" inputmode="decimal" id="f_${esc(f.key)}" data-field="${esc(f.key)}" value="${esc(v)}" placeholder="${esc(f.placeholder || '')}">`;
    else ctrl = `<input class="input" type="${f.type === 'url' ? 'url' : 'text'}" id="f_${esc(f.key)}" data-field="${esc(f.key)}" value="${esc(v)}" placeholder="${esc(f.placeholder || '')}">`;
    return `<div class="field">${label}${ctrl}${f.hint ? `<div class="hint">${esc(f.hint)}</div>` : ''}</div>`;
  }
  /** schema 驱动的表单 HTML */
  function form(schema, values) {
    const v = values || {};
    return `<form id="wbForm" autocomplete="off">${schema.fields.map((f) => fieldInput(f, v[f.key])).join('')}</form>`;
  }
  /** 从表单收集 payload，按 schema 类型还原 */
  function collect(box, schema) {
    const out = {};
    for (const f of schema.fields) {
      const key = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(f.key) : f.key.replace(/["\\]/g, '\\$&');
      const el = box.querySelector(`[data-field="${key}"]`);
      if (!el) continue;
      if (f.type === 'boolean') out[f.key] = !!el.checked;
      else if (f.type === 'tags') out[f.key] = U.splitTags(el.value);
      else if (f.type === 'date' || f.type === 'datetime') out[f.key] = el.value ? new Date(el.value).getTime() : Date.now();
      else out[f.key] = el.value;
    }
    return out;
  }
  /** 打开新增/编辑表单弹窗，返回 Promise<payload|null> */
  function formModal(schema, values, options) {
    const o = options || {};
    return new Promise((resolve) => {
      const m = modal({
        eyebrow: o.eyebrow || '数据录入', title: o.title || (values ? '编辑记录' : '新增记录'),
        subtitle: o.subtitle, wide: !!o.wide,
        body: form(schema, values),
        footer: `<span class="hint" style="margin:0">带 * 为必填项</span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>保存</button></div>`,
        onClose: () => resolve(null),
      });
      m.foot.querySelector('[data-no]').addEventListener('click', () => { modalCloser = null; closeModal(); resolve(null); });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        const payload = collect(m.body, schema);
        const missing = schema.fields.filter((f) => f.required && !f.autoNow && (payload[f.key] === '' || payload[f.key] === undefined || payload[f.key] === null));
        if (missing.length) { toast('还差一点', `请填写：${missing.map((f) => f.label).join('、')}`, 'error'); return; }
        modalCloser = null; closeModal(); resolve(payload);
      });
      const first = m.body.querySelector('input, textarea, select');
      if (first) setTimeout(() => first.focus(), 30);
    });
  }

  // ---------- 文件 ----------
  function download(name, content, mime) {
    const blob = new Blob([content], { type: mime || 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function pickFile(accept) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = accept || 'application/json,.json';
      input.addEventListener('change', () => {
        const f = input.files && input.files[0];
        if (!f) return resolve(null);
        const reader = new FileReader();
        reader.onload = () => resolve({ name: f.name, text: String(reader.result || '') });
        reader.onerror = () => resolve(null);
        reader.readAsText(f, 'utf8');
      });
      input.click();
    });
  }
  function csv(rows) {
    const q = (v) => `"${String(v === undefined || v === null ? '' : v).replace(/"/g, '""')}"`;
    return '\uFEFF' + rows.map((r) => r.map(q).join(',')).join('\r\n');
  }

  // ---------- 片段 ----------
  function empty(title, text, actions) {
    return `<div class="empty"><h3>${esc(title)}</h3><p>${esc(text)}</p>${actions ? `<div class="empty-actions" style="display:flex;gap:8px;margin-top:12px">${actions}</div>` : ''}</div>`;
  }
  function tagRow(tags, kind) {
    return `<div class="tag-row">${U.splitTags(tags).map((t) => `<span class="tag ${kind || ''}">${esc(t)}</span>`).join('')}</div>`;
  }
  function debounce(fn, ms) { let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms || 220); }; }

  // ---------- 手写内联 SVG 图表 ----------
  const PALETTE = ['var(--accent)', 'var(--info)', 'var(--ok)', 'var(--warn)', 'var(--err)', 'var(--text-3)', 'var(--accent-hover)', 'var(--info-soft)'];
  function niceMax(v) {
    if (v <= 0) return 10;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    return Math.ceil(v / p) * p;
  }
  function shortLabel(s, max) { const t = String(s); return t.length > (max || 8) ? t.slice(-max) : t; }

  /** 分组柱状图：收入（绿）/ 支出（红） */
  function chartBar(series) {
    const list = (series || []).slice(-12);
    const W = 640, H = 220, L = 52, R = 12, T = 16, B = 34;
    const iw = W - L - R, ih = H - T - B;
    if (!list.length) return `<div class="chart-legend">暂无数据</div>`;
    const max = niceMax(Math.max(1, ...list.map((d) => Math.max(U.num(d.income), U.num(d.expense)))));
    const step = iw / list.length, bw = Math.max(4, Math.min(18, step / 3.2));
    const y = (v) => T + ih - (U.num(v) / max) * ih;
    let grid = '';
    for (let i = 0; i <= 4; i++) {
      const gy = T + (ih / 4) * i;
      grid += `<line class="chart-gridline" x1="${L}" y1="${gy}" x2="${W - R}" y2="${gy}"/><text class="chart-label" x="${L - 6}" y="${gy + 3}" text-anchor="end">${Math.round(max * (1 - i / 4))}</text>`;
    }
    let bars = '';
    list.forEach((d, i) => {
      const cx = L + step * i + step / 2;
      const inc = U.num(d.income), exp = U.num(d.expense);
      bars += `<rect x="${cx - bw - 2}" y="${y(inc)}" width="${bw}" height="${Math.max(0, T + ih - y(inc))}" rx="2" style="fill:var(--ok)" opacity=".88"><title>${esc(d.label)} 收入 ${fmtMoney(inc)}</title></rect>`;
      bars += `<rect x="${cx + 2}" y="${y(exp)}" width="${bw}" height="${Math.max(0, T + ih - y(exp))}" rx="2" style="fill:var(--err)" opacity=".88"><title>${esc(d.label)} 支出 ${fmtMoney(exp)}</title></rect>`;
      const lbl = shortLabel(d.label, 6);
      bars += `<text class="chart-label" x="${cx}" y="${H - 12}" text-anchor="middle">${esc(lbl)}</text>`;
    });
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="收支柱状图">${grid}<line class="chart-axis" x1="${L}" y1="${T + ih}" x2="${W - R}" y2="${T + ih}"/>${bars}</svg>
      <div class="chart-legend"><span><i style="background:var(--ok)"></i>收入</span><span><i style="background:var(--err)"></i>支出</span><span>单位：¥</span></div>`;
  }

  /** 饼图：支出分类构成（带图例） */
  function chartPie(categories) {
    const data = (categories || []).map((c) => ({ label: c.label || c.key, value: U.num(c.expense !== undefined ? c.expense : c.value) }))
      .filter((c) => c.value > 0).sort((a, b) => b.value - a.value).slice(0, 8);
    const total = data.reduce((n, c) => n + c.value, 0);
    if (!total) return `<div class="chart-legend">暂无支出数据</div>`;
    const cx = 110, cy = 110, r = 84, ir = 46;
    let a0 = -Math.PI / 2, paths = '';
    data.forEach((d, i) => {
      const a1 = a0 + (d.value / total) * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p = (a, rr) => `${(cx + rr * Math.cos(a)).toFixed(2)} ${(cy + rr * Math.sin(a)).toFixed(2)}`;
      paths += `<path d="M ${p(a0, r)} A ${r} ${r} 0 ${large} 1 ${p(a1, r)} L ${p(a1, ir)} A ${ir} ${ir} 0 ${large} 0 ${p(a0, ir)} Z" style="fill:${PALETTE[i % PALETTE.length]}" opacity=".9"><title>${esc(d.label)} ${fmtMoney(d.value)}（${((d.value / total) * 100).toFixed(1)}%）</title></path>`;
      a0 = a1;
    });
    const legend = data.map((d, i) => `<span><i style="background:${PALETTE[i % PALETTE.length]}"></i>${esc(d.label)} ${fmtMoney(d.value)} · ${((d.value / total) * 100).toFixed(0)}%</span>`).join('');
    return `<svg viewBox="0 0 220 220" width="220" height="220" role="img" aria-label="支出分类饼图" style="max-width:220px;margin:0 auto">${paths}<text x="${cx}" y="${cy - 3}" text-anchor="middle" class="chart-label">合计支出</text><text x="${cx}" y="${cy + 15}" text-anchor="middle" style="fill:var(--text);font:700 15px var(--font-mono)">${esc(fmtMoney(total))}</text></svg><div class="chart-legend">${legend}</div>`;
  }

  /** 折线图：收入 / 支出 / 结余趋势 */
  function chartLine(series, field) {
    const key = field || 'balance';
    const list = (series || []).slice(-14);
    if (list.length < 1) return `<div class="chart-legend">暂无数据</div>`;
    const W = 640, H = 210, L = 52, R = 14, T = 16, B = 32;
    const iw = W - L - R, ih = H - T - B;
    const vals = list.map((d) => U.num(d[key]));
    const rawMax = Math.max(...vals, 0), rawMin = Math.min(...vals, 0);
    const max = niceMax(Math.max(1, rawMax)), min = rawMin < 0 ? -niceMax(Math.abs(rawMin)) : 0;
    const y = (v) => T + ih - ((U.num(v) - min) / (max - min || 1)) * ih;
    const x = (i) => L + (list.length === 1 ? iw / 2 : (iw / (list.length - 1)) * i);
    let grid = '';
    for (let i = 0; i <= 4; i++) {
      const gy = T + (ih / 4) * i, v = max - ((max - min) / 4) * i;
      grid += `<line class="chart-gridline" x1="${L}" y1="${gy}" x2="${W - R}" y2="${gy}"/><text class="chart-label" x="${L - 6}" y="${gy + 3}" text-anchor="end">${Math.round(v)}</text>`;
    }
    const zeroY = y(0);
    const pts = list.map((d, i) => `${x(i).toFixed(1)},${y(d[key]).toFixed(1)}`).join(' ');
    const area = `M ${x(0).toFixed(1)},${zeroY.toFixed(1)} L ${pts.replace(/ /g, ' L ')} L ${x(list.length - 1).toFixed(1)},${zeroY.toFixed(1)} Z`;
    const color = key === 'balance' ? 'var(--accent)' : key === 'income' ? 'var(--ok)' : 'var(--err)';
    const dots = list.map((d, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(d[key]).toFixed(1)}" r="3" style="fill:${color}"><title>${esc(d.label)} ${fmtMoney(d[key])}</title></circle>`).join('');
    const labels = list.map((d, i) => (list.length <= 8 || i % Math.ceil(list.length / 8) === 0)
      ? `<text class="chart-label" x="${x(i).toFixed(1)}" y="${H - 10}" text-anchor="middle">${esc(shortLabel(d.label, 6))}</text>` : '').join('');
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="收支趋势折线图">${grid}<line class="chart-axis" x1="${L}" y1="${zeroY}" x2="${W - R}" y2="${zeroY}"/><path d="${area}" style="fill:${color}" opacity=".10"/><polyline points="${pts}" style="fill:none;stroke:${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>${dots}${labels}</svg>
      <div class="chart-legend"><span><i style="background:${color}"></i>${key === 'balance' ? '结余' : key === 'income' ? '收入' : '支出'}趋势</span><span>单位：¥</span></div>`;
  }

  const UI = {
    icon, esc, fmtDate, fmtMoney, toast, failToast, modal, closeModal, confirm,
    form, formModal, fieldInput, collect, toInput, download, pickFile, csv,
    empty, tagRow, debounce,
    charts: { bar: chartBar, pie: chartPie, line: chartLine, palette: PALETTE },
  };
  root.UI = UI;
  root.ModuleViews = root.ModuleViews || {};
})(typeof globalThis !== 'undefined' ? globalThis : this);
