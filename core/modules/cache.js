'use strict';
/* ============================================================
 * CacheService · 工作台临时缓存的清单与清理
 *
 * 「删除所有临时缓存」的落点。只清真正的临时状态：
 *   brain       大脑连通性缓存（30s TTL，清掉后下次重新探测）
 *   proposals   待确认的变更提案（清掉 = 放弃这些待确认操作）
 *   reminders   提醒去重表（清掉后 24h 窗口内已弹过的提醒可能再弹）
 *   logMemory   Demo 模式的内存日志（文件持久化日志不在这里，绝不动）
 *   processLogs 进程日志内存缓冲（宿主注入；磁盘 JSONL 日志不受影响）
 * 业务数据、配置文件、持久化日志永远不属于「临时缓存」。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  class CacheService {
    constructor(options) {
      const o = options || {};
      this.agent = o.agent || null;
      this.logstore = o.logstore || null;
      this.adapter = o.adapter || null;
      this.host = o.host || null;   // 可选：processLogStats / clearProcessLogs
    }

    /** 缓存清单：每项带数量/年龄/危险性说明，供预览与回答共用 */
    inventory() {
      const items = [];
      const a = this.agent;
      if (a) {
        const brain = a._lastBrainTest;
        items.push({
          id: 'brain', name: '大脑状态缓存', count: brain ? 1 : 0,
          ageMs: brain ? Date.now() - brain.at : null,
          description: '模型连通性探测结果（30 秒复用）；清掉后下次重新探测', danger: false,
        });
        items.push({
          id: 'proposals', name: '待确认提案', count: a.pending ? a.pending.size : 0,
          description: '还没确认的变更预览；清掉等于放弃这些待确认操作', danger: true,
        });
      }
      if (this.adapter) {
        const fired = St.readJson(this.adapter, 'agent_reminders', {});
        items.push({
          id: 'reminders', name: '提醒去重表', count: Object.keys(fired || {}).length,
          description: '已弹过提醒的记录；清掉后 24 小时窗口内的提醒可能再弹一次', danger: true,
        });
      }
      if (this.logstore && !this.logstore.supported) {
        items.push({
          id: 'logMemory', name: '内存日志（Demo）', count: this.logstore.memLogs.length + this.logstore.memJournal.length,
          description: '浏览器 Demo 的内存日志与操作流水；清掉即丢失', danger: true,
        });
      }
      if (this.host && typeof this.host.processLogStats === 'function') {
        const s = this.host.processLogStats() || {};
        items.push({
          id: 'processLogs', name: '进程日志缓冲', count: U.num(s.lines, 0),
          description: '项目运行日志的内存缓冲；磁盘上的持久化日志不受影响', danger: true,
        });
      }
      return { items, total: items.reduce((n, i) => n + i.count, 0) };
    }

    /** 定向清理；ids 为空 = 全部。返回每项结果，绝不碰业务数据与持久化文件 */
    clear(ids) {
      return E.attempt(() => {
        const want = Array.isArray(ids) && ids.length ? ids.map((x) => U.str(x)) : null;
        const known = this.inventory().items;
        const cleared = [], skipped = [];
        for (const item of known) {
          if (want && !want.includes(item.id)) continue;
          if (!item.count) { skipped.push({ id: item.id, reason: '本来就是空的' }); continue; }
          switch (item.id) {
            case 'brain': this.agent._lastBrainTest = null; break;
            case 'proposals': this.agent.pending.clear(); break;
            case 'reminders': this.adapter.remove('agent_reminders'); break;
            case 'logMemory': this.logstore.memLogs.length = 0; this.logstore.memJournal.length = 0; break;
            case 'processLogs': this.host.clearProcessLogs(); break;
            default: skipped.push({ id: item.id, reason: '不知道怎么清' }); continue;
          }
          cleared.push({ id: item.id, name: item.name, removed: item.count });
        }
        if (want) {
          for (const id of want) if (!known.some((i) => i.id === id)) skipped.push({ id, reason: '没有这个缓存项' });
        }
        return E.ok({ cleared, skipped });
      });
    }
  }

  NS.Cache = { CacheService };
  if (typeof module === 'object' && module.exports) module.exports = NS.Cache;
})(typeof globalThis !== 'undefined' ? globalThis : this);