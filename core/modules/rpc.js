'use strict';
/* ============================================================
 * 统一 RPC 调用表（Node Workbench / 浏览器 Demo 共用）
 * 所有模块访问、Agent 对话、生命周期管理都收敛为 rpc(method, payload)。
 * 恒返回 { success, data, error }。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;
  const USER_CONTROL_METHODS = new Set([
    'agent.confirm', 'agent.cancel', 'agent.writeMode.set', 'agent.rollbackTo', 'agent.balance',
    'agent.config.set', 'agent.profile.select', 'agent.profile.save', 'agent.profile.remove', 'agent.profile.update', 'agent.context.compact',
    'system.dataDir.set', 'universe.addUser', 'universe.setUser', 'module.permissions',
  ]);

  function bumpVersion(v) {
    const p = (U.str(v) || '1.0.0').split('.').map((x) => Number(x) || 0);
    while (p.length < 3) p.push(0);
    p[2] += 1;
    return p.join('.');
  }

  async function handle(kernel, method, payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (p.actor === 'system') return E.fail('PERMISSION_DENIED', '系统身份仅供宿主内部使用');
    const R = kernel.registry, D = kernel.datalayer, A = kernel.agent, G = kernel.generator;
    const actor = p.actor === 'agent' ? 'agent' : 'user';
    if (actor === 'agent' && (USER_CONTROL_METHODS.has(method) || /^(?:engineering|skills)\./.test(method))) {
      return E.fail('PERMISSION_DENIED', '此接口需要用户操作');
    }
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

        case 'skills.list': return E.ok(kernel.host?.skills?.list(kernel.guard.scope()) || { supported: false });
        case 'skills.install':
        case 'skills.details':
        case 'skills.setEnabled':
        case 'skills.uninstall':
        case 'skills.workspace.set': {
          const skills = kernel.host?.skills;
          if (!skills) return E.fail('METHOD_NOT_ALLOWED', 'Skill 管理需要 Windows 桌面工作台');
          const scope = kernel.guard.scope();
          const operation = {
            'skills.install': () => skills.install(scope, p),
            'skills.details': () => skills.details(scope, p.name),
            'skills.setEnabled': () => skills.setEnabled(scope, p.name, p.enabled),
            'skills.uninstall': () => skills.uninstall(scope, p.name),
            'skills.workspace.set': () => skills.setWorkspace(scope, p.folder),
          };
          return E.ok(await operation[method]());
        }

        case 'engineering.list': return E.ok(kernel.host?.engineering?.list(kernel.guard.scope()) || { supported: false, items: [] });
        case 'engineering.create': return kernel.host?.engineering
          ? E.ok(kernel.host.engineering.create(p, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '工程任务需要本机宿主');
        case 'engineering.cancel': return kernel.host?.engineering
          ? E.ok(kernel.host.engineering.cancel(p.id, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '工程任务需要本机宿主');
        case 'engineering.resume': return kernel.host?.engineering
          ? E.ok(await kernel.host.engineering.reconcile(p.id, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '工程任务需要本机宿主');
        case 'engineering.attach': return kernel.host?.engineering
          ? E.ok(kernel.host.engineering.attach(p.id, p.folder, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '工程任务需要本机宿主');
        case 'engineering.workspace.list':
        case 'engineering.workspace.search':
        case 'engineering.workspace.read':
        case 'engineering.workspace.patch':
        case 'engineering.workspace.diff':
          return kernel.host?.engineering
            ? E.ok(kernel.host.engineering.files(p.id, method.split('.').pop(), p, kernel.guard.scope()))
            : E.fail('METHOD_NOT_ALLOWED', '工程任务需要本机宿主');
        case 'engineering.workspace.assist': {
          if (!kernel.host?.engineering) return E.fail('METHOD_NOT_ALLOWED', '工程任务需要本机宿主');
          const model = new NS.LLM.LLMClient(A.llm.getConfig(false));
          return E.ok(await kernel.host.engineering.assist(p.id, kernel.guard.scope(), model));
        }
        case 'engineering.workspace.check': return kernel.host?.engineering
          ? E.ok(await kernel.host.engineering.check(p.id, p.revision, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '本机检查需要工作台宿主');
        case 'engineering.workspace.accept': return kernel.host?.engineering
          ? E.ok(await kernel.host.engineering.accept(p.id, p.revision, kernel.guard.scope(), p.contract)) : E.fail('METHOD_NOT_ALLOWED', '进程外验收需要工作台宿主');
        case 'engineering.workspace.build': return kernel.host?.engineering
          ? E.ok(await kernel.host.engineering.build(p.id, p.revision, kernel.guard.scope(), { script: p.script, outputDir: p.outputDir, installOnly: p.installOnly === true }))
          : E.fail('METHOD_NOT_ALLOWED', '候选构建需要工作台宿主');
        case 'engineering.workspace.startup': return kernel.host?.engineering
          ? E.ok(await kernel.host.engineering.startup(p.id, p.revision, kernel.guard.scope(), p.contract))
          : E.fail('METHOD_NOT_ALLOWED', '候选启动验收需要工作台宿主');
        case 'engineering.workspace.http':
        case 'engineering.workspace.browser':
          return kernel.host?.engineering
            ? E.ok(await kernel.host.engineering.webCheck(p.id, p.revision, kernel.guard.scope(), method.split('.').pop(), p.contract))
            : E.fail('METHOD_NOT_ALLOWED', 'Web 验收需要工作台宿主');
        case 'engineering.workspace.httpAndRepair': {
          if (!kernel.host?.engineering) return E.fail('METHOD_NOT_ALLOWED', 'HTTP 修复需要工作台宿主');
          const model = new NS.LLM.LLMClient(A.llm.getConfig(false));
          return E.ok(await kernel.host.engineering.webCheck(p.id, p.revision, kernel.guard.scope(), 'http', p.contract, model));
        }
        case 'engineering.workspace.config':
        case 'engineering.workspace.images':
        case 'engineering.workspace.docs':
        case 'engineering.workspace.migration':
          return kernel.host?.engineering
            ? E.ok(await kernel.host.engineering.resourceCheck(p.id, p.revision, kernel.guard.scope(), method.split('.').pop(), p.contract))
            : E.fail('METHOD_NOT_ALLOWED', '资源、文档和迁移验收需要工作台宿主');
        case 'engineering.workspace.test': return kernel.host?.engineering
          ? E.ok(await kernel.host.engineering.test(p.id, p.revision, kernel.guard.scope(), p.files)) : E.fail('METHOD_NOT_ALLOWED', '项目测试需要工作台宿主');
        case 'engineering.workspace.testAndRepair': {
          if (!kernel.host?.engineering) return E.fail('METHOD_NOT_ALLOWED', '测试修复需要工作台宿主');
          const model = new NS.LLM.LLMClient(A.llm.getConfig(false));
          return E.ok(await kernel.host.engineering.testAndRepair(p.id, p.revision, kernel.guard.scope(), model, p.files));
        }
        case 'engineering.workspace.checkResult': return kernel.host?.engineering
          ? E.ok(kernel.host.engineering.checkResult(p.id, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '本机检查需要工作台宿主');
        case 'engineering.workspace.cancelCheck': return kernel.host?.engineering
          ? E.ok(kernel.host.engineering.cancelCheck(p.id, kernel.guard.scope())) : E.fail('METHOD_NOT_ALLOWED', '本机检查需要工作台宿主');
        case 'engineering.workspace.applyPreview':
        case 'engineering.workspace.apply':
        case 'engineering.workspace.recoverApply':
          return kernel.host?.engineering
            ? E.ok(kernel.host.engineering.applyWorkspace(p.id, kernel.guard.scope(), method.split('.').pop(), p))
            : E.fail('METHOD_NOT_ALLOWED', '应用候选变更需要工作台宿主');
        case 'engineering.workspace.releasePreview':
        case 'engineering.workspace.release':
        case 'engineering.workspace.releaseStatus':
          return kernel.host?.engineering
            ? E.ok(await kernel.host.engineering.releaseWorkspace(p.id, kernel.guard.scope(), method.split('.').pop(), p))
            : E.fail('METHOD_NOT_ALLOWED', '候选发布需要工作台宿主');

        // ---------- 统一配置 ----------
        case 'settings.get': return kernel.settings ? kernel.settings.get(p.key) : E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');
        case 'settings.set': return kernel.settings ? kernel.settings.set(p.key, p.value, { actor }) : E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');
        case 'settings.schema': return kernel.settings ? E.ok({ keys: kernel.settings.describeSchema() }) : E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');
        case 'settings.snapshot': return kernel.settings ? E.ok(kernel.settings.snapshot()) : E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');
        case 'settings.snapshot.save': return kernel.settings ? kernel.settings.saveSnapshot(p.label) : E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');
        case 'settings.snapshot.list': return kernel.settings ? kernel.settings.listSnapshots() : E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');

        // ---------- UI 命令通道（渲染层上行） ----------
        case 'ui.ack': return kernel.uibridge
          ? E.ok(kernel.uibridge.ack(p.id, p.ok !== false, p.error, p.state)) : E.fail('UI_UNAVAILABLE');
        case 'ui.report': return kernel.uibridge ? kernel.uibridge.report(p) : E.ok({ received: false, supported: false });
        case 'ui.state': return kernel.uibridge ? E.ok(kernel.uibridge.state()) : E.ok({ available: false });
        // 用户通道下发 UI 命令（设置页/手动外观控制），与 Agent 共用同一白名单
        case 'ui.command': return kernel.uibridge
          ? kernel.uibridge.command(p.action, p.args).then((r) => r) : Promise.resolve(E.fail('UI_UNAVAILABLE'));

        // ---------- 日志与操作流水 ----------
        case 'logs.query': return kernel.logstore ? kernel.logstore.query(p) : E.fail('METHOD_NOT_ALLOWED', '日志服务不可用');
        case 'logs.stats': return kernel.logstore ? E.ok(kernel.logstore.stats()) : E.ok({ supported: false });

        // ---------- 临时缓存 ----------
        case 'cache.inventory': return kernel.cache ? E.ok(kernel.cache.inventory()) : E.fail('METHOD_NOT_ALLOWED', '缓存服务不可用');
        case 'cache.clear': return kernel.cache ? kernel.cache.clear(p.ids) : E.fail('METHOD_NOT_ALLOWED', '缓存服务不可用');

        // ---------- 注册中心 ----------
        case 'registry.list': return E.ok(R.describeAll());
        case 'registry.digest': return E.ok({ modules: D.describe(), schemas: D.schemas(), errors: E.MESSAGES });

        // ---------- 模块统一调用 ----------
        case 'module.invoke': return R.invoke(p.moduleId, p.method, p.params || {}, { actor });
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
          // 用户改过的内置模块（已转 custom）不被代码内置新版本覆盖
          if (builtin && !rec.custom && U.compareVersion(builtin.metadata.version, rec.version) > 0) return R.upgrade(p.moduleId, builtin);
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
          for (const key of ['onDelta', 'onToolCalls', 'onReasoning', 'onMetrics', 'onCompaction']) delete safe[key];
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
            const push = (phase, text, metrics) => {
              try { emitEvent('chat-stream', { turnId, phase, ...(metrics ? { metrics } : { text: U.str(text, 4000) }), at: Date.now() }); }
              catch { /* 事件推送失败不影响回答本身 */ }
            };
            safe.onDelta = (piece) => push('delta', piece);
            safe.onToolCalls = () => push('reset', '');
            safe.onReasoning = () => push('reasoning', '');
            safe.onMetrics = metrics => push('metrics', '', metrics);
            safe.onCompaction = () => push('compaction', '');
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
        case 'agent.balance': return E.ok(await A.providerBalance(p.refresh === true, p.profileId));
        case 'agent.testBrain': return E.ok(await A.testBrain());
        case 'agent.brainStatus': return E.ok(await A.brainStatus());
        case 'agent.testConfig': return E.ok(await A.testConfig(p.config || p));
        case 'agent.history': return E.ok(A.historyPage(p));
        case 'agent.history.clear': return E.ok({ ok: A.clearHistory() });
        case 'agent.context.compact': return E.ok(await A.compactContext());
        case 'agent.checkpoints': return E.ok({ list: A.checkpoint ? A.checkpoint.list() : [] });
        case 'agent.rollbackTo': return A.rollbackTo(p.id);

        // ---------- 到点提醒 ----------
        case 'reminder.upcoming': return E.ok({ items: kernel.reminders ? kernel.reminders.upcoming(p.hours || 24) : [] });
        case 'reminder.scan': return E.ok({ items: kernel.reminders ? kernel.reminders.scan(Date.now()) : [] });

        // ---------- 模块宇宙：统一模块模型 / 全局感知 / 审计与回滚 ----------
        case 'universe.call': {
          return NS.AgentOps.execute(U.str(p.tool), p.args || {}, {
            universe: kernel.universe, audit: kernel.audit, permission: kernel.permission,
            guard: kernel.guard, registry: R, settings: kernel.settings, agent: A, actor,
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

  /** 方法表自描述：直接从 handle 源码提取 case 标签，新增方法零维护、不会漂移 */
  function methodNames() {
    const src = handle.toString();
    const out = [];
    const re = /case\s+'([^']+)'\s*:/g;
    let m;
    while ((m = re.exec(src))) if (!out.includes(m[1])) out.push(m[1]);
    return out;
  }

  NS.RPC = { handle, bumpVersion, methodNames };
  if (typeof module === 'object' && module.exports) module.exports = NS.RPC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
