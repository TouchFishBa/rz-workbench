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
    'create_module', 'update_module', 'rename_module', 'delete_module', 'restore_module',
    'compose_modules', 'write_file', 'delete_file', 'undo_change', 'rollback_changes', 'mark_stable',
    'set_agent_identity',
  ]);

  function content(v) { return typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v)); }
  const ID_DESC = '模块标识：宇宙 id（um_sys_xxx）、业务模块 id（如 navigation / ledger）或模块显示名称（如 个人网站导航）都可以，系统自动解析';

  function definitions() {
    const kinds = (NS.Universe && NS.Universe.KINDS) || [];
    return [
      {
        name: 'inspect_workspace',
        description: '全局感知入口：一次拿到当前用户与工作区、Agent 权限等级、模块统计、依赖图规模、代码引用关系、配置清单、最近变更与稳定点。开始任何复杂任务前先调用它。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'list_universe',
        description: '查询模块目录。可按 kind（page/data/config/capability/code/composite/workspace）、status、query 关键词过滤；默认只返回当前用户与公共模块。',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: kinds, description: '模块类型' },
            status: { type: 'string', enum: ['enabled', 'disabled', 'deleted'] },
            query: { type: 'string', description: '名称/描述/标签关键词' },
            includeDeleted: { type: 'boolean', description: '是否包含已删除模块' },
          }, additionalProperties: false,
        },
      },
      {
        name: 'get_module',
        description: '读取单个模块完整定义（含 deps、dependents、files、config、schema、layout、capability、变更历史）。',
        parameters: { type: 'object', properties: { id: { type: 'string', description: ID_DESC } }, required: ['id'], additionalProperties: false },
      },
      {
        name: 'read_file',
        description: '读取当前工作区内某个相对路径文件的内容（只读，不越界）。用于理解现有代码与配置。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '相对路径，如 core/modules/rpc.js' }, limit: { type: 'number', description: '最多返回字符数，默认 20000' } },
          required: ['path'], additionalProperties: false,
        },
      },
      {
        name: 'query_graph',
        description: '查询模块依赖图与代码引用关系。传 id 可聚焦某个模块的上下游；不传则返回全图摘要。',
        parameters: { type: 'object', properties: { id: { type: 'string', description: '可选：聚焦的' + ID_DESC } }, additionalProperties: false },
      },
      {
        name: 'audit_log',
        description: '查询 append-only 变更审计链（谁、何时、改了什么、是否已撤销）。',
        parameters: {
          type: 'object',
          properties: { actor: { type: 'string' }, kind: { type: 'string', enum: ['change', 'undo', 'stable'] }, changeId: { type: 'string' }, limit: { type: 'number' } },
          additionalProperties: false,
        },
      },
      {
        name: 'verify_audit',
        description: '校验审计哈希链完整性，确认历史没有被篡改。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'create_module',
        description: '创建任意类型模块（页面/数据/配置/能力/代码/组合）。可指定 name、description、deps、files、config、schema、layout、capability、tags。写自动进入事务与审计，可撤销。',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: kinds }, name: { type: 'string', description: '模块名称' },
            description: { type: 'string' }, deps: { type: 'array', items: { type: 'string' }, description: '依赖的模块 id' },
            files: { type: 'array', items: { type: 'string' }, description: '关联的工作区相对路径' },
            config: { type: 'object' }, schema: { type: 'object' }, layout: { type: 'object' },
            capability: { type: 'object' }, tags: { type: 'array', items: { type: 'string' } },
            reason: { type: 'string', description: '这次变更的理由，会写进审计' },
          }, required: ['kind', 'name'], additionalProperties: false,
        },
      },
      {
        name: 'update_module',
        description: '修改模块任意可变字段（name/description/deps/files/config/schema/layout/capability/tags/status）。不可改 id/owner/workspaceId。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: ID_DESC },
            patch: { type: 'object', description: '要修改的字段对象' },
            reason: { type: 'string' },
          }, required: ['id', 'patch'], additionalProperties: false,
        },
      },
      {
        name: 'rename_module',
        description: '重命名模块（等价于一次带审计的 update）。',
        parameters: { type: 'object', properties: { id: { type: 'string', description: ID_DESC }, name: { type: 'string' } }, required: ['id', 'name'], additionalProperties: false },
      },
      {
        name: 'delete_module',
        description: '软删除模块（可 restore）。若仍有模块依赖它，默认拒绝；force=true 会反应式停用依赖方。',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string', description: ID_DESC }, force: { type: 'boolean' }, reason: { type: 'string' } },
          required: ['id'], additionalProperties: false,
        },
      },
      {
        name: 'restore_module',
        description: '恢复已软删除的模块。',
        parameters: { type: 'object', properties: { id: { type: 'string', description: ID_DESC } }, required: ['id'], additionalProperties: false },
      },
      {
        name: 'compose_modules',
        description: '把多个模块组合成一个 composite 模块（声明 deps，自动做循环依赖检测）。',
        parameters: {
          type: 'object',
          properties: { ids: { type: 'array', items: { type: 'string' }, description: '模块标识数组，' + ID_DESC }, name: { type: 'string' } },
          required: ['ids'], additionalProperties: false,
        },
      },
      {
        name: 'write_file',
        description: '写当前工作区内的相对路径文件（新建或覆盖）。写前自动留快照，进入事务与审计链，可用 undo_change 恢复。禁止绝对路径/跨盘/.. 逃逸/改写审计目录。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' }, reason: { type: 'string' } },
          required: ['path', 'content'], additionalProperties: false,
        },
      },
      {
        name: 'delete_file',
        description: '删除当前工作区内的相对路径文件（可撤销）。',
        parameters: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path'], additionalProperties: false },
      },
      {
        name: 'undo_change',
        description: '撤销单条变更，把涉及的文件/模块恢复到写之前的状态；撤销本身也会记入审计。',
        parameters: { type: 'object', properties: { changeId: { type: 'string' }, reason: { type: 'string' } }, required: ['changeId'], additionalProperties: false },
      },
      {
        name: 'rollback_changes',
        description: '批量回滚：steps=N 撤销最近 N 步；toSeq=N 回滚到某步之后；toStable=true 回到上一个稳定点。',
        parameters: {
          type: 'object',
          properties: { steps: { type: 'number' }, toSeq: { type: 'number' }, toStable: { type: 'boolean' }, reason: { type: 'string' } },
          additionalProperties: false,
        },
      },
      {
        name: 'mark_stable',
        description: '把当前状态标记为稳定点，之后可用 rollback_changes(toStable=true) 一键回到这里。',
        parameters: { type: 'object', properties: { label: { type: 'string' } }, additionalProperties: false },
      },
      {
        name: 'set_agent_identity',
        description: '修改「助理自己的名字」，写入工作台配置并同步设置页与侧边栏。用户说「你名字改成 X」「以后叫你 X」「把助理改名叫 X」「名字设为 X」时必须调用本工具再回答，绝不能只在回复里口头答应。改的是助理本人，不是模块；给模块改名请用 rename_module。',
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

  function handles(name) { return definitions().some((d) => d.name === name); }

  function execute(name, args, ctx) {
    const a = args && typeof args === 'object' ? args : {};
    const c = ctx || {};
    const universe = c.universe, audit = c.audit, permission = c.permission, guard = c.guard;
    if (!universe || !audit || !guard) return E.fail('INTERNAL_ERROR', '模块化内核未装配完成');
    const actor = U.str(c.actor) || 'agent';
    const meta = (tool, reason) => ({ actor, tool, reason: U.str(reason || a.reason, 500) });
    const authorize = (action, targets, reason) => permission
      ? permission.authorize({ actor, action, targets, reason, workspaceId: guard.scope().workspaceId })
      : E.ok({ allowed: true });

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
          const limit = Math.max(100, U.num(a.limit, 20000));
          const text = String(r.data);
          return E.ok({ path: a.path, content: text.slice(0, limit), bytes: text.length, truncated: text.length > limit });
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
        case 'audit_log': return E.ok({ items: audit.log({ actor: a.actor, kind: a.kind, changeId: a.changeId, limit: a.limit === undefined ? 50 : a.limit, scopeOnly: true }) });
        case 'verify_audit': return audit.verifyChain();

        case 'create_module': return universe.create(Object.assign({}, a, { reason: a.reason }), meta('create_module'));
        case 'update_module': return universe.update(a.id, Object.assign({}, a.patch || {}, { reason: a.reason }), meta('update_module'));
        case 'rename_module': return universe.rename(a.id, a.name, meta('rename_module'));
        case 'delete_module': return universe.remove(a.id, { force: !!a.force, reason: a.reason }, meta('delete_module'));
        case 'restore_module': return universe.restore(a.id, meta('restore_module'));
        case 'compose_modules': return universe.compose(a.ids, a.name, meta('compose_modules'));

        case 'write_file': {
          const rel = U.str(a.path);
          const ok = authorize('write', [{ type: 'file', target: rel }], a.reason);
          if (!E.isOk(ok)) return ok;
          const before = guard.read(rel);
          const r = audit.apply(meta('write_file', a.reason), [{
            type: 'file', rel, before: E.isOk(before) ? before.data : null, after: content(a.content),
          }]);
          return E.isOk(r) ? E.ok({ path: rel, changeId: r.data.changeId, seq: r.data.seq, bytes: content(a.content).length }) : r;
        }
        case 'delete_file': {
          const rel = U.str(a.path);
          const ok = authorize('write', [{ type: 'file', target: rel }], a.reason);
          if (!E.isOk(ok)) return ok;
          const before = guard.read(rel);
          if (!E.isOk(before) || before.data === null) return E.fail('NOT_FOUND', `文件不存在：${rel}`);
          const r = audit.apply(meta('delete_file', a.reason), [{ type: 'file', rel, before: before.data, after: null }]);
          return E.isOk(r) ? E.ok({ path: rel, changeId: r.data.changeId, seq: r.data.seq }) : r;
        }
        case 'undo_change': {
          const ok = authorize('undo', [], a.reason);
          if (!E.isOk(ok)) return ok;
          return audit.undo(a.changeId, meta('undo_change', a.reason));
        }
        case 'rollback_changes': {
          const ok = authorize('rollback', [], a.reason);
          if (!E.isOk(ok)) return ok;
          return audit.rollback({ steps: a.steps, toSeq: a.toSeq, toStable: a.toStable }, meta('rollback_changes', a.reason));
        }
        case 'mark_stable': {
          const ok = authorize('stable', [], a.reason);
          if (!E.isOk(ok)) return ok;
          return audit.markStable(a.label, meta('mark_stable', a.reason));
        }
        case 'set_agent_identity': {
          const name = U.str(a.name, 24);
          if (!name) return E.fail('INVALID_PARAMS', '助理名字不能为空');
          const svc = c.agent;
          if (!svc || typeof svc.setIdentity !== 'function') {
            return E.fail('INTERNAL_ERROR', '当前内核未装配助理身份服务');
          }
          const ok = authorize('update', [], a.reason);
          if (!E.isOk(ok)) return ok;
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
    const universe = c.universe, permission = c.permission, audit = c.audit;
    if (!universe || !permission) return '';
    const stats = universe.stats();
    const stables = audit ? audit.stables() : [];
    return [
      '',
      '【模块宇宙 · 一切皆可模块】',
      '页面、数据、配置、能力、代码、组合、工作区都是同一种模块，均有 create / read / update / rename / delete / query / compose 能力。',
      `当前共 ${stats.total} 个模块（${Object.entries(stats.byKind).map(([k, v]) => k + ':' + v).join('、')}），稳定点 ${stables.length} 个。`,
      permission.describe(),
      '用户说「加个 xxx 模块 / 需要 xxx 说明 / 改某段代码 / 把这几个模块组合起来」时，直接用 create_module / update_module / write_file / compose_modules 完成，不要回答「做不到」或「状态写死了」。',
      '模块标识不用猜：业务模块 id（navigation / ledger / life）、侧边栏显示的模块名称、宇宙 id（um_sys_xxx）都能直接用，系统自动解析；inspect_workspace 的 moduleAliases 列出全部映射。若工具返回「找不到模块」，先调 list_universe 查真实标识，不要臆测成「记录 ID」。',
      '用户说「把模块 X 改名成 Y」「给模块写一段说明」时，用 rename_module 或 update_module，传业务模块 id 即可；改名与说明会同步到注册表、侧边栏和模块管理页，并返回 changeId 供撤销。不要建议「新建一个模块来替代」。',
      '注意区分两种改名：给「模块」改名用 rename_module；给「助理本人」改名（你名字改成 X / 以后叫你 X / 名字设为 X）必须用 set_agent_identity，它会写入设置页并同步侧边栏。禁止只在回复里说「改好了」而不调用工具。',
      '复杂任务先 inspect_workspace 感知全局，再 get_module / read_file / query_graph 定位；写操作后把 changeId 告诉用户，方便撤销。',
      '写错或异常时可用 undo_change / rollback_changes / mark_stable；不要试图改写审计与快照目录。',
    ].join('\n');
  }

  NS.AgentOps = { definitions, handles, execute, promptAddendum, WRITE_TOOLS };
  if (typeof module === 'object' && module.exports) module.exports = NS.AgentOps;
})(typeof globalThis !== 'undefined' ? globalThis : this);
