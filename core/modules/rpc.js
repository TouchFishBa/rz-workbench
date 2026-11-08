'use strict';
/* ============================================================
 * 统一 RPC 调用表（Node Workbench / 浏览器 Demo 共用）
 * 所有模块访问、Agent 对话、生命周期管理都收敛为 rpc(method, payload)。
 * 恒返回 { success, data, error }。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  function bumpVersion(v) {
    const p = (U.str(v) || '1.0.0').split('.').map((x) => Number(x) || 0);
    while (p.length < 3) p.push(0);
    p[2] += 1;
    return p.join('.');
  }

  async function handle(kernel, method, payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const R = kernel.registry, D = kernel.datalayer, A = kernel.agent, G = kernel.generator;
    const actor = p.actor === 'agent' ? 'agent' : 'user';
    try {
      switch (method) {
        // ---------- 注册中心 ----------
        case 'registry.list': return E.ok(R.describeAll());
        case 'registry.digest': return E.ok({ modules: D.describe(), schemas: D.schemas(), errors: E.MESSAGES });

        // ---------- 模块统一调用 ----------
        case 'module.invoke': return R.invoke(p.moduleId, p.method, p.params || {}, p.context || { actor });
        case 'module.query': return R.invoke(p.moduleId, 'query', p.params || {}, { actor });
        case 'module.mutate': return R.invoke(p.moduleId, 'mutate', { action: p.action, payload: p.payload || {} }, { actor });
        case 'module.schema': return R.invoke(p.moduleId, 'schema', {}, { actor });
        case 'module.describe': return R.invoke(p.moduleId, 'describe', {}, { actor });
        case 'module.export': return R.invoke(p.moduleId, 'export', {}, { actor });
        case 'module.import': return R.invoke(p.moduleId, 'mutate', { action: 'import', payload: { records: p.records, mode: p.mode } }, { actor });
        case 'module.clearSamples': return R.invoke(p.moduleId, 'mutate', { action: 'clear-samples', payload: {} }, { actor });
        case 'module.clearAll': return R.invoke(p.moduleId, 'mutate', { action: 'clear', payload: {} }, { actor });
        case 'module.seedSamples': return R.seedSamples(p.moduleId, { force: !!p.force });
        case 'registry.seedSamples': return R.setSeedSamples(!!p.enabled);

        // ---------- 生命周期 ----------
        case 'module.enable': return R.enable(p.moduleId);
        case 'module.disable': return R.disable(p.moduleId);
        case 'module.uninstall': return R.uninstall(p.moduleId, { purge: !!p.purge, force: !!p.force });
        case 'module.permissions': return R.setPermissions(p.moduleId, p.permissions || {});
        case 'module.register': return R.register(p.definition || p.def);
        case 'module.upgrade': {
          const mod = R.get(p.moduleId);
          if (!mod) return E.fail('MODULE_NOT_FOUND');
          const rec = R.manifest.modules[p.moduleId] || {};
          const builtin = (NS.ModuleDefs || []).find((d) => d.metadata.id === p.moduleId);
          if (builtin && U.compareVersion(builtin.metadata.version, rec.version) > 0) return R.upgrade(p.moduleId, builtin);
          if (rec.custom && rec.customDef) {
            const next = U.clone(rec.customDef);
            next.metadata = Object.assign({}, next.metadata, { version: bumpVersion(rec.version) });
            return R.upgrade(p.moduleId, next);
          }
          return E.ok({ id: p.moduleId, version: rec.version, message: '已是最新版本，结构与数据保持不变' });
        }
        case 'module.modify': return G.modify(p.moduleId, p.patch || {});
        case 'module.previewGenerate': return E.ok(G.preview(p.text || '', Date.now()));
        case 'module.generate': return G.generate(p.text || '');

        // ---------- 统一数据访问层 ----------
        case 'datalayer.query': return D.query({ moduleId: p.moduleId, params: p.params || {}, context: { actor: 'agent' } });
        case 'datalayer.queryMany': return D.queryMany({ modules: p.modules, params: p.params || {}, context: { actor: 'agent' } });
        case 'datalayer.searchAll': return D.searchAll({ search: p.search, from: p.from, to: p.to, tags: p.tags, limit: p.limit });

        // ---------- Agent ----------
        case 'agent.chat': return E.ok(await A.chat(p));
        case 'agent.confirm': return E.ok(await A.confirm(p));
        case 'agent.cancel': return E.ok(A.cancel(p.token));
        case 'agent.config': return E.ok(A.getConfig());
        case 'agent.config.set': return E.ok(A.setConfig(p.config || p));
        case 'agent.history': return E.ok({ items: A.history(p.limit) });
        case 'agent.history.clear': return E.ok({ ok: A.clearHistory() });

        default: return E.fail('UNKNOWN_METHOD', `未知接口：${method}`);
      }
    } catch (err) {
      return E.fromError(err);
    }
  }

  NS.RPC = { handle, bumpVersion };
  if (typeof module === 'object' && module.exports) module.exports = NS.RPC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
