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

  const WRITE_TOOLS = new Set(['propose_write', 'propose_module', 'propose_module_schema']);

  /** 给 system prompt 用的模块摘要（随注册中心实时变化） */
  function moduleSummary(registry) {
    const digest = registry.digest();
    if (!digest.length) return '（当前没有已启用的模块）';
    return digest.map((m) => {
      const fields = m.schema.fields.map((f) => `${f.key}:${f.type}${f.required ? '*' : ''}`).join(', ');
      return `- ${m.id}（${m.name}）：${m.description}\n  字段 ${fields}`;
    }).join('\n');
  }

  /** 工具定义（中立格式，llm.js 负责翻译成各模型的协议） */
  function definitions(registry) {
    const digest = registry.digest();
    const ids = digest.map((m) => m.id);
    return [
      {
        name: 'list_modules',
        description: '列出工作台当前所有已启用模块、能力、字段定义与数据量。决定操作哪个模块前先调用它。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'get_schema',
        description: '获取指定模块的完整字段定义（字段名、类型、必填、枚举值）。构造 query_module 条件或 propose_write 数据前应先调用。',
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
        description: '跨所有模块全文检索，一次找出相关内容（按模块分组返回命中记录）。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            from: { type: 'number', description: '起始毫秒时间戳，可选' },
            to: { type: 'number', description: '结束毫秒时间戳，可选' },
            limit: { type: 'number', description: '每模块最多返回条数，默认 10' },
          },
          required: ['query'],
        },
      },
      {
        name: 'propose_write',
        description: '提案向某个【已经存在】的模块新增一条记录，不会立即写入，用户确认后才执行。用于「记一笔」「记一下开会」「把某网站收入导航」「帮我记一条待办」。禁止用它来创建模块——用户说「加一个/新建/创建/做一个 … 模块」时必须改用 propose_module，也不要把「加一个待办模块」理解成记一条事项。禁止修改或删除已有记录。',
        parameters: {
          type: 'object',
          properties: {
            module_id: { type: 'string', enum: ids, description: '目标模块 id' },
            payload: { type: 'object', description: '符合该模块 schema 的一条记录；未知字段请用 get_schema 确认。有具体时间时写进 remindAt / dueAt（本地毫秒时间戳），到点工作台会弹窗提醒' },
            reason: { type: 'string', description: '一句话说明这些字段是怎么从用户原话推断出来的' },
          },
          required: ['module_id', 'payload'],
        },
      },
      {
        name: 'propose_module',
        description: '用户要「加一个/新建/创建/生成/做一个 … 模块（或清单、看板、台账）」时，必须调用本工具提案创建一个新模块，自动生成 schema、统一接口与界面，用户确认后才会注册。例如「帮我加一个待办模块」。注意：即使用户在描述里举例了具体事项，那也是在说明模块用途，不是让你现在就记一条记录。',
        parameters: {
          type: 'object',
          properties: { description: { type: 'string', description: '用户对新模块的自然语言描述，例如「帮我加一个待办模块，有时间能提醒我」' } },
          required: ['description'],
        },
      },
      {
        name: 'propose_module_schema',
        description: '修改自定义模块的字段定义，主要用于给「状态」这类枚举字段新增选项。用户说「状态新增一个已过期」「加个状态叫…」时调用本工具，不要用文字解释「状态是写死的」。同样需要用户确认。不能用于新增或删除业务记录。',
        parameters: {
          type: 'object',
          properties: {
            module_id: { type: 'string', enum: ids, description: '要修改的自定义模块 id，先用 list_modules / get_schema 确认' },
            field_key: { type: 'string', description: '枚举字段的 key，例如 status' },
            add_options: { type: 'array', items: { type: 'string' }, description: '要新增的枚举值，例如 ["已过期"]' },
            reason: { type: 'string', description: '一句话说明为什么要新增这些状态' },
          },
          required: ['module_id', 'field_key', 'add_options'],
        },
      },
    ];
  }

  function trim(items, n) {
    const list = Array.isArray(items) ? items : [];
    return { items: list.slice(0, n), truncated: list.length > n };
  }

  /**
   * 执行一个工具调用。恒返回 Result；写工具在 data 里带 __proposal 标记。
   * @param {string} name 工具名
   * @param {object} args 模型给出的参数
   * @param {object} ctx { registry, datalayer, generator }
   */
  function execute(name, args, ctx) {
    const a = args && typeof args === 'object' ? args : {};
    const R = ctx.registry, D = ctx.datalayer, G = ctx.generator;
    return E.attempt(() => {
      switch (name) {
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
          return E.ok({ hits, total: hits.reduce((n, h) => n + h.items.length, 0) });
        }
        case 'propose_write': {
          const mod = R.get(a.module_id);
          if (!mod) return E.fail('MODULE_NOT_FOUND', `没有模块 ${a.module_id}`);
          if (!mod.permissions.agentWrite) return E.fail('AGENT_WRITE_RESTRICTED', `模块「${mod.metadata.name}」未开放 Agent 写入`);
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
          const text = U.str(a.description);
          if (!text) return E.fail('INVALID_PARAMS', '请描述想创建什么模块');
          const built = G.preview(text, Date.now());
          return E.ok({ __proposal: 'module', text, built });
        }
        case 'propose_module_schema': {
          const mod = R.get(a.module_id);
          if (!mod) return E.fail('MODULE_NOT_FOUND', `没有模块 ${a.module_id}`);
          const rec = R.manifest.modules[a.module_id];
          if (!rec || !rec.custom) return E.fail('MODULE_BUILTIN_LOCKED', '只有自定义模块支持修改状态等字段');
          const field = mod.schema.fields.find((f) => f.key === U.str(a.field_key));
          if (!field) return E.fail('INVALID_PARAMS', `模块里没有字段 ${U.str(a.field_key)}`);
          if (field.type !== 'enum') return E.fail('INVALID_PARAMS', `字段「${field.label}」不是枚举类型`);
          const current = field.options.map((o) => U.str(o.value !== undefined ? o.value : o));
          const raw = Array.isArray(a.add_options) ? a.add_options : [a.add_options];
          const add = raw.map((x) => U.str(x)).filter(Boolean).filter((v) => !current.includes(v));
          if (!add.length) return E.fail('INVALID_PARAMS', '没有需要新增的状态值（可能已经存在）');
          return E.ok({
            __proposal: 'schema', moduleId: mod.id, moduleName: mod.metadata.name,
            fieldKey: field.key, fieldLabel: field.label,
            options: current.concat(add), addOptions: add,
            reason: U.str(a.reason), warnings: [],
          });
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

  NS.Tools = { definitions, moduleSummary, execute, resultForModel, WRITE_TOOLS };
  if (typeof module === 'object' && module.exports) module.exports = NS.Tools;
})(typeof globalThis !== 'undefined' ? globalThis : this);
