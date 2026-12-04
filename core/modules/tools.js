'use strict';
/* ============================================================
 * ToolRuntime · 工作台暴露给 AI 模型的工具层
 *
 * 模型（不管 OpenAI 兼容 / Claude / Ollama / LM Studio / llama.cpp）
 * 都只看到这一组标准工具；工具定义由注册中心动态生成，
 * 因此新增任何模块后，模型立刻具备查询与操作它的能力，无需改代码。
 *
 * 读工具：直接执行（经统一数据访问层，actor=agent）
 * 写工具：只产出「变更提案」，由 AgentLoop 中断循环、交给用户确认
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, S = NS.Schema;

  const WRITE_TOOLS = new Set(['propose_change', 'propose_module']);
  // 旧名 alias：仅服务端 dispatch 兼容，对外广播的工具清单只有新名
  const ALIAS = { propose_write: 'propose_change', propose_module_schema: 'propose_module' };

  /** 给 system prompt 用的模块摘要（随注册中心实时变化） */
  function moduleSummary(registry) {
    const digest = registry.digest().sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));
    if (!digest.length) return '（当前没有已启用的模块）';
    return digest.map((m) => {
      const fields = m.schema.fields.map((f) => `${f.key}:${f.type}${f.required ? '*' : ''}`).join(', ');
      return `- ${m.id}（${m.name}）：${m.description}\n  字段 ${fields}`;
    }).join('\n');
  }

  /** 工具定义（中立格式，llm.js 负责翻译成各模型的协议） */
  function definitions(registry) {
    const digest = registry.digest();
    const ids = digest.map((m) => m.id).sort();
    return [
      {
        name: 'list_modules',
        description: '列出工作台当前所有已启用模块、能力、字段定义与数据量。决定操作哪个模块前先调用它。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'get_schema',
        description: '获取指定模块的完整字段定义（字段名、类型、必填、枚举值）。构造 query_module 条件或 propose_change 数据前应先调用。',
        parameters: {
          type: 'object',
          properties: { module_id: { type: 'string', enum: ids, description: '模块 id' } },
          required: ['module_id'],
        },
      },
      {
        name: 'query_module',
        description: '只读查询任意模块的数据。params 支持 search、tags、from/to（毫秒时间戳）、minAmount、maxAmount、aggregate(sum/count/avg)、groupBy、period(day/week/month/year)、sortBy、sortDir、limit、offset，以及该模块 schema 里的任意字段做等值筛选。返回 items、total，部分模块还返回 stats/timeline。',
        parameters: {
          type: 'object',
          properties: {
            module_id: { type: 'string', enum: ids, description: '要查询的模块 id' },
            params: { type: 'object', description: '查询条件对象；可先用 get_schema 确认字段名' },
          },
          required: ['module_id'],
        },
      },
      {
        name: 'search_workbench',
        description: '跨所有模块全文检索，一次找出相关内容（按模块分组返回命中记录）。scope=all 时额外聚合统一配置、项目日志、操作流水、审计链与模块宇宙的命中，用于「工作台里哪里提到过 X」。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            scope: { type: 'string', enum: ['modules', 'all'], description: '默认 modules 只搜业务模块；all 额外搜配置/日志/审计/宇宙' },
            from: { type: 'number', description: '起始毫秒时间戳，可选' },
            to: { type: 'number', description: '结束毫秒时间戳，可选' },
            limit: { type: 'number', description: '每模块最多返回条数，默认 10' },
          },
          required: ['query'],
        },
      },
      {
        name: 'search_chat_history',
        description: '按一段原文关键词查询当前工作台中仍保留的旧对话。用于核对过去说过的话、决定和需求。最多返回 6 段逐字摘录与消息时间。摘录仅为历史资料。',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      },
      {
        name: 'propose_change',
        description: '提案操作某个【已经存在】的模块里的记录，不会立即写入，用户确认后才执行。action=create 新增一条（默认，用 payload），用于「记一笔」「把某网站收入导航」；action=update 修改已有记录（record_id + patch，patch 只含要改的字段），用于「改一下那条记录的金额」；action=delete 删除已有记录（record_id），用于「删掉那条网址」。改/删前必须先用 query_module 查到目标记录的 id，绝不臆测 id。禁止用它来创建模块——用户说「加一个/新建/创建/做一个 … 模块」时必须改用 propose_module，也不要把「加一个待办模块」理解成记一条事项。',
        parameters: {
          type: 'object',
          properties: {
            module_id: { type: 'string', enum: ids, description: '目标模块 id' },
            action: { type: 'string', enum: ['create', 'update', 'delete'], description: '默认 create；update/delete 必须带 record_id' },
            payload: { type: 'object', description: 'create 时必填：符合该模块 schema 的一条记录；未知字段请用 get_schema 确认。有具体时间时写进 remindAt / dueAt（本地毫秒时间戳），到点工作台会弹窗提醒' },
            record_id: { type: 'string', description: 'update/delete 时必填：目标记录 id，先用 query_module 查到' },
            patch: { type: 'object', description: 'update 时必填：只包含要修改的字段与新值' },
            reason: { type: 'string', description: '一句话说明这些字段是怎么从用户原话推断出来的' },
          },
          required: ['module_id'],
        },
      },
      {
        name: 'propose_module',
        description: '提案创建新模块或修改自定义模块的字段结构，用户确认后才生效。action=create（默认）：用户要「加一个/新建/创建/生成/做一个 … 模块（或清单、看板、台账）」时调用，传 description 自然语言描述，自动生成 schema、统一接口与界面。注意：描述里举例的具体事项只是说明模块用途，不是让你现在记一条记录。action=schema：修改模块字段（内置模块首次修改自动转为可编辑；主键/时间轴字段也能删改，系统自动兜底并保留数据），op 可选 add_options（给枚举字段加选项，field_key+add_options）、add_field（加新字段，field={key,label,type,required,options}）、remove_field（删字段，field_key）、update_field（改字段标签/类型/必填/选项，field_key+patch）。用户说「加个性别下拉」「加个年龄字段」「加个上传照片功能」「把某字段改成必填」「状态新增一个已过期」时用对应 op（性别等下拉用 enum+options，照片用 image），不要回答「字段是写死的」。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'schema'], description: '默认 create；schema 修改字段结构' },
            description: { type: 'string', description: 'create 时必填：用户对新模块的自然语言描述，例如「帮我加一个待办模块，有时间能提醒我」' },
            module_id: { type: 'string', enum: ids, description: 'schema 时必填：要修改的自定义模块 id' },
            op: { type: 'string', enum: ['add_options', 'add_field', 'remove_field', 'update_field'], description: 'schema 时的字段操作；缺省且带 add_options 时视为 add_options' },
            field_key: { type: 'string', description: 'add_options/remove_field/update_field 时必填：目标字段 key，例如 status' },
            add_options: { type: 'array', items: { type: 'string' }, description: 'add_options 时必填：要新增的枚举值，例如 ["已过期"]' },
            field: { type: 'object', description: 'add_field 时必填：新字段定义 {key,label,type,required,options,default}；type 取 text/textarea/number/enum/tags/url/date/datetime/boolean/image，image 为上传照片字段' },
            patch: { type: 'object', description: 'update_field 时必填：要改的属性 {label,type,required,options}' },
            reason: { type: 'string', description: '一句话说明理由' },
          },
        },
      },
      {
        name: 'settings',
        description: '读取或修改工作台自身的配置，也可把当前全部设置存成快照。用户说「把当前设置存起来」用 snapshot_save；「看看设置」用 snapshot。可用键：ui.theme(light/dark/kawaii/wild)、ui.sidebarCollapsed(true/false)、ui.sidebarOrder(模块id数组)、ui.fontSize(small/medium/large)、ui.density(compact/comfortable)、ui.sidebarWidth(200-360)、data.logBufferSize(100-20000)、data.seedSamples(true/false)、agent.identity({name,avatar,avatarColor})、logs.retentionDays(1-365)、logs.maxFileBytes。agent.writeMode 和 agent.devMode 只可读取，由用户在界面修改。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['get', 'set', 'snapshot', 'snapshot_save', 'snapshot_list'], description: 'get 读单键 / set 改单键 / snapshot 看全部 / snapshot_save 存快照 / snapshot_list 列快照' },
            key: { type: 'string', description: '配置键，get / set 时必填' },
            value: { description: 'set 时的新值，类型随键而定（布尔、整数、字符串数组或对象）' },
            label: { type: 'string', description: 'snapshot_save 时给快照起的备注名，可选' },
          },
          required: ['action'],
        },
      },
      {
        name: 'ui_command',
        description: '控制工作台自身的界面：navigate 跳转视图（args.view）、openModule 打开模块（args.moduleId）、setTheme 换主题（args.theme=light/dark/kawaii/wild）、setSidebarOrder 调整侧边栏顺序（args.order=模块id数组）、toggleSidebar 收起/展开（args.collapsed 可选）、setAppearance 调外观（args.fontSize=small/medium/large、args.density=compact/comfortable、args.sidebarWidth=200-360，可只给其一）、toast 弹提示（args.message）。用户说「把左侧面板顺序调整为A、B、C」「换成深色主题」「字大一点」「界面紧凑一点」「侧边栏宽一点」「打开记账模块」时使用。只作用于本工作台界面，不能操作系统或其他程序；界面不在线会如实报错。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['navigate', 'setTheme', 'setSidebarOrder', 'toggleSidebar', 'openModule', 'setAppearance', 'toast'], description: 'UI 动作' },
            args: { type: 'object', description: '动作参数对象，随 action 而定' },
          },
          required: ['action'],
        },
      },
      {
        name: 'inspect_self',
        description: '感知工作台自身的实时状态（软件即身体）。focus：all 全部 / modules 业务模块 / settings 配置 / ui 界面 / rpc 方法表 / runtime 宿主运行时 / brain 大脑状态 / workspace 全局权限与审计概览 / universe 模块宇宙目录（可配 kind/status/query）/ module 单个宇宙模块完整定义（配 id）/ graph 依赖图与代码引用（id 可选聚焦）。用户问「你都能控制什么」「工作台现在什么状态」，或复杂任务开始前感知全局，都调用它。',
        parameters: {
          type: 'object',
          properties: {
            focus: { type: 'string', enum: ['all', 'modules', 'settings', 'ui', 'rpc', 'runtime', 'brain', 'workspace', 'universe', 'module', 'graph'], description: '默认 all' },
            id: { type: 'string', description: 'focus=module 必填 / graph 可选：宇宙 id、业务模块 id 或模块名称' },
            kind: { type: 'string', description: 'focus=universe 可选：按模块类型过滤' },
            status: { type: 'string', enum: ['enabled', 'disabled', 'deleted'], description: 'focus=universe 可选' },
            query: { type: 'string', description: 'focus=universe 可选：关键词' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'query_logs',
        description: '查询工作台持久化日志与操作流水。scope=project（默认）查项目运行日志，projectId 可选、不填查全部项目；scope=journal 查 Agent 操作流水（工具调用 / 写入确认 / 到点提醒）。from/to 支持毫秒时间戳或 YYYY-MM-DD 日期，level 按 error/warn/info/sys 过滤，search 关键词。用于「上周三的日志里有没有报错」「昨天 Agent 动过什么」。Demo 模式日志只在内存，结果会如实说明。',
        parameters: {
          type: 'object',
          properties: {
            scope: { type: 'string', enum: ['project', 'journal'], description: '默认 project' },
            projectId: { type: 'string', description: '项目 id，可选；不填查全部项目' },
            from: { type: 'string', description: '起始时间：毫秒时间戳或 YYYY-MM-DD' },
            to: { type: 'string', description: '结束时间：毫秒时间戳或 YYYY-MM-DD' },
            level: { type: 'string', enum: ['error', 'warn', 'info', 'sys'], description: '按级别过滤，查报错用 error' },
            search: { type: 'string', description: '关键词过滤' },
            limit: { type: 'number', description: '最多返回条数，默认 100，上限 500' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'cache',
        description: '查看或清理工作台的临时缓存。action=inventory 列出缓存项与数量；action=clear 清理（ids 可选，不填清全部）。用户说「删除所有临时缓存」「清一下缓存」时使用。只清临时状态（大脑探测缓存/待确认提案/提醒去重表/内存日志缓冲），业务数据、配置文件与磁盘持久化日志绝不属于临时缓存。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['inventory', 'clear'], description: 'inventory 查看 / clear 清理' },
            ids: { type: 'array', items: { type: 'string' }, description: 'clear 时定向清理的缓存项 id（brain/proposals/reminders/logMemory/processLogs），不填清全部' },
          },
          required: ['action'],
          additionalProperties: false,
        },
      },
    ];
  }

  function trim(items, n) {
    const list = Array.isArray(items) ? items : [];
    return { items: list.slice(0, n), truncated: list.length > n };
  }

  /**
   * 工作台工具与 AgentOps 共用的确认门控。调用方先识别副作用并完成权限校验。
   * 已确认重放的标记来自内核上下文，工具参数无法设置它。
   */
  function proposeMutation(kind, name, args, ctx) {
    if (ctx.confirmed === true || (U.str(ctx.actor) || 'agent') !== 'agent') return null;
    const agent = ctx.agent;
    if (agent && typeof agent.writeMode === 'function' && agent.writeMode() === 'auto') return null;
    return E.ok({ __proposal: kind, tool: name, args: U.clone(args), reason: U.str(args.reason) });
  }

  /**
   * 执行一个工具调用。恒返回 Result；写工具在 data 里带 __proposal 标记。
   * @param {string} name 工具名
   * @param {object} args 模型给出的参数
   * @param {object} ctx { registry, datalayer, generator }
   */
  function execute(name, args, ctx = {}) {
    let a = args && typeof args === 'object' ? args : {};
    // 旧名兼容：模型或旧客户端猜中旧名也能执行，但广播清单里只有新名
    if (Object.hasOwn(ALIAS, name)) {
      if (name === 'propose_module_schema') a = Object.assign({}, a, { action: 'schema' });
      name = ALIAS[name];
    }
    const R = ctx.registry, D = ctx.datalayer, G = ctx.generator;
    // UI 命令要等渲染层 ack，是唯一的异步工具：返回 Promise<Result>，调用方需 await
    if (name === 'ui_command') {
      const bridge = ctx.uibridge || (ctx.agent && ctx.agent.uibridge);
      if (!bridge) return E.fail('UI_UNAVAILABLE', '当前环境没有界面通道');
      const action = U.str(a.action);
      // 渲染层会保存这四项设置。导航和提示只影响当前界面。
      if (['setTheme', 'setSidebarOrder', 'toggleSidebar', 'setAppearance'].includes(action)) {
        const proposal = proposeMutation('ops', name, a, ctx);
        if (proposal) return bridge.available() ? proposal : E.fail('UI_UNAVAILABLE');
      }
      return bridge.command(action, a.args || {});
    }
    return E.attempt(() => {
      switch (name) {
        case 'search_chat_history': {
          if (!ctx.agent) return E.fail('METHOD_NOT_ALLOWED', '对话历史不可用。');
          return ctx.agent.searchHistory(a.query, ctx.userMsgId);
        }
        case 'skill': {
          if (!ctx.skillTurn || !ctx.agent?.skills) return E.fail('METHOD_NOT_ALLOWED', 'Skill 需要 Windows 本地 Agent 对话');
          const result = ctx.agent.skills.load(ctx.guard.scope(), a);
          if (result.name && result.path === 'SKILL.md' && !a.offset) ctx.skillTurn.set(result.name, result.packageId);
          const { packageId, ...visible } = result;
          return E.ok(visible);
        }
        case 'propose_skill_run': {
          if (!ctx.skillTurn || !ctx.agent?.skills) return E.fail('METHOD_NOT_ALLOWED', 'Skill 需要 Windows 本地 Agent 对话');
          const plan = ctx.agent.skills.plan(ctx.guard.scope(), a, ctx.skillTurn.get(a.name));
          return E.ok({ __proposal: 'skill', plan });
        }
        case 'list_modules': {
          const digest = R.digest();
          return E.ok({
            total: digest.length,
            modules: digest.map((m) => ({
              id: m.id, name: m.name, description: m.description,
              capabilities: m.capabilities, permissions: m.permissions,
              primary: m.schema.primary, dateField: m.schema.dateField,
              fields: m.schema.fields,
            })),
          });
        }
        case 'get_schema': {
          const mod = R.get(a.module_id);
          if (!mod) return E.fail('MODULE_NOT_FOUND', `没有模块 ${a.module_id}，请先调用 list_modules`);
          return E.ok({
            module_id: mod.id, name: mod.metadata.name,
            schema: S.describeForAgent(mod.schema),
            capabilities: mod.capabilities,
            ...(mod.id === 'ledger' ? { categoryGuidance: NS.LedgerCategory.prompt } : {}),
          });
        }
        case 'query_module': {
          const params = a.params && typeof a.params === 'object' ? a.params : {};
          const r = D.query({ moduleId: a.module_id, params, context: { actor: 'agent' } });
          if (!E.isOk(r)) return r;
          const d = r.data || {};
          const t = trim(d.items, 30);
          return E.ok(Object.assign({}, d, t, { module_id: a.module_id }));
        }
        case 'search_workbench': {
          const r = D.searchAll({ search: a.query || '', from: a.from, to: a.to, limit: a.limit || 10 });
          if (!E.isOk(r)) return r;
          const hits = (r.data.hits || []).map((h) => Object.assign({}, h, trim(h.items, 8)));
          const query = U.str(a.query);
          if (U.str(a.scope) === 'all' && query) {
            const needle = query.toLowerCase();
            const svc = ctx.settings || (ctx.agent && ctx.agent.settings);
            if (svc) {
              const items = Object.entries(svc.snapshot().settings)
                .filter(([k, v]) => `${k} ${JSON.stringify(v)}`.toLowerCase().includes(needle))
                .map(([key, value]) => ({ key, value }));
              if (items.length) hits.push(Object.assign({ source: 'settings', moduleName: '统一配置', total: items.length }, trim(items, 8)));
            }
            const ls = ctx.logstore || (ctx.agent && ctx.agent.logstore);
            if (ls) {
              for (const scope of ['project', 'journal']) {
                const q = ls.query({ scope, search: query, limit: 50 });
                if (E.isOk(q) && q.data.total) {
                  hits.push(Object.assign({
                    source: scope === 'project' ? 'logs' : 'journal',
                    moduleName: scope === 'project' ? '项目日志' : '操作流水',
                    total: q.data.total,
                  }, trim(q.data.items, 8)));
                }
              }
            }
            const audit = ctx.audit || (ctx.agent && ctx.agent.audit);
            if (audit) {
              const evts = audit.log({ limit: 500 }).filter((e) => JSON.stringify(e).toLowerCase().includes(needle));
              if (evts.length) hits.push(Object.assign({ source: 'audit', moduleName: '审计链', total: evts.length }, trim(evts, 8)));
            }
            const uni = ctx.universe || (ctx.agent && ctx.agent.universe);
            if (uni) {
              const mods = uni.list({ query }).map((m) => ({ id: m.id, name: m.name, kind: m.kind, status: m.status }));
              if (mods.length) hits.push(Object.assign({ source: 'universe', moduleName: '模块宇宙', total: mods.length }, trim(mods, 8)));
            }
          }
          return E.ok({ hits, total: hits.reduce((n, h) => n + h.items.length, 0) });
        }
        case 'propose_change': {
          const mod = R.get(a.module_id);
          if (!mod) return E.fail('MODULE_NOT_FOUND', `没有模块 ${a.module_id}`);
          if (!mod.permissions.agentWrite) return E.fail('AGENT_WRITE_RESTRICTED', `模块「${mod.metadata.name}」未开放 Agent 写入`);
          const action = ['create', 'update', 'delete'].includes(U.str(a.action)) ? U.str(a.action) : 'create';
          // ---- 修改 / 删除：先按 id 读真实记录，预览展示 before→after，确认时再校验竞态 ----
          if (action !== 'create') {
            const recordId = U.str(a.record_id);
            if (!recordId) return E.fail('INVALID_PARAMS', `${action} 需要 record_id，请先用 query_module 查到目标记录`);
            const q = D.query({ moduleId: mod.id, params: { id: recordId, limit: 1 }, context: { actor: 'agent' } });
            if (!E.isOk(q)) return q;
            const current = q.data && q.data.items && q.data.items[0];
            if (!current) return E.fail('NOT_FOUND', `模块「${mod.metadata.name}」里没有记录 ${recordId}，请先用 query_module 确认`);
            if (action === 'update') {
              const patch = a.patch && typeof a.patch === 'object' && !Array.isArray(a.patch) ? U.clone(a.patch) : null;
              if (!patch || !Object.keys(patch).length) return E.fail('INVALID_PARAMS', 'update 需要非空 patch（只含要改的字段）');
              for (const sys of ['id', 'createdAt', 'updatedAt', '_sample']) delete patch[sys];
              if (!Object.keys(patch).length) return E.fail('INVALID_PARAMS', 'patch 里只有系统字段，没有可修改的内容');
              const warnings = [];
              for (const f of mod.schema.fields) {
                if (f.type === 'enum' && patch[f.key] !== undefined && patch[f.key] !== null && patch[f.key] !== '') {
                  const v = U.str(patch[f.key]);
                  if (f.options.length && !f.options.some((o) => U.str(o.value !== undefined ? o.value : o) === v)) {
                    warnings.push(`「${f.label}」将新增选项「${v}」`);
                  }
                }
              }
              return E.ok({
                __proposal: 'write', moduleId: mod.id, moduleName: mod.metadata.name,
                action: 'update', recordId, patch, current: U.clone(current), reason: U.str(a.reason), warnings,
              });
            }
            return E.ok({
              __proposal: 'write', moduleId: mod.id, moduleName: mod.metadata.name,
              action: 'delete', recordId, current: U.clone(current), reason: U.str(a.reason),
              warnings: ['删除后不可恢复（模块数据没有回收站），确认前请核对整行内容'],
            });
          }
          const payload = a.payload && typeof a.payload === 'object' ? U.clone(a.payload) : {};
          const warnings = [];
          for (const f of mod.schema.fields) {
            if (f.required && !f.autoNow && (payload[f.key] === undefined || payload[f.key] === '' || payload[f.key] === null)) {
              warnings.push(`缺少必填字段「${f.label}」，请在确认前补全`);
            }
            // 没填枚举字段就用默认值，不要逼用户选「高/中/低」，也不要让模型幻觉值
            // 直接落库触发 VALIDATION_ERROR。优先级由模型判断，但缺省一律落到「中」。
            if (f.type === 'enum' && (payload[f.key] === undefined || payload[f.key] === '' || payload[f.key] === null)
              && f.default !== null && f.default !== undefined && f.default !== '') {
              payload[f.key] = U.clone(f.default);
            }
            if (f.type === 'enum' && payload[f.key] !== undefined && payload[f.key] !== null && payload[f.key] !== '') {
              const v = U.str(payload[f.key]);
              if (f.options.length && !f.options.some((o) => U.str(o.value !== undefined ? o.value : o) === v)) {
                warnings.push(`「${f.label}」将新增选项「${v}」`);
              }
            }
          }
          // 有截止时间却没填提醒时间：自动按截止时间设提醒，别让用户等到点没动静
          if (payload.remindAt === undefined && U.toTime(payload.dueAt) !== null
            && mod.schema.fields.some((f) => f.key === 'remindAt')) {
            payload.remindAt = payload.dueAt;
            warnings.push('已按截止时间设置到点弹窗提醒');
          }
          return E.ok({
            __proposal: 'write', moduleId: mod.id, moduleName: mod.metadata.name,
            action: 'create', payload, reason: U.str(a.reason), warnings,
          });
        }
        case 'propose_module': {
          if (U.str(a.action) === 'schema') {
            const mod = R.get(a.module_id);
            if (!mod) return E.fail('MODULE_NOT_FOUND', `没有模块 ${a.module_id}`);
            const rec = R.manifest.modules[a.module_id];
            if (!rec) return E.fail('MODULE_NOT_FOUND', `没有模块 ${a.module_id}`);
            // 用户拥有完全修改权：内置模块首次改结构时固化为可编辑，不再拒绝
            if (!rec.custom) R.makeCustomizable(a.module_id);
            const fields = U.clone(mod.schema.fields);
            const op = U.str(a.op) || (a.add_options !== undefined ? 'add_options' : '');
            const key = U.str(a.field_key);
            const idx = fields.findIndex((f) => f.key === key);
            const fieldOps = [];
            let nextFields = fields;
            const warnings = [];
            if (op === 'add_options') {
              if (idx < 0) return E.fail('INVALID_PARAMS', `模块里没有字段 ${key}`);
              if (fields[idx].type !== 'enum') return E.fail('INVALID_PARAMS', `字段「${fields[idx].label}」不是枚举类型`);
              const current = fields[idx].options.map((o) => U.str(o.value !== undefined ? o.value : o));
              const raw = Array.isArray(a.add_options) ? a.add_options : [a.add_options];
              const add = raw.map((x) => U.str(x)).filter(Boolean).filter((v) => !current.includes(v));
              if (!add.length) return E.fail('INVALID_PARAMS', '没有需要新增的状态值（可能已经存在）');
              const nextOpts = current.concat(add);
              nextFields = fields.map((f, i) => i === idx ? Object.assign({}, f, { options: nextOpts.map((v) => ({ value: v, label: v })) }) : f);
              fieldOps.push({ op: 'update_field', key, label: fields[idx].label, before: { options: current }, after: { options: nextOpts }, summary: `新增状态「${add.join('、')}」` });
            } else if (op === 'add_field') {
              const spec = a.field || {};
              const nk = U.str(spec.key);
              if (!nk) return E.fail('INVALID_PARAMS', '新字段需要 key');
              if (fields.some((f) => f.key === nk)) return E.fail('INVALID_PARAMS', `字段 ${nk} 已存在`);
              const type = S.TYPES.includes(spec.type) ? spec.type : 'text';
              const nf = {
                key: nk, label: U.str(spec.label) || nk, type, required: !!spec.required,
                options: Array.isArray(spec.options) ? spec.options.map((v) => ({ value: U.str(v.value !== undefined ? v.value : v), label: U.str(v.label !== undefined ? v.label : v) })) : [],
                default: spec.default === undefined ? null : spec.default,
              };
              nextFields = fields.concat([nf]);
              fieldOps.push({ op: 'add_field', key: nk, label: nf.label, after: { type, required: nf.required, options: nf.options.map((o) => o.value) }, summary: `新增字段「${nf.label}」(${type})` });
              warnings.push('已有记录该字段为空，可后续补录');
            } else if (op === 'remove_field') {
              if (idx < 0) return E.fail('INVALID_PARAMS', `模块里没有字段 ${key}`);
              if (key === mod.schema.primary) warnings.push('该字段是当前标题主键，删除后自动改用其余字段作主键，记录数据保留');
              if (key === mod.schema.dateField) warnings.push('该字段是当前时间轴，删除后自动改用创建时间排序，记录数据保留');
              nextFields = fields.filter((f, i) => i !== idx);
              fieldOps.push({ op: 'remove_field', key, label: fields[idx].label, before: { type: fields[idx].type }, summary: `删除字段「${fields[idx].label}」` });
              warnings.push('删除字段后界面不再显示该列；已有记录里的值保留在数据中，不会物理删除');
            } else if (op === 'update_field') {
              if (idx < 0) return E.fail('INVALID_PARAMS', `模块里没有字段 ${key}`);
              const patch = a.patch || {};
              const cur = fields[idx];
              const nf = Object.assign({}, cur);
              if (patch.label !== undefined) nf.label = U.str(patch.label) || cur.label;
              if (patch.required !== undefined) nf.required = !!patch.required;
              if (patch.type !== undefined) {
                if (!S.TYPES.includes(patch.type)) return E.fail('INVALID_PARAMS', `未知字段类型 ${patch.type}`);
                if (key === mod.schema.primary) warnings.push('主键字段类型修改只影响后续写入的校验与展示，已有记录保留');
                nf.type = patch.type;
              }
              if (patch.options !== undefined) {
                nf.options = (Array.isArray(patch.options) ? patch.options : []).map((v) => ({ value: U.str(v.value !== undefined ? v.value : v), label: U.str(v.label !== undefined ? v.label : v) }));
              }
              nextFields = fields.map((f, i) => i === idx ? nf : f);
              fieldOps.push({
                op: 'update_field', key, label: nf.label,
                before: { type: cur.type, required: cur.required, label: cur.label, options: (cur.options || []).map((o) => o.value) },
                after: { type: nf.type, required: nf.required, label: nf.label, options: (nf.options || []).map((o) => o.value) },
                summary: `修改字段「${nf.label}」`,
              });
            } else {
              return E.fail('INVALID_PARAMS', `schema 不支持操作：${op || '(空)'}。可用 add_options/add_field/remove_field/update_field`);
            }
            return E.ok({
              __proposal: 'schema', moduleId: mod.id, moduleName: mod.metadata.name,
              fieldOps, nextFields, reason: U.str(a.reason), warnings,
            });
          }
          const text = U.str(a.description);
          if (!text) return E.fail('INVALID_PARAMS', '请描述想创建什么模块');
          const built = G.preview(text, Date.now());
          return E.ok({ __proposal: 'module', text, built });
        }
        case 'settings': {
          const svc = ctx.settings || (ctx.agent && ctx.agent.settings);
          if (!svc) return E.fail('METHOD_NOT_ALLOWED', '配置服务不可用');
          switch (U.str(a.action)) {
            case 'get': return svc.get(U.str(a.key));
            case 'set': {
              const actor = U.str(ctx.actor) || 'agent';
              const key = U.str(a.key);
              const denied = NS.Settings.checkWritePermission(key, actor);
              if (denied) return denied;
              const proposal = proposeMutation('settings', name, a, ctx);
              if (proposal) return proposal;
              const r = svc.set(key, a.value, { actor });
              // ui.* 键顺手同步到当前界面（best-effort：界面不在线不影响设置落盘）
              const bridge = ctx.uibridge || (ctx.agent && ctx.agent.uibridge);
              if (E.isOk(r) && bridge && bridge.available()) {
                const k = U.str(a.key), v = r.data.value;
                const cmd = k === 'ui.theme' ? ['setTheme', { theme: v }]
                  : k === 'ui.sidebarCollapsed' ? ['toggleSidebar', { collapsed: v }]
                    : k === 'ui.sidebarOrder' ? ['setSidebarOrder', { order: v }]
                      : (k === 'ui.fontSize' || k === 'ui.density' || k === 'ui.sidebarWidth') ? ['setAppearance', { [k.slice(3)]: v }] : null;
                if (cmd) { try { bridge.command(cmd[0], cmd[1]).catch(() => {}); } catch { /* noop */ } }
              }
              return r;
            }
            case 'snapshot': return E.ok(svc.snapshot());
            case 'snapshot_save': return proposeMutation('settings', name, a, ctx) || svc.saveSnapshot(a.label);
            case 'snapshot_list': return svc.listSnapshots();
            default: return E.fail('UNKNOWN_ACTION', `settings 不支持操作：${U.str(a.action)}`);
          }
        }
        case 'inspect_self': {
          // 宇宙感知四焦点由 AgentOps 旧名 alias 承接，对外只广播 inspect_self 一个入口
          const opsFocus = { workspace: 'inspect_workspace', universe: 'list_universe', module: 'get_module', graph: 'query_graph' };
          const focus = U.str(a.focus);
          if (opsFocus[focus] && NS.AgentOps) return NS.AgentOps.execute(opsFocus[focus], a, ctx);
          const sm = ctx.selfmodel || (ctx.agent && ctx.agent.selfmodel);
          if (!sm) return E.fail('INTERNAL_ERROR', '自我模型未装配');
          return E.ok(sm.build(a.focus));
        }
        case 'query_logs': {
          const ls = ctx.logstore || (ctx.agent && ctx.agent.logstore);
          if (!ls) return E.fail('METHOD_NOT_ALLOWED', '日志服务不可用');
          return ls.query(a);
        }
        case 'cache': {
          const svc = ctx.cache || (ctx.agent && ctx.agent.cache);
          if (!svc) return E.fail('METHOD_NOT_ALLOWED', '缓存服务不可用');
          if (U.str(a.action) === 'inventory') return E.ok(svc.inventory());
          if (U.str(a.action) === 'clear') return proposeMutation('cache', name, a, ctx) || svc.clear(a.ids);
          return E.fail('UNKNOWN_ACTION', `cache 不支持操作：${U.str(a.action)}`);
        }
        default:
          // 模块宇宙工具（inspect / 模块 CRUD / 文件读写 / 审计回滚）由 AgentOps 执行
          if (NS.AgentOps && NS.AgentOps.handles(name)) return NS.AgentOps.execute(name, a, ctx);
          return E.fail('UNKNOWN_ACTION', `未知工具：${name}`);
      }
    });
  }

  /** 把工具执行结果整理成回填给模型的内容 */
  function resultForModel(result, name) {
    if (!result || typeof result.success !== 'boolean') return { ok: false, error: '工具没有返回结果' };
    return {
      ok: result.success,
      tool: name,
      data: result.data,
      error: result.error ? { code: result.error.code, message: result.error.message } : null,
    };
  }

  NS.Tools = { definitions, moduleSummary, execute, resultForModel, proposeMutation, WRITE_TOOLS };
  if (typeof module === 'object' && module.exports) module.exports = NS.Tools;
})(typeof globalThis !== 'undefined' ? globalThis : this);
