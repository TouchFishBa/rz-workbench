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
    /**
     * 普通数据写入不走 registry 的生命周期钩子，以前不会推 change 事件，
     * 侧边栏计数与新增模块的入口都要用户手动刷新才更新。这里统一补一次广播。
     * 注意：对话历史由 agent 模块内部直接写入，不经 RPC，所以不会因此重渲染聊天输入框。
     */
    const changed = (result, type, id) => {
      if (result && result.success && R && typeof R.emit === 'function') {
        try { R.emit('changed', { type: type || 'mutated', id: id || null, at: Date.now() }); } catch { /* 事件不能影响结果 */ }
      }
      return result;
    };
    const changedAny = (value, type, id) => {
      try {
        if (value && value.ok) R.emit('changed', { type: type || 'mutated', id: id || null, at: Date.now() });
      } catch { /* 事件不能影响结果 */ }
      return value;
    };
    try {
      switch (method) {
        // ---------- 宿主能力（仅 Node 环境注入） ----------
        case 'system.dataDir': return kernel.host && kernel.host.dataDirInfo
          ? E.ok(kernel.host.dataDirInfo()) : E.ok({ supported: false });
        case 'system.dataDir.set': return kernel.host && kernel.host.setDataDir
          ? E.ok(kernel.host.setDataDir(p.dir)) : E.fail('METHOD_NOT_ALLOWED', '演示模式使用浏览器存储，不能修改数据目录');

        // ---------- 注册中心 ----------
        case 'registry.list': return E.ok(R.describeAll());
        case 'registry.digest': return E.ok({ modules: D.describe(), schemas: D.schemas(), errors: E.MESSAGES });

        // ---------- 模块统一调用 ----------
        case 'module.invoke': return R.invoke(p.moduleId, p.method, p.params || {}, p.context || { actor });
        case 'module.query': return R.invoke(p.moduleId, 'query', p.params || {}, { actor });
        case 'module.mutate': return changed(R.invoke(p.moduleId, 'mutate', { action: p.action, payload: p.payload || {} }, { actor }), 'mutated', p.moduleId);
        case 'module.schema': return R.invoke(p.moduleId, 'schema', {}, { actor });
        case 'module.describe': return R.invoke(p.moduleId, 'describe', {}, { actor });
        case 'module.export': return R.invoke(p.moduleId, 'export', {}, { actor });
        case 'module.import': return changed(R.invoke(p.moduleId, 'mutate', { action: 'import', payload: { records: p.records, mode: p.mode } }, { actor }), 'imported', p.moduleId);
        case 'module.clearSamples': return changed(R.invoke(p.moduleId, 'mutate', { action: 'clear-samples', payload: {} }, { actor }), 'cleared', p.moduleId);
        case 'module.clearAll': return changed(R.invoke(p.moduleId, 'mutate', { action: 'clear', payload: {} }, { actor }), 'cleared', p.moduleId);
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
        case 'agent.chat': {
          const safe = Object.assign({}, p);
          if (safe.images !== undefined) {
            const imgs = Array.isArray(safe.images) ? safe.images : [];
            safe.images = imgs.filter((x) => typeof x === 'string'
              && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(x) && x.length <= 4_000_000).slice(0, 4);
          }
          // 流式输出：回调是同进程函数，只能由宿主注入 kernel.emit，绝不能放进 RPC payload
          //（Electron IPC / HTTP 都无法序列化函数）。事件走独立的 chat-stream 通道，
          // 不复用 change —— 后者会让整页重绘，把用户正在输入的草稿和待发图片冲掉。
          const emitEvent = typeof kernel.emit === 'function' ? kernel.emit : null;
          const turnId = U.str(p.turnId, 64);
          if (p.stream === true && emitEvent && turnId) {
            const push = (phase, text) => {
              try { emitEvent('chat-stream', { turnId, phase, text: U.str(text, 4000), at: Date.now() }); }
              catch { /* 事件推送失败不影响回答本身 */ }
            };
            safe.onDelta = (piece) => push('delta', piece);
            safe.onToolCalls = () => push('reset', '');
            safe.onReasoning = () => push('reasoning', '');
          } else {
            safe.stream = false; // 老客户端 / 测试沙箱：保持一次性返回
          }
          const r = await A.chat(safe);
          // 只有「自动写入」真的改了数据才广播；普通一问一答不能触发页面刷新，
          // 否则用户正在打的字 / 待发送的图片会被 90ms 后的重渲染冲掉。
          if (r && r.autoApplied) {
            try { R.emit('changed', { type: 'mutated', id: null, at: Date.now() }); } catch { /* noop */ }
          }
          return E.ok(r);
        }
        case 'agent.confirm': return E.ok(changedAny(await A.confirm(p), 'mutated'));
        case 'agent.cancel': return E.ok(A.cancel(p.token));
        case 'agent.config': return E.ok(A.getConfig());
        case 'agent.config.set': return E.ok(A.setConfig(p.config || p));
        case 'agent.brain': return E.ok(A.brain());
        case 'agent.profiles': return E.ok(A.profiles());
        case 'agent.profile.select': return E.ok(A.switchProfile(p.id));
        case 'agent.profile.save': return E.ok(A.saveProfile(p.name, p.config));
        case 'agent.profile.remove': return E.ok(A.removeProfile(p.id));
        case 'agent.profile.get': return E.ok(A.getProfile(p.id));
        case 'agent.profile.update': return E.ok(A.updateProfile(p.id, p.config || p));
        case 'agent.identity': return E.ok(A.identity());
        case 'agent.identity.set': return E.ok(A.setIdentity(p.identity || p));
        case 'agent.writeMode': return E.ok({ mode: A.writeMode() });
        case 'agent.writeMode.set': return E.ok({ mode: A.setWriteMode(p.mode) });
        case 'agent.tools': return E.ok({ tools: A.tools() });
        case 'agent.testBrain': return E.ok(await A.testBrain());
        case 'agent.brainStatus': return E.ok(await A.brainStatus());
        case 'agent.testConfig': return E.ok(await A.testConfig(p.config || p));
        case 'agent.history': return E.ok({ items: A.history(p.limit) });
        case 'agent.history.clear': return E.ok({ ok: A.clearHistory() });

        // ---------- 到点提醒 ----------
        case 'reminder.upcoming': return E.ok({ items: kernel.reminders ? kernel.reminders.upcoming(p.hours || 24) : [] });
        case 'reminder.scan': return E.ok({ items: kernel.reminders ? kernel.reminders.scan(Date.now()) : [] });

        // ---------- 模块宇宙：统一模块模型 / 全局感知 / 审计与回滚 ----------
        case 'universe.call': {
          const actor = p.actor === 'system' || p.actor === 'agent' ? p.actor : 'user';
          return NS.AgentOps.execute(U.str(p.tool), p.args || {}, {
            universe: kernel.universe, audit: kernel.audit, permission: kernel.permission,
            guard: kernel.guard, registry: R, actor,
          });
        }
        case 'universe.scope': return E.ok({ scope: kernel.guard.scope(), permission: kernel.permission.describe() });
        // 用户隔离域：只允许前端用户通道切换，Agent 不能用它绕过 owner 校验
        case 'universe.users': return E.ok({ users: [...kernel.guard.users.keys()], current: kernel.guard.scope().userId });
        case 'universe.addUser': {
          if (!U.str(p.id)) return E.fail('INVALID_PARAMS', '缺少用户 id');
          kernel.guard.registerUser(p.id, { workspaceId: kernel.guard.scope().workspaceId });
          return E.ok({ users: [...kernel.guard.users.keys()] });
        }
        case 'universe.setUser': return kernel.guard.setUser(p.id);
        case 'universe.export': return E.ok({
          format: 'mydesk-universe-backup', version: 1, exportedAt: Date.now(),
          modules: kernel.universe._doc(),
          audit: { events: kernel.audit.log({ limit: 100000 }), stables: kernel.audit.stables() },
        });
        case 'universe.import': {
          const backup = p.backup || p;
          if (!backup || !backup.modules || !Array.isArray(backup.modules.modules)) {
            return E.fail('INVALID_PARAMS', '备份缺少 modules 数据');
          }
          const before = kernel.universe._doc();
          return kernel.audit.apply({ actor: 'user', tool: 'universe.import', reason: '导入模块备份' },
            [{ type: 'doc', key: NS.Universe.DOC_KEY, before, after: backup.modules }]);
        }

        default: return E.fail('UNKNOWN_METHOD', `未知接口：${method}`);
      }
    } catch (err) {
      return E.fromError(err);
    }
  }

  NS.RPC = { handle, bumpVersion };
  if (typeof module === 'object' && module.exports) module.exports = NS.RPC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
