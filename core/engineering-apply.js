'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { StoreError } = require('./store');

const LOCK = 'apply_pending';
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const busy = () => new StoreError('另一个应用操作尚未结束。请先完成或恢复该任务。', 'CONFLICT');

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}

class EngineeringApplications {
  constructor(adapter, workspaces) {
    this.adapter = adapter;
    this.workspaces = workspaces;
  }

  read(key) { return JSON.parse(this.adapter.get(key)); }
  create(key, value) { return this.adapter.create(key, JSON.stringify(value)); }
  save(key, value) { this.adapter.set(key, JSON.stringify(value)); }

  last(id) {
    const prefix = `apply_result_${id}_`;
    const latest = this.adapter.keys().reduce((n, key) => {
      const revision = key.startsWith(prefix) ? Number(key.slice(prefix.length)) : 0;
      return Number.isSafeInteger(revision) && revision > n ? revision : n;
    }, 0);
    return latest ? this.read(prefix + latest) : null;
  }

  owner(lock) {
    const prefix = `apply_claim_${lock.attempt}_`;
    const epoch = this.adapter.keys().reduce((n, key) => {
      const value = key.startsWith(prefix) ? Number(key.slice(prefix.length)) : 0;
      return Number.isSafeInteger(value) && value > n ? value : n;
    }, 0);
    return { epoch, key: prefix + (epoch + 1), pid: (epoch ? this.read(prefix + epoch)?.pid : null) ?? lock.pid };
  }

  progress(lock) {
    return this.read(`apply_progress_${lock.attempt}`) || { remaining: 0 };
  }

  review(id, revision, check) {
    const pending = this.read(LOCK);
    if (pending) {
      if (pending.id !== id) return { state: 'busy' };
      const owner = this.owner(pending);
      const progress = this.progress(pending);
      const interrupted = progress.released === owner.epoch || !alive(owner.pid);
      return { state: interrupted ? 'interrupted' : 'busy', detail: progress.detail, revision: pending.plan.revision };
    }
    const last = this.last(id);
    const plan = this.workspaces.planApplication(id, revision, last?.revision || 1);
    const counts = { added: 0, modified: 0, deleted: 0 };
    for (const { before, after } of plan.changes) counts[before === null ? 'added' : after === null ? 'deleted' : 'modified']++;
    const result = { revision, sourceDir: plan.sourceDir, counts, last, conflicts: plan.conflicts.slice(0, 50),
      lastAttempt: this.read(`apply_status_${id}`) };
    if (last?.revision === revision) return { ...result, state: 'applied' };
    if (plan.conflicts.length) return { ...result, state: 'conflict', conflictCount: plan.conflicts.length };
    if (!plan.changes.length) return { ...result, state: 'empty' };
    if (check?.state !== 'passed' || check.phase !== 'finished' || check.stale || !check.checkedAt ||
        check.revision !== revision || check.candidateId !== plan.candidateId) return { ...result, state: 'unverified' };
    const verificationId = digest(check);
    const confirmation = digest([id, plan, verificationId]);
    return { ...result, state: 'ready', confirmation, verificationId, checkKind: check.kind, checkedAt: check.checkedAt, plan };
  }

  perform(id, revision, confirmation, check) {
    const { plan, ...review } = this.review(id, revision, check);
    if (review.state === 'applied' && review.last.confirmation === confirmation) return review.last;
    if (review.state === 'busy' || review.state === 'interrupted') throw busy();
    if (review.state !== 'ready' || review.confirmation !== confirmation) {
      throw new StoreError('应用预览已变化或当前候选未通过验收，请重新预览', 'CONFLICT');
    }

    const lock = { id, attempt: randomUUID(), pid: process.pid, plan };
    if (!this.create(LOCK, lock)) throw busy();
    let remaining = 0;
    let receipt;
    let currentPath;
    try {
      const write = this.workspaces.applicationWriter(id, plan);
      for (const step of plan.steps) {
        currentPath = step.path;
        write(step, { attempt: lock.attempt, mark: () => {
          this.save(`apply_progress_${lock.attempt}`, { remaining: remaining + 1 });
          remaining++;
        } });
      }
      currentPath = undefined;
      this.workspaces.verifyApplication(id, plan);
      receipt = { state: 'applied', attempt: lock.attempt, revision, sourceDir: plan.sourceDir, candidateId: plan.candidateId,
        counts: review.counts, confirmation, verificationId: review.verificationId, checkKind: review.checkKind,
        checkedAt: review.checkedAt, appliedAt: Date.now() };
      if (!this.create(`apply_result_${id}_${revision}`, receipt)) throw new StoreError('应用记录已存在', 'CONFLICT');
    } catch (err) {
      const committed = this.last(id);
      if (committed?.attempt === lock.attempt) receipt = committed;
      else {
        const detail = err instanceof StoreError ? err.message : `写入原工作区失败${currentPath ? `：${currentPath}` : ''}`;
        return this.rollback(lock, 0, remaining, detail);
      }
    }
    this.release(lock);
    return receipt;
  }

  recover(id) {
    const lock = this.read(LOCK);
    if (!lock || lock.id !== id) throw new StoreError('此任务没有待恢复的应用', 'NOT_FOUND');
    const owner = this.owner(lock);
    const progress = this.progress(lock);
    if (progress.released !== owner.epoch && alive(owner.pid)) throw busy();
    if (!this.create(owner.key, { pid: process.pid })) throw busy();
    if (this.read(LOCK)?.attempt !== lock.attempt) {
      this.adapter.remove(owner.key);
      throw new StoreError('应用已由另一个宿主处理', 'CONFLICT');
    }
    const committed = this.last(id);
    if (committed?.attempt === lock.attempt) {
      this.release(lock);
      return committed;
    }
    return this.rollback(lock, owner.epoch + 1, progress.remaining, progress.detail || '上次应用已中断');
  }

  rollback(lock, epoch, remaining, detail) {
    const { id, plan, attempt } = lock;
    const key = `apply_progress_${attempt}`;
    try {
      const write = this.workspaces.applicationWriter(id, plan);
      while (remaining) {
        write(plan.steps[remaining - 1], { reverse: true, attempt });
        this.save(key, { remaining: remaining - 1, detail });
        remaining--;
      }
    } catch (err) {
      const path = plan.steps[remaining - 1]?.path;
      const reason = err instanceof StoreError ? err.message : '恢复写入失败';
      this.save(key, { remaining, detail: reason, released: epoch });
      return { state: 'interrupted', revision: plan.revision, detail: reason, path };
    }
    const result = { state: 'rolled_back', revision: plan.revision, detail, at: Date.now() };
    this.save(`apply_status_${id}`, result);
    this.release(lock);
    return result;
  }

  release(lock) {
    if (this.read(LOCK)?.attempt !== lock.attempt) throw busy();
    this.adapter.remove(LOCK);
    this.adapter.remove(`apply_progress_${lock.attempt}`);
    for (const key of this.adapter.keys().filter((key) => key.startsWith(`apply_claim_${lock.attempt}_`))) this.adapter.remove(key);
  }
}

module.exports = { EngineeringApplications };
