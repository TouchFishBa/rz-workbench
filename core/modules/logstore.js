'use strict';
/* ============================================================
 * LogStore · 工作台日志与操作 Journal 的持久化
 *
 * 项目日志：data/logs/<projectId>/<YYYY-MM-DD>[.seq].jsonl
 * 操作 Journal：data/logs/_journal/<YYYY-MM-DD>[.seq].jsonl
 *   —— Agent 工具调用、写入确认、到点提醒的 best-effort 流水，
 *      回答「上周三有没有报错」「昨天 Agent 动过什么」这类问题。
 *
 * 宿主注入 logIO{append,read,size,list,remove}（Node fs 实现）；
 * 浏览器 Demo 没有 logIO 时降级为内存环形缓冲，supported:false，
 * 查询照常可用但重启即失，绝不假装持久化。
 * 滚动阈值 logs.maxFileBytes、保留天数 logs.retentionDays 走统一配置。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  const ROOT = 'logs';
  const JOURNAL_DIR = 'logs/_journal';
  const DEFAULT_MAX_BYTES = 1000000;
  const DEFAULT_RETENTION_DAYS = 30;
  const DEFAULT_MEM_BUFFER = 2000;
  const QUERY_LIMIT = 500;

  function dayKey(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function safeId(v) {
    const s = U.str(v, 80).replace(/[^a-zA-Z0-9_-]/g, '_');
    return s || 'unknown';
  }
  function fileDate(rel) {
    const m = String(rel).split('/').pop().match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
  }
  /** 日期边界按本机本地时间理解：YYYY-MM-DD 的 to 含当天整天（Date.parse 会把纯日期当 UTC，必须绕开） */
  function parseBound(v, isTo) {
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) {
      const [y, m, d] = v.trim().split('-').map(Number);
      const start = new Date(y, m - 1, d).getTime();
      return isTo ? start + 86400000 - 1 : start;
    }
    return U.toTime(v);
  }

  class LogStore {
    constructor(options) {
      const o = options || {};
      this.logIO = o.logIO || null;
      this.settings = o.settings || null;
      this.supported = !!this.logIO;
      this.active = new Map();      // 目录 → {file, size, date}，滚动用
      this.prevLevel = new Map();   // 项目 → 上一行级别，traceback 续行判级
      this.memLogs = [];
      this.memJournal = [];
      this._retentionDay = null;
    }

    _config() {
      const read = (key, def) => {
        if (!this.settings) return def;
        const r = this.settings.get(key);
        return E.isOk(r) ? r.data.value : def;
      };
      return {
        maxBytes: read('logs.maxFileBytes', DEFAULT_MAX_BYTES),
        retentionDays: read('logs.retentionDays', DEFAULT_RETENTION_DAYS),
        memBuffer: read('data.logBufferSize', DEFAULT_MEM_BUFFER),
      };
    }

    /** 找到当前应写入的文件：按日期分文件，超过滚动阈值换 .seq 文件 */
    _activeFile(dir, at, lineBytes) {
      const date = dayKey(at);
      const maxBytes = this._config().maxBytes;
      let cur = this.active.get(dir);
      if (!cur || cur.date !== date) {
        // 首次写这个目录（或跨天）：接续已有最大 seq 文件，而不是覆盖
        let seq = 0, size = 0;
        try {
          const files = this.logIO.list(`${dir}/`).filter((f) => f.startsWith(`${dir}/${date}`) && f.endsWith('.jsonl'));
          for (const f of files) {
            const m = f.match(/\.(\d+)\.jsonl$/);
            const n = m ? Number(m[1]) : 0;
            if (n >= seq) { seq = n; size = this.logIO.size(f); }
          }
        } catch { /* 目录还不存在 */ }
        cur = { date, seq, size, file: seq ? `${dir}/${date}.${seq}.jsonl` : `${dir}/${date}.jsonl` };
        this.active.set(dir, cur);
      }
      if (cur.size + lineBytes > maxBytes) {
        cur.seq += 1;
        cur.file = `${dir}/${date}.${cur.seq}.jsonl`;
        cur.size = 0;
      }
      return cur;
    }

    _append(dir, entry) {
      const line = JSON.stringify(entry);
      if (!this.supported) return null;
      const cur = this._activeFile(dir, entry.at, line.length + 1);
      cur.size = this.logIO.append(cur.file, line);
      return cur.file;
    }

    /** 过期文件清理：每天最多跑一次，best-effort */
    _cleanup(now) {
      if (!this.supported) return;
      const today = dayKey(now);
      if (this._retentionDay === today) return;
      this._retentionDay = today;
      try {
        const cutoff = dayKey(now - this._config().retentionDays * 86400000);
        for (const f of this.logIO.list(`${ROOT}/`)) {
          const d = fileDate(f);
          if (d && d < cutoff) { try { this.logIO.remove(f); } catch { /* 单个失败不影响其余 */ } }
        }
      } catch { /* 清理失败不影响写入 */ }
    }

    /** 项目日志行：{projectId, ts|at, stream, text} → 判级后落 JSONL */
    appendLog(projectId, line) {
      return E.attempt(() => {
        const l = line && typeof line === 'object' ? line : {};
        const at = Number.isFinite(l.ts) ? l.ts : Number.isFinite(l.at) ? l.at : Date.now();
        const pid = safeId(projectId || l.projectId);
        const stream = U.str(l.stream, 16) || 'stdout';
        const text = U.str(l.text);
        const level = NS.LogLevel.levelOf({ stream, text, level: l.level }, this.prevLevel.get(pid));
        this.prevLevel.set(pid, level);
        const entry = { at, stream, text, level };
        this._cleanup(at);
        if (!this.supported) {
          this.memLogs.push({ projectId: pid, ...entry });
          const cap = this._config().memBuffer;
          if (this.memLogs.length > cap) this.memLogs.splice(0, this.memLogs.length - cap);
          return E.ok({ persisted: false });
        }
        const file = this._append(`${ROOT}/${pid}`, entry);
        return E.ok({ persisted: true, file });
      });
    }

    /** 操作流水：{at,kind,actor,name,ok,summary}，失败静默（绝不影响业务） */
    journal(entry) {
      try {
        const e = entry && typeof entry === 'object' ? entry : {};
        const doc = {
          at: Number.isFinite(e.at) ? e.at : Date.now(),
          kind: U.str(e.kind, 40) || 'event',
          actor: U.str(e.actor, 40) || 'system',
          name: U.str(e.name, 120),
          ok: e.ok !== false,
          summary: U.str(e.summary, 300),
        };
        if (!this.supported) {
          this.memJournal.push(doc);
          const cap = this._config().memBuffer;
          if (this.memJournal.length > cap) this.memJournal.splice(0, this.memJournal.length - cap);
          return;
        }
        this._cleanup(doc.at);
        this._append(JOURNAL_DIR, doc);
      } catch { /* journal 是 best-effort */ }
    }

    _filesFor(scope, projectId) {
      const all = this.logIO.list(`${ROOT}/`).filter((f) => f.endsWith('.jsonl'));
      if (scope === 'journal') return all.filter((f) => f.startsWith(`${JOURNAL_DIR}/`));
      const pid = projectId ? safeId(projectId) : null;
      return all.filter((f) => !f.startsWith(`${JOURNAL_DIR}/`) && (!pid || f.startsWith(`${ROOT}/${pid}/`)));
    }

    _match(entry, q) {
      if (Number.isFinite(q.from) && entry.at < q.from) return false;
      if (Number.isFinite(q.to) && entry.at > q.to) return false;
      if (q.level && entry.level !== q.level) return false;
      if (q.search) {
        const hay = `${entry.text || ''} ${entry.name || ''} ${entry.summary || ''}`.toLowerCase();
        if (!hay.includes(String(q.search).toLowerCase())) return false;
      }
      return true;
    }

    /** 查询：scope=project（默认，可跨项目）/ journal；from/to/level/search/limit */
    query(params) {
      return E.attempt(() => {
        const p = params && typeof params === 'object' ? params : {};
        const scope = U.str(p.scope) === 'journal' ? 'journal' : 'project';
        const q = {
          from: parseBound(p.from, false), to: parseBound(p.to, true),
          level: ['error', 'warn', 'info', 'sys'].includes(U.str(p.level)) ? U.str(p.level) : null,
          search: U.str(p.search),
        };
        const limit = Math.min(Math.max(U.num(p.limit) || 100, 1), QUERY_LIMIT);
        let matches = [];
        let files = 0;
        if (!this.supported) {
          const rows = scope === 'journal' ? this.memJournal : this.memLogs;
          const pid = p.projectId ? safeId(p.projectId) : null;
          matches = rows.filter((r) => (!pid || scope === 'journal' || r.projectId === pid) && this._match(r, q));
        } else {
          const fromDay = q.from !== null ? dayKey(q.from) : null;
          const toDay = q.to !== null ? dayKey(q.to) : null;
          for (const f of this._filesFor(scope, p.projectId)) {
            const d = fileDate(f);
            if (d && ((fromDay && d < fromDay) || (toDay && d > toDay))) continue;
            files += 1;
            const text = this.logIO.read(f);
            if (!text) continue;
            const pid = scope === 'project' ? f.split('/')[1] : null;
            for (const raw of text.split('\n')) {
              if (!raw.trim()) continue;
              let entry;
              try { entry = JSON.parse(raw); } catch { continue; }
              if (!entry || typeof entry !== 'object' || !Number.isFinite(entry.at)) continue;
              if (pid) entry.projectId = pid;
              if (this._match(entry, q)) matches.push(entry);
            }
          }
        }
        matches.sort((a, b) => a.at - b.at);
        return E.ok({
          supported: this.supported, scope, total: matches.length, files,
          items: matches.slice(-limit),
          notice: this.supported ? null : '当前是浏览器 Demo 模式：日志只存在内存里，重启后消失。',
        });
      });
    }

    /** 概览：供 inspect_self / 缓存清单使用 */
    stats() {
      if (!this.supported) {
        return { supported: false, mode: 'memory', logLines: this.memLogs.length, journalLines: this.memJournal.length };
      }
      let files = [], projects = new Set();
      try {
        files = this.logIO.list(`${ROOT}/`).filter((f) => f.endsWith('.jsonl'));
        for (const f of files) {
          const parts = f.split('/');
          if (parts.length >= 3 && parts[1] !== '_journal') projects.add(parts[1]);
        }
      } catch { /* 目录不存在 */ }
      return { supported: true, mode: 'file', files: files.length, projects: [...projects] };
    }
  }

  NS.LogStore = { LogStore, ROOT, JOURNAL_DIR, dayKey };
  if (typeof module === 'object' && module.exports) module.exports = NS.LogStore;
})(typeof globalThis !== 'undefined' ? globalThis : this);