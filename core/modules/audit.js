'use strict';
/* ============================================================
 * AuditService · append-only 审计链 / 写前快照 / 事务 / 撤销 / 回滚
 *
 * 对标 Cordis「时间可组合性」：每次变更都是 Γ → Γ × (Γ → Γ)，
 * 写之前先留下 before 作为显式逆函数，卸载（撤销）时按 LIFO 回收。
 * 对标 DeepSeek Harness 的 Trajectory：所有事件 append-only，
 * 用 FNV 哈希链串起来，可查询、可重放、可验证是否被篡改。
 *
 * 关键性质：
 *  - 一次变更可包含多个文件/文档写，任一步失败 → 已执行的全部逆序恢复
 *  - 撤销本身也是一条审计事件，绝不修改或删除旧事件（否则哈希链断裂）
 *  - 回滚 CLI 只读这里的审计状态与快照，应用起不来也能恢复
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  const AUDIT_KEY = 'universe_audit';
  const SNAP_PREFIX = 'universe_snap_';
  const GENESIS = '00000000';
  const crypto = typeof module === 'object' && module.exports ? require('node:crypto') : null;

  /** FNV-1a 32bit：零依赖的哈希链 */
  function fnv(text) {
    let h = 0x811c9dc5;
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i) & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }
  function snapshotDigest(snap) {
    const text = JSON.stringify(snap);
    return crypto ? 'sha256:' + crypto.createHash('sha256').update(text).digest('hex') : 'fnv:' + fnv(text);
  }
  function emptyState() { return { version: 1, seq: 0, head: GENESIS, events: [], stables: [] }; }

  class AuditService {
    constructor(options) {
      const o = options || {};
      this.adapter = o.adapter;
      this.control = o.controlAdapter || o.adapter;
      this.guard = o.guard;
      this.permission = o.permission || null;   // 由 createKernel 在装配完成后注入
      this.registry = o.registry || null;       // 事务/回滚后同步运行时模块元数据
      if (this.control.get(AUDIT_KEY) === null) St.writeJson(this.control, AUDIT_KEY, emptyState());
      else this._state();
    }
    _state() {
      const s = St.readJson(this.control, AUDIT_KEY, null);
      if (!s || !Array.isArray(s.events) || !Array.isArray(s.stables)) E.raise('ROLLBACK_FAILED', '审计存储不可用或内容损坏');
      return s;
    }
    _save(state) { St.writeJson(this.control, AUDIT_KEY, state); }
    /** 文档事务（含回滚）落地后，把模块名/说明覆盖同步到运行时 registry 并刷新侧边栏 */
    _syncRuntime(reloadRegistry) {
      if (this.registry && typeof this.registry.applyOverrides === 'function') {
        try {
          if (reloadRegistry) this.registry.syncFromDisk();
          else this.registry.applyOverrides();
        } catch { /* 同步失败不影响事务结果 */ }
      }
    }

    _exec(op) {
      if (op.type === 'doc') {
        if (op.after === null || op.after === undefined) this.adapter.remove(op.key);
        else St.writeJson(this.adapter, op.key, op.after);
        return E.ok({ target: op.key });
      }
      if (op.type === 'file') {
        if (op.after === null || op.after === undefined) return this.guard.remove(op.rel);
        return this.guard.write(op.rel, op.after, op.matchBefore ? op.before : undefined);
      }
      return E.fail('INVALID_PARAMS', `未知变更类型：${op.type}`);
    }
    /** 显式逆：把 op 恢复到写之前的状态 */
    _restore(op) {
      return E.attempt(() => this._exec({ ...op, before: op.after, after: op.before }));
    }
    _failApply(message, applied, snapKey) {
      let restored = 0;
      for (let i = applied.length - 1; i >= 0; i--) {
        if (E.isOk(this._restore(applied[i]))) restored++;
      }
      if (restored === applied.length) {
        try { this.control.remove(snapKey); } catch { /* 保留快照供诊断 */ }
      }
      return E.fail('TRANSACTION_FAILED', `${message}，恢复 ${restored}/${applied.length} 步`);
    }
    _failUndo(message, reverted) {
      let reapplied = 0;
      for (const op of reverted) {
        if (E.isOk(E.attempt(() => this._exec(op)))) reapplied++;
      }
      const details = reapplied < reverted.length ? `，已撤销的步骤仅重新应用 ${reapplied}/${reverted.length} 项` : '';
      return E.fail('ROLLBACK_FAILED', message + details);
    }
    _targets(ops) {
      return ops.map((o) => ({
        type: o.type, target: o.type === 'doc' ? o.key : o.rel,
        action: (o.after === null || o.after === undefined) ? 'delete' : 'write',
      }));
    }
    _append(state, core) {
      const prev = state.head;
      const coreJson = JSON.stringify(core);
      const ev = Object.assign({}, core, { prevHash: prev, hash: fnv(prev + '|' + coreJson), core: coreJson });
      state.events.push(ev);
      state.seq = core.seq;
      state.head = ev.hash;
      return ev;
    }

    _authorize(ops, meta) {
      if (this.permission) {
        const allowed = this.permission.authorize({
          actor: meta.actor || 'user', action: 'write', targets: this._targets(ops), reason: meta.reason,
        });
        if (!E.isOk(allowed)) return allowed;
      }
      for (const op of ops) {
        if (op.type === 'doc') {
          if (St.isControlKey(op.key)) return E.fail('AUDIT_PROTECTED', '宿主控制状态不能直接改写');
        } else if (op.type === 'file') {
          const allowed = this.guard.assertWritable(op.rel);
          if (!E.isOk(allowed)) return allowed;
        } else return E.fail('INVALID_PARAMS', `未知变更类型：${op.type}`);
      }
      return E.ok();
    }

    /**
     * 执行一批原子变更。ops:
     *   {type:'doc',  key, before, after}   after=null 表示删除文档
     *   {type:'file', rel, before, after}   before=null 表示新建文件，after=null 表示删除
     *   matchBefore 表示写入前检查磁盘内容仍与快照一致
     */
    apply(meta, ops) {
      const m = meta || {};
      const list = Array.isArray(ops) ? ops : [];
      if (!list.length) return E.fail('INVALID_PARAMS', '没有需要执行的变更');
      const scope = this.guard.scope();
      const allowed = this._authorize(list, m);
      if (!E.isOk(allowed)) return allowed;

      const state = U.clone(this._state());
      const seq = state.seq + 1;
      const changeId = 'chg_' + U.uid('c');
      const snapKey = SNAP_PREFIX + changeId;
      const snapshot = { changeId, seq, at: Date.now(), scope, ops: U.clone(list) };
      try { St.writeJson(this.control, snapKey, snapshot); }
      catch (err) { return E.fail('TRANSACTION_FAILED', `快照写入失败：${err.message}`); }

      const done = [];
      for (const op of list) {
        let r;
        try { r = this._exec(op); }
        catch (err) { r = E.fail('TRANSACTION_FAILED', err && err.message ? err.message : String(err)); }
        if (!E.isOk(r)) {
          // 事务失败：LIFO 撤销已执行的每一步
          return this._failApply(`第 ${done.length + 1} 步失败（${r.error.message}）`, done, snapKey);
        }
        done.push(op);
      }

      const core = {
        seq, kind: 'change', changeId, at: Date.now(),
        actor: m.actor || 'user', userId: scope.userId, workspaceId: scope.workspaceId,
        tool: U.str(m.tool, 60) || 'unknown', reason: U.str(m.reason, 500),
        targets: this._targets(list), snapshot: snapKey, snapshotDigest: snapshotDigest(snapshot), status: 'applied',
      };
      const ev = this._append(state, core);
      try { this._save(state); }
      catch (err) { return this._failApply(`审计写入失败：${err.message}`, done, snapKey); }
      this._syncRuntime(core.tool === 'cloud.backup.restore' && list.some(op => op.type === 'doc' && op.key === 'registry'));
      return E.ok({ changeId, seq, hash: ev.hash, targets: core.targets, applied: done.length });
    }

    /** 审计查询（append-only，不修改事件） */
    log(query) {
      const q = query || {};
      const s = this._state();
      const scope = this.guard.scope();
      let events = s.events.slice();
      if (q.actor) events = events.filter((e) => e.actor === q.actor);
      if (q.kind) events = events.filter((e) => e.kind === q.kind);
      if (q.tool) events = events.filter((e) => e.tool === q.tool);
      if (q.changeId) events = events.filter((e) => e.changeId === q.changeId || e.targetChangeId === q.changeId);
      if (q.from) events = events.filter((e) => e.at >= q.from);
      if (q.to) events = events.filter((e) => e.at <= q.to);
      if (q.userId) events = events.filter((e) => e.userId === q.userId);
      if (q.scopeOnly === true) events = events.filter((e) => e.userId === scope.userId && e.workspaceId === scope.workspaceId);
      const limit = q.limit === undefined ? 100 : Math.max(0, U.num(q.limit));
      return events.slice(-limit);
    }
    get(changeId) {
      const e = this._state().events.find((x) => x.changeId === changeId && x.kind === 'change');
      return e ? E.ok(e) : E.fail('CHANGE_NOT_FOUND', `找不到变更 ${changeId}`);
    }
    isUndone(changeId) {
      return this._state().events.some((e) => e.kind === 'undo' && e.targetChangeId === changeId);
    }
    /** 哈希链完整性校验：任何篡改都会在这里暴露 */
    verifyChain() {
      const s = this._state();
      let head = GENESIS;
      for (const e of s.events) {
        // 既校验哈希链，也校验事件正文与 core 快照一致：
        // 否则攻击者改了 reason / targets 但保留 hash 也能蒙混过关。
        let core;
        try { core = JSON.parse(e.core); }
        catch { return E.fail('ROLLBACK_FAILED', `审计链第 ${e.seq} 步内容损坏`); }
        const same = ['seq', 'kind', 'at', 'actor', 'userId', 'workspaceId', 'tool', 'reason', 'status', 'snapshotDigest']
          .every((k) => JSON.stringify(core[k]) === JSON.stringify(e[k]))
          && JSON.stringify(core.targets) === JSON.stringify(e.targets);
        if (!same || e.prevHash !== head || fnv(head + '|' + e.core) !== e.hash) {
          return E.fail('ROLLBACK_FAILED', `审计链在第 ${e.seq} 步断裂，可能被篡改`);
        }
        head = e.hash;
      }
      return E.ok({ ok: true, length: s.events.length, head, integrity: 'intact' });
    }

    _restoreSnapshot(ops, meta) {
      const allowed = this._authorize(ops, meta || {});
      if (!E.isOk(allowed)) return allowed;
      const restored = [];
      for (let i = ops.length - 1; i >= 0; i--) {
        const op = ops[i];
        const current = E.attempt(() => op.type === 'file'
          ? this.guard.read(op.rel) : E.ok(JSON.parse(this.adapter.get(op.key) ?? 'null')));
        const failure = `第 ${i + 1} 步恢复失败`;
        if (!E.isOk(current)) {
          return this._failUndo(`${failure}（${current.error.message}）`, restored.reverse());
        }
        if (JSON.stringify(current.data) !== JSON.stringify(op.after ?? null)) {
          return this._failUndo(`${failure}（目标已发生其他改动：${op.rel || op.key}）`, restored.reverse());
        }
        const result = this._restore(op);
        if (!E.isOk(result)) {
          return this._failUndo(`${failure}（${result.error.message}）`, restored.reverse());
        }
        restored.push(op);
      }
      return E.ok({ restored: ops.length });
    }
    _appendAction(kind, meta, extra) {
      const state = U.clone(this._state());
      const scope = this.guard.scope();
      const core = Object.assign({
        seq: state.seq + 1, kind, at: Date.now(), actor: (meta && meta.actor) || 'user',
        userId: scope.userId, workspaceId: scope.workspaceId,
        tool: (meta && meta.tool) || kind, reason: U.str(meta && meta.reason, 500),
        targets: [], status: 'applied',
      }, extra || {});
      const ev = this._append(state, core);
      this._save(state);
      return ev;
    }

    /** 撤销单条变更：恢复 before，并把「撤销」本身记进审计链 */
    undo(changeId, meta) {
      const ev = this.get(changeId);
      if (!E.isOk(ev)) return ev;
      if (this.isUndone(changeId)) return E.fail('CHANGE_NOT_FOUND', `变更 ${changeId} 已被撤销`);
      const snap = St.readJson(this.control, SNAP_PREFIX + changeId, null);
      if (!snap || !Array.isArray(snap.ops)) return E.fail('CHANGE_NOT_FOUND', `快照缺失：${changeId}`);
      const scope = this.guard.scope();
      if (ev.data.workspaceId !== scope.workspaceId || snap.scope?.workspaceId !== scope.workspaceId) {
        return E.fail('CROSS_WORKSPACE_DENIED', '不能撤销其它工作区的变更');
      }
      if (ev.data.userId !== scope.userId || snap.scope?.userId !== scope.userId) {
        return E.fail('CROSS_USER_DENIED', '不能撤销其它用户的变更');
      }
      if (snap.changeId !== changeId || snap.seq !== ev.data.seq || JSON.stringify(this._targets(snap.ops)) !== JSON.stringify(ev.data.targets)) {
        return E.fail('ROLLBACK_FAILED', '快照与审计事件不匹配');
      }
      // 旧版审计事件没有快照摘要，仍可通过目标及当前状态校验撤销。
      if (ev.data.snapshotDigest) {
        const core = E.attempt(() => E.ok(JSON.parse(ev.data.core)));
        if (!E.isOk(core) || core.data.snapshotDigest !== ev.data.snapshotDigest || snapshotDigest(snap) !== ev.data.snapshotDigest) {
          return E.fail('ROLLBACK_FAILED', '快照内容校验失败');
        }
      }
      const r = this._restoreSnapshot(snap.ops, meta);
      if (!E.isOk(r)) return r;
      let action;
      try {
        action = this._appendAction('undo', { tool: 'undo', ...meta }, { targetChangeId: changeId, restored: r.data.restored });
      } catch (err) {
        return this._failUndo(`审计写入失败：${err.message}`, snap.ops);
      }
      this._syncRuntime(ev.data.tool === 'cloud.backup.restore' &&
        snap.ops.some(op => op.type === 'doc' && op.key === 'registry'));
      return E.ok({ changeId, undone: true, event: action.seq, restored: r.data.restored });
    }

    /** 回滚：上一步 / 指定步数 / 指定 seq / 上一稳定点 */
    rollback(options, meta) {
      const o = options || {};
      const s = this._state();
      const changes = s.events.filter((e) => e.kind === 'change' && !this.isUndone(e.changeId));
      let targets;
      if (o.toStable === true) {
        const stables = s.stables.slice().sort((a, b) => a.seq - b.seq);
        const last = stables[stables.length - 1];
        if (!last) return E.fail('CHANGE_NOT_FOUND', '还没有稳定点，请先 markStable');
        targets = changes.filter((e) => e.seq > last.seq);
      } else if (o.toSeq !== undefined) {
        targets = changes.filter((e) => e.seq > U.num(o.toSeq));
      } else {
        const steps = o.steps === undefined ? 1 : Math.max(1, U.num(o.steps));
        targets = changes.slice(-steps);
      }
      targets.sort((a, b) => b.seq - a.seq);   // LIFO
      const undone = [];
      for (const e of targets) {
        const r = this.undo(e.changeId, { actor: (meta && meta.actor) || 'user', tool: 'rollback', reason: (meta && meta.reason) || '批量回滚' });
        if (!E.isOk(r)) return r;
        undone.push(e.changeId);
      }
      return E.ok({ undone, count: undone.length, mode: o.toStable ? 'stable' : o.toSeq !== undefined ? 'toSeq' : 'steps' });
    }

    markStable(label, meta) {
      const state = U.clone(this._state());
      const seq = state.seq;
      const at = Date.now();
      state.stables.push({ seq, at, label: U.str(label, 80) || '稳定点', userId: this.guard.scope().userId });
      const ev = this._append(state, {
        seq: seq + 1, kind: 'stable', at, actor: (meta && meta.actor) || 'user',
        userId: this.guard.scope().userId, workspaceId: this.guard.scope().workspaceId,
        tool: 'mark_stable', reason: U.str(label, 200), targets: [], status: 'applied', stableSeq: seq,
      });
      this._save(state);
      return E.ok({ seq: ev.seq, at, label });
    }
    stables() { return this._state().stables.slice(); }
  }

  NS.Audit = { AuditService, AUDIT_KEY, SNAP_PREFIX, fnv };
  if (typeof module === 'object' && module.exports) module.exports = NS.Audit;
})(typeof globalThis !== 'undefined' ? globalThis : this);
