'use strict';
/* ============================================================
 * ReminderService · 到点弹窗提醒
 *
 * 通用做法：扫描所有启用模块里【显式声明】的提醒字段（remindAt「提醒时间」
 * 或 dueAt「截止日期」），到点就通过宿主回调发一条 reminder 事件，
 * 由 Electron 发原生通知 + 前端弹窗。已触发记录存独立的 agent_reminders.json，
 * 不往业务记录里塞字段。只有待办类模块才有这些字段（生成器模板与
 * ensureUpgrades 都会补 remindAt）；记账/导航/琐事的 occurredAt、addedAt
 * 是业务时间，绝不当作提醒时间，否则每记一笔都会弹窗。
 *
 * 截止时间已过且状态不是「已完成」的事项，会自动把状态补成「已过期」——
 * 枚举里原本没有这个值时，BaseModule 会自动扩展 schema，不用手工改定义。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  const FIRED_KEY = 'agent_reminders';
  const INTERVAL_MS = 30000;              // 每 30 秒扫一次
  const WINDOW_MS = 24 * 60 * 60 * 1000; // 只提醒最近 24 小时到点的，避免启动补弹陈年旧账
  const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

  class ReminderService {
    constructor(kernel, options) {
      const o = options || {};
      this.kernel = kernel;
      this.registry = kernel.registry;
      this.adapter = kernel.adapter;
      this.emit = typeof o.emit === 'function' ? o.emit : () => {};
      this.timer = null;
      this.scanning = false;
    }

    _fired() {
      const v = St.readJson(this.adapter, FIRED_KEY, {});
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    }
    _saveFired(map) { try { St.writeJson(this.adapter, FIRED_KEY, map); } catch { /* 提醒状态丢失不应影响工作台 */ } }
    _key(moduleId, id, field, ts) { return `${moduleId}:${id}:${field}:${ts}`; }

    /** 挑出这个模块用于提醒的时间字段：只认显式的「提醒时间 / 截止日期」，不猜业务时间 */
    _timeFields(mod) {
      const fields = mod.schema.fields.filter((f) => f.type === 'datetime' || f.type === 'date');
      const remind = fields.find((f) => /^remindAt$/i.test(f.key) || /提醒/.test(f.label));
      const due = fields.find((f) => /^(dueAt|deadline)$/i.test(f.key) || /截止|到期|deadline/i.test(f.label));
      const out = [];
      if (remind) out.push({ field: remind, kind: 'remind' });
      if (due) out.push({ field: due, kind: 'due' });
      return out;
    }

    /** 同步扫描一次，返回本次触发的提醒数组（便于纯 Node 测试） */
    scan(now) {
      const t = Number.isFinite(now) ? now : Date.now();
      const fired = this._fired();
      let dirty = false;
      for (const [k, v] of Object.entries(fired)) {
        if (Number(v) < t - KEEP_MS) { delete fired[k]; dirty = true; }
      }
      const out = [];
      for (const mod of this.registry.modules.values()) {
        if (mod.state !== 'enabled' || mod.id === 'agent' || mod.id === 'projects') continue;
        const fields = this._timeFields(mod);
        if (!fields.length) continue;
        let rows = [];
        try {
          const r = this.registry.invoke(mod.id, 'query', { limit: 10000 }, { actor: 'system' });
          if (E.isOk(r) && r.data && Array.isArray(r.data.items)) rows = r.data.items;
        } catch { continue; }
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const title = U.str(row[mod.schema.primary] || row.id || '未命名事项');
          const status = U.str(row.status || row.state || '');
          const done = /已完成|完成|已取消|done|已结束|已过期/i.test(status);
          for (const tf of fields) {
            const ts = U.toTime(row[tf.field.key]);
            if (ts === null || ts > t || t - ts > WINDOW_MS) continue;
            const key = this._key(mod.id, row.id, tf.field.key, ts);
            if (fired[key]) continue;
            fired[key] = t; dirty = true;
            if (done && tf.kind === 'remind') continue; // 已完成的不弹提醒
            out.push({
              id: key, moduleId: mod.id, moduleName: mod.metadata.name,
              recordId: row.id, title, fieldLabel: tf.field.label,
              at: ts, kind: tf.kind, status,
              overdue: tf.kind === 'due' && !done,
            });
          }
        }
      }
      if (dirty) this._saveFired(fired);
      // 过期：把状态改成「已过期」（枚举值不存在时会自动扩展，状态不再写死）
      for (const r of out) {
        if (!r.overdue) continue;
        try {
          const mod = this.registry.get(r.moduleId);
          const field = mod && mod.schema.fields.find((f) => f.type === 'enum' && /状态|status/i.test(f.key + ' ' + f.label));
          if (!field || /已过期/.test(r.status)) continue;
          this.registry.invoke(r.moduleId, 'mutate', {
            action: 'update', payload: { id: r.recordId, patch: { [field.key]: '已过期' } },
          }, { actor: 'system' });
        } catch { /* 状态更新失败不影响提醒本身 */ }
      }
      return out;
    }

    /** 未来 N 小时内将要到点、且还没触发过的事项（设置/测试可查） */
    upcoming(hours, now) {
      const t = Number.isFinite(now) ? now : Date.now();
      const until = t + (Number.isFinite(hours) ? hours : 24) * 3600000;
      const fired = this._fired();
      const out = [];
      for (const mod of this.registry.modules.values()) {
        if (mod.state !== 'enabled' || mod.id === 'agent' || mod.id === 'projects') continue;
        const fields = this._timeFields(mod);
        if (!fields.length) continue;
        let rows = [];
        try {
          const r = this.registry.invoke(mod.id, 'query', { limit: 10000 }, { actor: 'system' });
          if (E.isOk(r) && r.data && Array.isArray(r.data.items)) rows = r.data.items;
        } catch { continue; }
        for (const row of rows) {
          for (const tf of fields) {
            const ts = U.toTime(row[tf.field.key]);
            if (ts === null || ts < t || ts > until) continue;
            if (fired[this._key(mod.id, row.id, tf.field.key, ts)]) continue;
            out.push({ moduleId: mod.id, moduleName: mod.metadata.name, recordId: row.id,
              title: U.str(row[mod.schema.primary] || row.id || '未命名事项'), at: ts, kind: tf.kind });
          }
        }
      }
      return out.sort((a, b) => a.at - b.at).slice(0, 50);
    }

    tick() {
      if (this.scanning) return [];
      this.scanning = true;
      try {
        const hits = this.scan(Date.now());
        if (hits.length) {
          try { this.emit('reminder', { items: hits, at: Date.now() }); } catch { /* 通知失败不阻断扫描 */ }
        }
        return hits;
      } finally { this.scanning = false; }
    }

    start() {
      if (this.timer) return this;
      this.timer = setInterval(() => this.tick(), INTERVAL_MS);
      if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
      const first = setTimeout(() => this.tick(), 3000);
      if (first && typeof first.unref === 'function') first.unref();
      return this;
    }
    stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } return this; }
  }

  NS.Reminder = { ReminderService, FIRED_KEY, INTERVAL_MS, WINDOW_MS };
  if (typeof module === 'object' && module.exports) module.exports = NS.Reminder;
})(typeof globalThis !== 'undefined' ? globalThis : this);
