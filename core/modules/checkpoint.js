'use strict';
/* ============================================================
 * CheckpointService · 对话检查点
 *
 * 每条用户消息处理前捕获一次工作台全量状态（增量链存储）：
 * 首个检查点存全量，之后只存相对上一个检查点重建态的差异。
 * 纯链式重建工作台业务状态，保留控制权限、审计和恢复材料。
 * 对话回撤同时截断消息和检查点索引，之后从保留的对话继续。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  const PREFIX = 'chat_ckpt_';
  const INDEX = PREFIX + 'index';
  const HISTORY = 'data_agent';
  const isCheckpointed = (key) => key !== HISTORY && !St.isControlKey(key);

  class CheckpointService {
    constructor(options) {
      const o = options || {};
      this.adapter = o.adapter;
      this.control = o.controlAdapter || o.adapter;
      this.registry = o.registry || null;
    }
    _index() {
      const v = St.readJson(this.control, INDEX, null);
      return v && Array.isArray(v.list) ? v.list : [];
    }
    _doc(id) { return St.readJson(this.control, PREFIX + id, null); }
    _live() {
      const m = new Map();
      for (const k of this.adapter.keys()) if (isCheckpointed(k)) m.set(k, this.adapter.get(k));
      return m;
    }
    /** 纯链式重建：base 全量 + 后续增量，得到第 upto 个检查点时刻的状态 */
    _fold(list, upto) {
      const m = new Map();
      for (let i = 0; i <= upto; i++) {
        const d = this._doc(list[i].id);
        if (!d) continue;
        if (d.base) m.clear();
        else for (const k of d.del || []) m.delete(k);
        for (const [k, v] of Object.entries(d.set || {})) if (isCheckpointed(k)) m.set(k, v);
      }
      return m;
    }
    /** 用户消息处理前调用；返回检查点 id，供界面按钮定位 */
    capture(messageId) {
      const list = this._index();
      const cur = this._live();
      const id = U.uid('ck');
      let doc;
      if (!list.length) {
        doc = { id, messageId: U.str(messageId), at: Date.now(), base: true, set: Object.fromEntries(cur), del: [] };
      } else {
        const prev = this._fold(list, list.length - 1);
        const set = {}, del = [];
        for (const [k, v] of cur) if (!prev.has(k) || prev.get(k) !== v) set[k] = v;
        for (const k of prev.keys()) if (!cur.has(k)) del.push(k);
        doc = { id, messageId: U.str(messageId), at: Date.now(), base: false, set, del };
      }
      St.writeJson(this.control, PREFIX + id, doc);
      list.push({ id, messageId: U.str(messageId), at: doc.at });
      St.writeJson(this.control, INDEX, { list });
      return id;
    }
    list() { return this._index(); }
    rollbackTo(id, { rewindChat = false } = {}) {
      const indexBefore = this.control.get(INDEX);
      const list = this._index();
      const idx = list.findIndex((x) => x.id === id);
      if (idx < 0) return E.fail('CHANGE_NOT_FOUND', '找不到这个回撤点');
      const checkpoint = list[idx];
      const chatChanges = [];
      let chat;
      if (rewindChat) {
        const historyBefore = this.adapter.get(HISTORY);
        const rows = St.readJson(this.adapter, HISTORY, null);
        const schema = this.registry.get('agent').schema;
        const messages = Array.isArray(rows) ? NS.Schema.applyQuery(rows, { sortDir: 'asc' }, schema).items : [];
        const cut = messages.findIndex((message) => message.id === checkpoint.messageId && message.role === 'user');
        if (cut < 0) return E.fail('CHANGE_NOT_FOUND', '找不到这个回撤点对应的用户消息');
        const removedMessageIds = messages.slice(cut).map((message) => message.id);
        chat = { messageId: checkpoint.messageId, draft: messages[cut].content, removedMessageIds };
        chatChanges.push({ store: this.adapter, key: HISTORY, before: historyBefore, after: JSON.stringify(messages.slice(0, cut)) });
        chatChanges.push({ store: this.control, key: INDEX, before: indexBefore, after: JSON.stringify({ list: list.slice(0, idx) }) });
      }
      const target = this._fold(list, idx);
      const live = this._live();
      const changes = [];
      let restored = 0, removed = 0;
      for (const [key, after] of target) {
        const before = live.get(key) ?? null;
        if (before === after) continue;
        changes.push({ store: this.adapter, key, before, after });
        restored += 1;
      }
      for (const [key, before] of live) {
        if (target.has(key)) continue;
        changes.push({ store: this.adapter, key, before, after: null });
        removed += 1;
      }
      const write = ({ store, key }, value) => value === null ? store.remove(key) : store.set(key, value);
      const applied = [];
      try {
        for (const change of changes.concat(chatChanges)) {
          write(change, change.after);
          applied.push(change);
        }
        this.registry?.syncFromDisk?.();
      } catch (error) {
        let recoveryFailed = false;
        for (const change of applied.reverse()) {
          try { write(change, change.before); } catch { recoveryFailed = true; }
        }
        try { this.registry?.syncFromDisk?.(); } catch { recoveryFailed = true; }
        return E.fail('ROLLBACK_FAILED', recoveryFailed ? '回撤失败，部分状态未能恢复' : `回撤失败，已恢复原状态：${error.message}`);
      }
      return E.ok({ id, at: checkpoint.at, restored, removed, ...chat });
    }
  }

  NS.Checkpoint = { CheckpointService, PREFIX, INDEX };
  if (typeof module === 'object' && module.exports) module.exports = NS.Checkpoint;
})(typeof globalThis !== 'undefined' ? globalThis : this);
