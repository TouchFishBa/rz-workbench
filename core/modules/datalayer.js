'use strict';
/* ============================================================
 * UnifiedDataLayer · Agent 统一数据访问层
 * 工作台内任意已接入模块的数据都只通过这一层进出（全部经注册中心鉴权）。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  class UnifiedDataLayer {
    constructor(registry) { this.registry = registry; }

    query(options) {
      const o = options || {};
      return E.attempt(() => {
        if (!o.moduleId) E.raise('INVALID_PARAMS', '缺少 moduleId');
        return this.registry.invoke(o.moduleId, 'query', o.params || {}, o.context || { actor: 'agent' });
      });
    }

    /** 跨模块查询：modules 为空时查询所有启用模块（Agent 模块自身除外） */
    queryMany(options) {
      const o = options || {};
      return E.attempt(() => {
        const ids = Array.isArray(o.modules) && o.modules.length ? o.modules
          : [...this.registry.modules.values()].filter((m) => m.state === 'enabled' && m.id !== 'agent').map((m) => m.id);
        const results = {};
        for (const id of ids) {
          results[id] = this.registry.invoke(id, 'query', o.params || {}, o.context || { actor: 'agent' });
        }
        return { moduleIds: ids, results };
      });
    }

    /** 全局关键词检索：按模块分组返回命中记录 */
    searchAll(options) {
      const o = options || {};
      return E.attempt(() => {
        const hits = [];
        for (const m of this.registry.modules.values()) {
          if (m.state !== 'enabled' || m.id === 'agent') continue;
          const r = this.registry.invoke(m.id, 'query', {
            search: o.search || '', from: o.from, to: o.to, limit: o.limit || 20, tags: o.tags,
          }, { actor: 'agent' });
          if (E.isOk(r) && r.data && r.data.items && r.data.items.length) {
            hits.push({ moduleId: m.id, moduleName: m.metadata.name, items: r.data.items, total: r.data.total });
          }
        }
        return { hits, total: hits.reduce((n, h) => n + h.items.length, 0) };
      });
    }

    mutate(options) {
      const o = options || {};
      return E.attempt(() => {
        if (!o.moduleId) E.raise('INVALID_PARAMS', '缺少 moduleId');
        return this.registry.invoke(o.moduleId, 'mutate', { action: o.action, payload: o.payload || {} }, o.context || { actor: 'agent' });
      });
    }

    /** 给 LLM / 界面看的模块能力清单 */
    describe() { return this.registry.digest(); }
    schemas() {
      const out = {};
      for (const m of this.registry.modules.values()) {
        if (m.state === 'enabled') out[m.id] = NS.Schema.describeForAgent(m.schema);
      }
      return out;
    }
  }

  NS.DataLayer = { UnifiedDataLayer };
  if (typeof module === 'object' && module.exports) module.exports = NS.DataLayer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
