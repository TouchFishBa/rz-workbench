'use strict';
/* ============================================================
 * 通用工具  ·  日期区间解析 / 格式化 / 文本抽取  ·  Node / 浏览器同构
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const DAY = 86400000;

  function uid(prefix) {
    const rnd = (root.crypto && root.crypto.randomUUID)
      ? root.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    return (prefix || 'id') + '_' + rnd;
  }

  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function str(v, max) {
    const s = v === null || v === undefined ? '' : String(v).trim();
    return max ? s.slice(0, max) : s;
  }
  function num(v, fallback) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const s = String(v === undefined || v === null ? '' : v).replace(/[,¥\s]/g, '');
    // 空串必须走 fallback：Number('')===0 且有限，曾把默认值吞掉（整轮时限变 1 秒）
    const n = s === '' ? NaN : Number(s);
    return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
  }
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function toTime(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  function startOfDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function startOfWeek(ts) {
    const d = new Date(startOfDay(ts));
    const w = d.getDay() || 7;                 // 周一为一周起点
    return d.getTime() - (w - 1) * DAY;
  }
  function startOfMonth(ts) { const d = new Date(startOfDay(ts)); d.setDate(1); return d.getTime(); }
  function startOfYear(ts) { const d = new Date(startOfDay(ts)); d.setMonth(0, 1); return d.getTime(); }
  function plus(ts, n, unit) {
    const d = new Date(ts);
    if (unit === 'day') d.setDate(d.getDate() + n);
    else if (unit === 'week') d.setDate(d.getDate() + n * 7);
    else if (unit === 'month') d.setMonth(d.getMonth() + n);
    else if (unit === 'year') d.setFullYear(d.getFullYear() + n);
    return d.getTime();
  }

  function fmtDate(ts, style) {
    const t = toTime(ts);
    if (t === null) return '—';
    const d = new Date(t);
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (style === 'date') return day;
    if (style === 'short') return `${pad(d.getMonth() + 1)}月${pad(d.getDate())}日`;
    return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function fmtMoney(n) {
    const v = num(n);
    return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function dayKey(ts, period) {
    const t = startOfDay(toTime(ts) || Date.now());
    const d = new Date(t);
    if (period === 'year') return String(d.getFullYear());
    if (period === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    if (period === 'week') {
      const w = startOfWeek(t), wd = new Date(w);
      return `${wd.getFullYear()}-W${pad(Math.ceil(((w - startOfYear(w)) / DAY + 1) / 7))}`;
    }
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * 从中文口语里解析时间范围。返回 { from, to, label, period } 或 null。
   * 支持：今天 / 昨天 / 前天 / 本周 / 上周 / 本月 / 上月 / 今年 / 去年 /
   *       最近N天 / N月N日 / YYYY-MM-DD / 全部时间
   */
  function parsePeriod(text, now) {
    const base = now || Date.now();
    const s = str(text);
    if (!s) return null;
    const today = startOfDay(base);
    const endOf = (from, to) => ({ from, to: to + 86399999, label: '' });
    let m;

    if (/今天|今日|当天/.test(s)) return { ...endOf(today, today), label: '今天', period: 'day' };
    if (/昨天|昨日/.test(s)) { const f = today - DAY; return { ...endOf(f, f), label: '昨天', period: 'day' }; }
    if (/前天/.test(s)) { const f = today - 2 * DAY; return { ...endOf(f, f), label: '前天', period: 'day' }; }
    if (/大后天/.test(s)) { const f = today + 3 * DAY; return { ...endOf(f, f), label: '大后天', period: 'day' }; }
    if (/后天/.test(s)) { const f = today + 2 * DAY; return { ...endOf(f, f), label: '后天', period: 'day' }; }
    if (/明天|明日|次日/.test(s)) { const f = today + DAY; return { ...endOf(f, f), label: '明天', period: 'day' }; }
    if (/上周|上个星期|上一周/.test(s)) {
      const f = startOfWeek(base) - 7 * DAY, t = startOfWeek(base) - 1;
      return { ...endOf(f, t), label: '上周', period: 'week' };
    }
    if (/本周|这周|这个星期|这一周/.test(s)) {
      const f = startOfWeek(base), t = today;
      return { ...endOf(f, t), label: '本周', period: 'week' };
    }
    if (/上月|上个月/.test(s)) {
      const f = plus(startOfMonth(base), -1, 'month'), t = startOfMonth(base) - DAY;
      return { ...endOf(f, t), label: '上月', period: 'month' };
    }
    if (/本月|这个月|当月/.test(s)) {
      const f = startOfMonth(base), t = today;
      return { ...endOf(f, t), label: '本月', period: 'month' };
    }
    if (/去年/.test(s)) {
      const f = startOfYear(base) - 365 * DAY, t = startOfYear(base) - DAY;
      return { ...endOf(f, t), label: '去年', period: 'year' };
    }
    if (/今年|本年/.test(s)) {
      const f = startOfYear(base), t = today;
      return { ...endOf(f, t), label: '今年', period: 'year' };
    }
    if ((m = s.match(/(?:最近|近|过去)\s*(\d+)\s*(天|日|周|个月|月|年)/))) {
      const n = Number(m[1]);
      const unit = /周/.test(m[2]) ? 'week' : /年/.test(m[2]) ? 'year' : /月/.test(m[2]) ? 'month' : 'day';
      const f = plus(today, -n + (unit === 'day' ? 0 : 0), unit);
      return { ...endOf(f, today), label: `最近${n}${m[2]}`, period: unit };
    }
    if ((m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/))) {
      const f = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
      return { ...endOf(f, f), label: `${m[1]}-${pad(Number(m[2]))}-${pad(Number(m[3]))}`, period: 'day' };
    }
    if ((m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/))) {
      const y = new Date(base).getFullYear();
      let f = new Date(y, Number(m[1]) - 1, Number(m[2])).getTime();
      if (f > today + DAY) f = new Date(y - 1, Number(m[1]) - 1, Number(m[2])).getTime();
      return { ...endOf(f, f), label: `${m[1]}月${m[2]}日`, period: 'day' };
    }
    return null;
  }

  /**
   * 解析「明天早上9点」「后天10点」「11月12日 15:30」这类精确时间点，
   * 返回 { ts, label }（**本机本地时间**）。此前只有整天区间，模型又常把
   * system prompt 里的 UTC ISO 当成本地时间，导致「早上9点」被写成 17:00。
   */
  function parseDateTime(text, now) {
    const base = now || Date.now();
    const s = str(text);
    if (!s) return null;
    const today = startOfDay(base);

    let day = null;
    if (/大后天/.test(s)) day = today + 3 * DAY;
    else if (/后天/.test(s)) day = today + 2 * DAY;
    else if (/明天|明日|次日/.test(s)) day = today + DAY;
    else if (/今天|今日|今晚|今早/.test(s)) day = today;
    else if (/昨天|昨日/.test(s)) day = today - DAY;
    else {
      const ymd = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      if (ymd) day = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])).getTime();
      else {
        const md = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
        if (md) day = new Date(new Date(base).getFullYear(), Number(md[1]) - 1, Number(md[2])).getTime();
      }
    }
    if (day === null) return null;

    let hour = null, minute = 0;
    const hm = s.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
    const han = s.match(/(\d{1,2})\s*[点时]\s*(?:(\d{1,2})\s*分?|(半)|(刻))?/);
    if (hm) { hour = Number(hm[1]); minute = Number(hm[2]); }
    else if (han) {
      hour = Number(han[1]);
      if (han[2] !== undefined) minute = Number(han[2]);
      else if (han[3]) minute = 30;
      else if (han[4]) minute = 15;
    }
    const isAfternoon = /下午|傍晚|晚上|夜里/.test(s);
    const isNoon = /中午/.test(s);
    if (hour === null) {
      if (isNoon) hour = 12;
      else if (isAfternoon) hour = 20;
      else if (/早上|上午|凌晨/.test(s)) hour = 9;
      else return null;   // 「明天」本身不是时间点，交给整天区间
    } else if (isAfternoon && hour < 12) hour += 12;
    else if (isNoon && hour < 11) hour += 12;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    const d = new Date(day);
    d.setHours(hour, minute, 0, 0);
    return { ts: d.getTime(), label: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(hour)}:${pad(minute)}` };
  }

  function inRange(ts, range) {
    const t = toTime(ts);
    if (t === null) return false;
    if (!range) return true;
    if (range.from !== undefined && t < range.from) return false;
    if (range.to !== undefined && t > range.to) return false;
    return true;
  }

  function extractUrl(text) {
    const m = str(text).match(/https?:\/\/[^\s，。；、"'）)】]+/i);
    return m ? m[0].replace(/[.,;!?]+$/, '') : '';
  }
  function extractAmount(text) {
    const m = str(text).match(/(\d+(?:\.\d+)?)\s*(?:元|块钱|块|¥|RMB)?/);
    return m ? num(m[1]) : null;
  }
  function splitTags(v) {
    if (Array.isArray(v)) return v.map((x) => str(x)).filter(Boolean);
    return str(v).split(/[,，、;；\s]+/).map((x) => x.trim()).filter(Boolean);
  }
  function unique(arr) { return [...new Set(arr)]; }
  function slug(text) {
    const s = str(text).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return (s.replace(/[^a-z0-9]/g, '').slice(0, 12) || 'custom') + '_' + Math.abs(h).toString(36).slice(0, 5);
  }
  function pick(obj, keys) {
    const out = {};
    for (const k of keys) if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
    return out;
  }
  function compareVersion(a, b) {
    const pa = str(a, '').split('.').map(Number), pb = str(b, '').split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = Number.isFinite(pa[i]) ? pa[i] : 0, y = Number.isFinite(pb[i]) ? pb[i] : 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  const Util = {
    DAY, uid, clone, str, num, esc, pad, toTime, startOfDay, startOfWeek, startOfMonth, startOfYear,
    plus, fmtDate, fmtMoney, dayKey, parsePeriod, parseDateTime, inRange, extractUrl, extractAmount,
    splitTags, unique, slug, pick, compareVersion,
  };
  NS.Util = Util;
  if (typeof module === 'object' && module.exports) module.exports = Util;
})(typeof globalThis !== 'undefined' ? globalThis : this);
