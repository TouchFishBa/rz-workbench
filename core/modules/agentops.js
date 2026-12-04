'use strict';
/* ============================================================
 * AgentOps · 最强大脑的感知层与工具层
 *
 * 全局感知：工作区作用域、模块目录、依赖图、代码引用关系、配置清单、
 *           审计轨迹与稳定点，全部通过 inspect_workspace / query_graph 一次拿到。
 * 全权限写：模块 CRUD / 组合 / 重命名 + 工作区文件读写，全部走
 *           PermissionGuard 授权 → AuditService 事务 → 快照 → 审计链。
 *
 * 工具定义与 tools.js 完全同构（中立 {name, description, parameters}），
 * 由 llm.js 翻译成各模型协议，换模型不用改这里。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  const WRITE_TOOLS = new Set([
    'module_admin', 'audit', 'write_file', 'edit_file', 'delete_file', 'set_agent_identity',
  ]);
  // 代码文件工具：默认对模型隐藏，agent.devMode 打开才广播（执行层另有硬拦截）
  const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'delete_file']);
  // 旧名 alias：仅服务端 dispatch 兼容；感知旧名由 inspect_self 吸收，写旧名映射到 consolidated action
  const LEGACY_READ = new Set(['inspect_workspace', 'list_universe', 'get_module', 'query_graph']);
  const ALIAS = {
    create_module: ['module_admin', 'create'], update_module: ['module_admin', 'update'],
    rename_module: ['module_admin', 'rename'], delete_module: ['module_admin', 'delete'],
    restore_module: ['module_admin', 'restore'], compose_modules: ['module_admin', 'compose'],
    audit_log: ['audit', 'log'], verify_audit: ['audit', 'verify'],
    undo_change: ['audit', 'undo'], rollback_changes: ['audit', 'rollback'], mark_stable: ['audit', 'stable'],
  };

  function content(v) { return typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v)); }
  const ID_DESC = '模块标识：宇宙 id（um_sys_xxx）、业务模块 id（如 navigation / ledger）或模块显示名称（如 个人网站导航）都可以，系统自动解析';

  function splitsSurrogate(text, offset) {
    const previous = text.charCodeAt(offset - 1), next = text.charCodeAt(offset);
    return previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF;
  }

  function filePage(data, limit) {
    let length = Math.min(data.content.length, limit);
    if (splitsSurrogate(data.content, length)) length -= 1;
    const endOffset = data.offset + length;
    const truncated = endOffset < data.bytes;
    return { ...data, content: data.content.slice(0, length), endOffset, truncated, nextOffset: truncated ? endOffset : null };
  }

  function serializeFileRead(payload, limit) {
    const data = payload.data;
    if (!payload.ok || data.content.length <= limit) {
      const full = JSON.stringify(payload);
      if (full.length <= limit) return full;
    }
    // 按序列化后的长度缩页，保留 JSON 结构和与实际内容一致的续读位置。
    if (payload.ok) {
      let start = 1, end = Math.min(limit, data.content.length), best;
      while (start <= end) {
        const size = Math.floor((start + end) / 2);
        const page = filePage(data, size);
        const encoded = JSON.stringify({ ...payload, data: page });
        if (encoded.length <= limit) {
          if (page.content) best = encoded;
          start = size + 1;
        } else end = size - 1;
      }
      if (best) return best;
    }
    return JSON.stringify({ ok: false, tool: 'read_file', error: { code: 'VALIDATION_ERROR', message: '文件读取结果无法放入单页响应' } });
  }

  function definitions() {
    const kinds = (NS.Universe && NS.Universe.KINDS) || [];
    return [
      {
        name: 'module_admin',
        description: '管理模块宇宙里的任意模块（页面/数据/配置/能力/代码/组合）：action=create 创建（kind+name 必填，可配 description/deps/files/config/schema/layout/capability/tags）；update 修改可变字段（id+patch）；rename 重命名（id+name）；delete 软删除（id，可 restore；有依赖方时默认拒绝，force=true 反应式停用）；restore 恢复已删除（id）；compose 组合多个模块为 composite（ids+name，自动循环依赖检测）。写操作自动进入事务与审计，返回 changeId 可撤销。感知目录/依赖图请用 inspect_self。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'update', 'rename', 'delete', 'restore', 'compose'], description: '管理动作' },
            id: { type: 'string', description: ID_DESC },
            kind: { type: 'string', enum: kinds, description: 'create 必填：模块类型' },
            name: { type: 'string', description: 'create/rename 必填：模块名称' },
            description: { type: 'string' }, patch: { type: 'object', description: 'update 必填：要修改的字段对象' },
            deps: { type: 'array', items: { type: 'string' } }, files: { type: 'array', items: { type: 'string' } },
            config: { type: 'object' }, schema: { type: 'object' }, layout: { type: 'object' }, capability: { type: 'object' },
            tags: { type: 'array', items: { type: 'string' } },
            ids: { type: 'array', items: { type: 'string' }, description: 'compose 必填：模块标识数组' },
            force: { type: 'boolean', description: 'delete 时：有依赖方也强制删除' },
            reason: { type: 'string', description: '这次变更的理由，会写进审计' },
          },
          required: ['action'], additionalProperties: false,
        },
      },
      {
        name: 'audit',
        description: '审计链操作：action=log 查询变更审计（谁/何时/改了什么，可按 actor/kind/changeId/limit 过滤）；verify 校验哈希链完整性；undo 撤销单条变更（changeId）；rollback 批量回滚（steps=N / toSeq=N / toStable=true 回稳定点）；stable 把当前状态标记为稳定点（label）。撤销与回滚本身也记入审计。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['log', 'verify', 'undo', 'rollback', 'stable'], description: '审计动作' },
            actor: { type: 'string' }, kind: { type: 'string', enum: ['change', 'undo', 'stable'] },
            changeId: { type: 'string', description: 'undo 必填' }, limit: { type: 'number' },
            steps: { type: 'number' }, toSeq: { type: 'number' }, toStable: { type: 'boolean' },
            label: { type: 'string', description: 'stable 的备注名' },
            reason: { type: 'string' },
          },
          required: ['action'], additionalProperties: false,
        },
      },
      {
        name: 'read_file',
        description: '分页读取当前工作区的 UTF-8 文本。truncated 为真时，用同一路径和返回的 nextOffset 续读。局部改动可直接用 edit_file 替换已读到的唯一原文片段。仅在开发者模式开启时可用。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '工作区相对路径' },
            offset: { type: 'integer', minimum: 0, description: '首次读取默认 0；续读时原样传入上次的 nextOffset' },
            limit: { type: 'number', description: '本页希望读取的字符数，实际返回以 nextOffset 为准' },
          },
          required: ['path'], additionalProperties: false,
        },
      },
      {
        name: 'write_file',
        description: '新建文件或按明确需求覆盖整个文件，content 必须是完整内容。修改已有文件的局部内容请用 edit_file。写前自动留快照并记录审计，可用 audit(action=undo) 恢复。仅在开发者模式开启时可用。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' }, reason: { type: 'string' } },
          required: ['path', 'content'], additionalProperties: false,
        },
      },
      {
        name: 'edit_file',
        description: '在当前工作区已有文件中，将一段唯一且逐字匹配的原文替换成新文本，保留其余内容。无匹配或有多个匹配时拒绝写入。写入会记录审计并返回可撤销的 changeId。仅在开发者模式开启时可用。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '工作区相对路径' },
            oldText: { type: 'string', description: '要替换的非空原文，保留原始空白和换行。若不唯一，选取更多相邻上下文。' },
            newText: { type: 'string', description: '替换后的文本。传空字符串可删除这一段。' },
            reason: { type: 'string' },
          },
          required: ['path', 'oldText', 'newText'], additionalProperties: false,
        },
      },
      {
        name: 'delete_file',
        description: '删除当前工作区内的相对路径文件（可撤销）。仅在开发者模式开启时可用。',
        parameters: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path'], additionalProperties: false },
      },
      {
        name: 'set_agent_identity',
        description: '修改「助理自己的名字」，写入工作台配置并同步设置页与侧边栏。仅当用户这条消息明确在给助理本人起名/改名时调用：「你名字改成 X」「以后叫你 X」「把助理改名叫 X」「名字设为 X」，调用后再回答，绝不能只口头答应。用户消息里没有改名意图时绝不调用——记账/收录里出现的店名、人名、商品名（如「巴适快餐」）都是业务数据，不是助理名字。改的是助理本人，不是模块；给模块改名请用 module_admin(action=rename)。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '新的助理名字，1~24 字' },
            reason: { type: 'string', description: '一句话说明来源' },
          },
          required: ['name'], additionalProperties: false,
        },
      },
    ];
  }

  function handles(name) {
    return definitions().some((d) => d.name === name) || Object.hasOwn(ALIAS, name) || LEGACY_READ.has(name);
  }

  function execute(name, args, ctx) {
    let a = args && typeof args === 'object' ? args : {};
    // 旧名 alias：映射到 consolidated 工具 + action，仅服务端 dispatch
    if (Object.hasOwn(ALIAS, name)) {
      const [tool, action] = ALIAS[name];
      a = Object.assign({}, a, { action });
      name = tool;
    }
    const c = ctx || {};
    const universe = c.universe, audit = c.audit, permission = c.permission, guard = c.guard;
    if (!universe || !audit || !guard) return E.fail('INTERNAL_ERROR', '模块化内核未装配完成');
    const actor = U.str(c.actor) || 'agent';
    // 代码文件工具：定义层已默认隐藏，执行层再硬拦截——模型猜中名字也拒（用户通道不受限）
    if (FILE_TOOLS.has(name) && actor === 'agent') {
      const svc = c.settings || (c.agent && c.agent.settings);
      let devMode = false;
      if (svc) { const r = svc.get('agent.devMode'); devMode = E.isOk(r) && r.data.value === true; }
      if (!devMode) return E.fail('DEV_MODE_DISABLED');
    }
    const meta = (tool, reason) => ({ actor, tool, reason: U.str(reason || a.reason, 500) });
    const authorize = (action, targets, reason) => permission
      ? permission.authorize({ actor, action, targets, reason, workspaceId: guard.scope().workspaceId })
      : E.ok({ allowed: true });
    const propose = (args = a) => NS.Tools.proposeMutation('ops', name, args, c);

    return E.attempt(() => {
      switch (name) {
        case 'inspect_workspace': {
          const g = universe.graph();
          return E.ok({
            scope: guard.scope(),
            permission: permission ? permission.describe() : '未装配权限守卫',
            stats: universe.stats(),
            graph: { nodes: g.nodes.length, edges: g.edges.length, byType: g.edges.reduce((m, e) => { m[e.type] = (m[e.type] || 0) + 1; return m; }, {}) },
            codeRelations: g.edges.filter((e) => e.type === 'import' || e.type === 'external').slice(0, 20),
            configs: universe.list({ kind: 'config' }).map((m) => ({ id: m.id, name: m.name, files: m.files })),
            pages: universe.list({ kind: 'page' }).map((m) => ({ id: m.id, name: m.name, deps: m.deps })),
            moduleAliases: universe.list().filter((m) => m.refId)
              .map((m) => ({ refId: m.refId, id: m.id, name: m.name })),
            recentChanges: audit.log({ limit: 8, scopeOnly: true }),
            stables: audit.stables().slice(-3),
            integrity: audit.verifyChain().data || audit.verifyChain().error,
            writeTools: [...WRITE_TOOLS],
          });
        }
        case 'list_universe': {
          return E.ok({ items: universe.list({ kind: a.kind, status: a.status, query: a.query, includeDeleted: !!a.includeDeleted })
            .map((m) => ({ id: m.id, refId: m.refId || null, kind: m.kind, name: m.name, description: m.description, status: m.status, owner: m.owner, deps: m.deps, files: m.files, tags: m.tags })),
          total: universe.list({}).length });
        }
        case 'get_module': {
          const r = universe.get(a.id);
          if (!E.isOk(r)) return r;
          return E.ok(Object.assign({}, r.data, { dependents: universe.dependents(a.id), depsResolved: universe.deps(a.id) }));
        }
        case 'read_file': {
          const r = guard.read(a.path);
          if (!E.isOk(r)) return r;
          if (r.data === null) return E.fail('NOT_FOUND', `文件不存在：${a.path}`);
          const text = String(r.data);
          const offset = a.offset ?? 0;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || splitsSurrogate(text, offset)) {
            return E.fail('INVALID_PARAMS', '读取位置无效，请使用上次返回的 nextOffset');
          }
          const limit = Math.max(100, Math.floor(U.num(a.limit, 20000)));
          return E.ok(filePage({ path: a.path, content: text.slice(offset), bytes: text.length, offset }, limit));
        }
        case 'query_graph': {
          const g = universe.graph();
          if (!a.id) return E.ok({ nodes: g.nodes, edges: g.edges, scope: g.scope });
          const resolved = universe.resolveId(a.id);
          if (!E.isOk(resolved)) return resolved;
          const rid = resolved.data.id;
          const ids = new Set([rid, ...universe.deps(rid), ...universe.dependents(rid)]);
          return E.ok({
            focus: rid, requested: a.id,
            nodes: g.nodes.filter((n) => ids.has(n.id)),
            edges: g.edges.filter((e) => ids.has(e.from) || ids.has(e.to)),
          });
        }
        case 'audit': {
          const action = U.str(a.action);
          if (action === 'log') return E.ok({ items: audit.log({ actor: a.actor, kind: a.kind, changeId: a.changeId, limit: a.limit === undefined ? 50 : a.limit, scopeOnly: true }) });
          if (action === 'verify') return audit.verifyChain();
          if (['undo', 'rollback', 'stable'].includes(action)) {
            const proposal = propose();
            if (proposal) return proposal;
          }
          if (action === 'undo') {
            const ok = authorize('undo', [], a.reason);
            if (!E.isOk(ok)) return ok;
            return audit.undo(a.changeId, meta('undo_change', a.reason));
          }
          if (action === 'rollback') {
            const ok = authorize('rollback', [], a.reason);
            if (!E.isOk(ok)) return ok;
            return audit.rollback({ steps: a.steps, toSeq: a.toSeq, toStable: a.toStable }, meta('rollback_changes', a.reason));
          }
          if (action === 'stable') {
            const ok = authorize('stable', [], a.reason);
            if (!E.isOk(ok)) return ok;
            return audit.markStable(a.label, meta('mark_stable', a.reason));
          }
          return E.fail('UNKNOWN_ACTION', `audit 不支持操作：${action}`);
        }

        case 'module_admin': {
          const action = U.str(a.action);
          if (['create', 'update', 'rename', 'delete', 'restore', 'compose'].includes(action)) {
            const proposal = propose();
            if (proposal) return proposal;
          }
          if (action === 'create') return universe.create(Object.assign({}, a, { reason: a.reason }), meta('create_module'));
          if (action === 'update') return universe.update(a.id, Object.assign({}, a.patch || {}, { reason: a.reason }), meta('update_module'));
          if (action === 'rename') return universe.rename(a.id, a.name, meta('rename_module'));
          if (action === 'delete') {
            // 已删除的模块再删：给出可恢复的明确提示，而不是笼统「未找到」
            const pre = universe.get(a.id);
            if (E.isOk(pre) && pre.data.deletedAt) {
              return E.fail('MODULE_NOT_FOUND', `模块「${pre.data.name}」已经删除了，无需再删；想找回可以说「恢复 ${pre.data.name} 模块」。`);
            }
            return universe.remove(a.id, { force: !!a.force, reason: a.reason }, meta('delete_module'));
          }
          if (action === 'restore') return universe.restore(a.id, meta('restore_module'));
          if (action === 'compose') return universe.compose(a.ids, a.name, meta('compose_modules'));
          return E.fail('UNKNOWN_ACTION', `module_admin 不支持操作：${action}`);
        }

        case 'write_file':
        case 'edit_file':
        case 'delete_file': {
          const path = guard.assertWritable(a.path);
          if (!E.isOk(path)) return path;
          const rel = path.data.rel;
          const { workspaceId, userId } = guard.scope();
          const replaying = actor === 'agent' && c.confirmed === true;
          const state = replaying ? c.fileState : null;
          if (replaying) {
            if (!state || state.path !== rel) return E.fail('CONFIRM_REQUIRED');
            if (state.workspaceId !== workspaceId) return E.fail('CROSS_WORKSPACE_DENIED');
            if (state.userId !== userId) return E.fail('CROSS_USER_DENIED');
          }
          const ok = authorize('write', [{ type: 'file', target: rel }], a.reason);
          if (!E.isOk(ok)) return ok;
          const before = guard.read(rel);
          if (!E.isOk(before)) return before;
          if (state && state.before !== before.data) return E.fail('CONFIRM_EXPIRED', `文件在预览后发生变化：${rel}。请重新生成预览。`);
          const deleting = name === 'delete_file';
          const editing = name === 'edit_file';
          if ((deleting || editing) && before.data === null) return E.fail('NOT_FOUND', `文件不存在：${rel}`);
          let after = null;
          const args = { path: rel, reason: a.reason };
          if (editing) {
            const { oldText, newText } = a;
            if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string' || oldText === newText) {
              return E.fail('INVALID_PARAMS', '请提供非空原文和与原文不同的替换文本');
            }
            const index = before.data.indexOf(oldText);
            if (index < 0 || splitsSurrogate(before.data, index) || splitsSurrogate(before.data, index + oldText.length)) {
              return E.fail('CONFLICT', `找不到待替换的完整原文：${rel}。请重新读取目标片段。`);
            }
            if (before.data.indexOf(oldText, index + 1) !== -1) {
              return E.fail('CONFLICT', `待替换原文出现多次：${rel}。请包含更多相邻上下文。`);
            }
            after = before.data.slice(0, index) + newText + before.data.slice(index + oldText.length);
            Object.assign(args, { oldText, newText });
          } else if (!deleting) {
            after = content(a.content);
            args.content = after;
          }
          const proposal = propose(args);
          if (proposal) {
            proposal.data.fileState = { path: rel, before: before.data, workspaceId, userId };
            return proposal;
          }
          const change = { type: 'file', rel, before: before.data, after };
          if (editing) change.matchBefore = true;
          const r = audit.apply(meta(name, a.reason), [change]);
          if (!E.isOk(r)) return r;
          const result = { path: rel, changeId: r.data.changeId, seq: r.data.seq };
          if (!deleting) result.bytes = after.length;
          return E.ok(result);
        }
        case 'set_agent_identity': {
          const name = U.str(a.name, 24);
          if (!name) return E.fail('INVALID_PARAMS', '助理名字不能为空');
          // 弱模型会把记录里的店名/人名幻觉成改名指令：用户原话没有改名意图就硬性拒绝
          const um = U.str(c.userMessage);
          if (um && !/(改名|名字|叫你|你叫|以后叫|称呼|起名|取名)/.test(um)) {
            return E.fail('INVALID_PARAMS', '用户这条消息没有要求改助理名字；记录内容里的名称是业务数据，不是助理名字');
          }
          const svc = c.agent;
          if (!svc || typeof svc.setIdentity !== 'function') {
            return E.fail('INTERNAL_ERROR', '当前内核未装配助理身份服务');
          }
          const ok = authorize('update', [], a.reason);
          if (!E.isOk(ok)) return ok;
          const proposal = propose({ name, reason: a.reason });
          if (proposal) return proposal;
          const next = svc.setIdentity({ name });
          return E.ok({ identity: next, message: `助理名字已改为「${next.name}」，设置页与侧边栏同步更新` });
        }
        default: return E.fail('UNKNOWN_ACTION', `未知工具：${name}`);
      }
    });
  }

  /** 注入 systemPrompt 的模块宇宙说明：让模型知道边界与能力，不必猜 */
  function promptAddendum(ctx) {
    const c = ctx || {};
    const universe = c.universe, permission = c.permission;
    if (!universe || !permission) return '';
    return [
      '',
      '【模块宇宙 · 一切皆可模块】',
      '页面、数据、配置、能力、代码、组合、工作区都是同一种模块，均有 create / read / update / rename / delete / query / compose 能力。',
      permission.describe(),
      '用户说「加个 xxx 模块 / 需要 xxx 说明 / 把这几个模块组合起来」时，直接用 module_admin（action=create/update/compose）完成，不要回答「做不到」或「状态写死了」。',
      '模块标识不用猜：业务模块 id（navigation / ledger / life）、侧边栏显示的模块名称、宇宙 id（um_sys_xxx）都能直接用，系统自动解析；inspect_self(focus=workspace) 的 moduleAliases 列出全部映射。若工具返回「找不到模块」，先调 inspect_self(focus=universe) 查真实标识，不要臆测成「记录 ID」。',
      '用户说「把模块 X 改名成 Y」「给模块写一段说明」时，用 module_admin（action=rename/update），传业务模块 id 即可；改名与说明会同步到注册表、侧边栏和模块管理页，并返回 changeId 供撤销。不要建议「新建一个模块来替代」。',
      '注意区分两种改名：给「模块」改名用 module_admin(action=rename)；给「助理本人」改名（你名字改成 X / 以后叫你 X / 名字设为 X）必须用 set_agent_identity，它会写入设置页并同步侧边栏。禁止只在回复里说「改好了」而不调用工具。',
      '复杂任务先 inspect_self(focus=workspace) 感知全局，再 inspect_self(focus=module/graph) 定位；写操作后把 changeId 告诉用户，方便撤销。',
      '代码文件工具在开发者模式下可用。read_file 返回 truncated 时可用 nextOffset 续读。局部修改已有文件时，用 edit_file 替换已读到的唯一原文片段，不需要读取或重写整个文件。完成后可重新读取变化片段并报告 changeId。',
      '写错或异常时可用 audit（action=undo/rollback/stable）；不要试图改写审计与快照目录。',
    ].join('\n');
  }

  NS.AgentOps = { definitions, handles, execute, promptAddendum, serializeFileRead, WRITE_TOOLS, FILE_TOOLS, ALIAS };
  if (typeof module === 'object' && module.exports) module.exports = NS.AgentOps;
})(typeof globalThis !== 'undefined' ? globalThis : this);
