'use strict';
/* ============================================================
 * ModuleGenerator · 用自然语言生成新模块
 * 名称 → 核心字段与数据类型 → schema + 统一接口骨架 → 注册 → 默认界面
 * 生成的是纯数据定义，可持久化；运行能力由 BaseModule 统一提供。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  const NAME_CLEAN = [
    /^(我想|我要|帮我|请|麻烦|能不能|可以|给我|需要|来个|做一个|做个|整一个|开发一个|新建|创建|生成|加一个|加个|添加一个)\s*/,
    /^(一个|一份|个)\s*/,
    /^(用来)?(记录|记一记|记一下|管理|跟踪|追踪|登记|整理)\s*/,
    /\s*(的)?(模块|功能|清单|台账|表|看板|本子|记录表|打卡表|页面|工具)$/,
    /(，|,|\.|。).*$/,
  ];

  const PRESETS = [
    {
      match: /待办|任务|todo|todolist|事项/i,
      fields: [
        ['title', '标题', 'text', true], ['status', '状态', 'enum:待办,进行中,已完成,已过期', false],
        ['dueAt', '截止日期', 'datetime', false], ['remindAt', '提醒时间', 'datetime', false],
        ['priority', '优先级', 'enum:高,中,低', false],
        ['tags', '标签', 'tags', false], ['note', '备注', 'textarea', false],
      ],
    },
    {
      match: /读书|阅读|书单|看书|笔记/,
      fields: [
        ['title', '书名', 'text', true], ['author', '作者', 'text', false],
        ['status', '阅读状态', 'enum:想读,在读,已读', false], ['rating', '评分', 'number', false],
        ['finishedAt', '读完时间', 'datetime', false], ['excerpt', '摘录与感想', 'textarea', false], ['tags', '标签', 'tags', false],
      ],
    },
    {
      match: /健身|运动|锻炼|跑步|打卡/,
      fields: [
        ['title', '项目', 'text', true], ['duration', '时长（分钟）', 'number', false],
        ['occurredAt', '日期', 'datetime', true], ['intensity', '强度', 'enum:轻松,适中,高强度', false],
        ['note', '感受', 'textarea', false], ['tags', '标签', 'tags', false],
      ],
    },
    {
      match: /习惯|打卡|坚持/,
      fields: [
        ['title', '习惯名称', 'text', true], ['occurredAt', '日期', 'datetime', true],
        ['done', '是否完成', 'boolean', false], ['streak', '连续天数', 'number', false],
        ['note', '备注', 'textarea', false], ['tags', '标签', 'tags', false],
      ],
    },
    {
      match: /联系人|人脉|通讯录|朋友/,
      fields: [
        ['name', '姓名', 'text', true], ['phone', '电话', 'text', false],
        ['relation', '关系', 'text', false], ['lastContactAt', '上次联系', 'datetime', false],
        ['note', '备注', 'textarea', false], ['tags', '标签', 'tags', false],
      ],
    },
    {
      match: /旅行|出游|行程/,
      fields: [
        ['title', '目的地 / 行程', 'text', true], ['startAt', '出发时间', 'datetime', true],
        ['location', '地点', 'text', false], ['cost', '花费（¥）', 'number', false],
        ['description', '行程记录', 'textarea', false], ['tags', '标签', 'tags', false],
      ],
    },
  ];

  const FALLBACK_FIELDS = [
    ['title', '名称', 'text', true], ['occurredAt', '发生时间', 'datetime', true],
    ['tags', '标签', 'tags', false], ['description', '详细描述', 'textarea', false],
  ];

  function inferName(text) {
    let s = U.str(text);
    for (let i = 0; i < 3; i++) {
      let changed = false;
      for (const re of NAME_CLEAN) { const n = s.replace(re, '').trim(); if (n !== s) { s = n; changed = true; } }
      if (!changed) break;
    }
    return s.slice(0, 20) || '自定义模块';
  }

  function inferType(label) {
    if (/链接|网址|url|主页/i.test(label)) return 'url';
    if (/照片|图片|相片|封面|头像/.test(label)) return 'image';
    if (/标签|关键词/.test(label)) return 'tags';
    if (/金额|价格|花费|数量|次数|评分|分数|时长|公里|页数|天数|数值/.test(label)) return 'number';
    if (/是否|完成|已读|启用|打卡成功/.test(label)) return 'boolean';
    if (/状态|优先级|类型|分类|难度|等级|强度|阶段|性别/.test(label)) return 'enum';
    if (/日期|时间|截止|生日|发生|创建|出发|读完|上次/.test(label)) return 'datetime';
    if (/描述|备注|说明|内容|详情|笔记|正文|感想|摘录|记录/.test(label)) return 'textarea';
    return 'text';
  }
  function enumOptions(label, spec) {
    if (spec && spec.startsWith('enum:')) return spec.slice(5).split(/[,，、]/).map((v) => ({ value: v.trim(), label: v.trim() })).filter((o) => o.value);
    if (/优先级|难度|等级/.test(label)) return [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }];
    if (/性别/.test(label)) return [{ value: '公', label: '公' }, { value: '母', label: '母' }, { value: '未知', label: '未知' }];
    if (/状态/.test(label)) return [{ value: '待办', label: '待办' }, { value: '进行中', label: '进行中' }, { value: '已完成', label: '已完成' }];
    return [{ value: '默认', label: '默认' }, { value: '其他', label: '其他' }];
  }
  function fieldFromLabel(label, index) {
    const typeSpec = inferType(label);
    const f = {
      key: U.str(label).replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '').slice(0, 16) || ('field' + index),
      label: U.str(label), type: typeSpec, required: false,
      autoNow: typeSpec === 'datetime' && /发生|创建|日期|时间/.test(label),
      options: typeSpec === 'enum' ? enumOptions(label) : [],
    };
    return f;
  }
  function parseExplicitFields(text) {
    // 只有显式列出「包含 A、B、C」才当作字段清单；「记录待办事项」这类只是模块名
    const m = U.str(text).match(/(?:包含|包括|字段|需要有|要记|分别是)\s*[:：]?\s*([^。！？\n]{2,120})/);
    if (!m) return null;
    const labels = m[1].split(/[、,，;；\/|]+/).map((x) => x.trim().replace(/^(有|和|以及|还有)\s*/, '')).filter((x) => x && x.length <= 12);
    return labels.length >= 2 ? labels : null;
  }

  function buildDefinition(text, now) {
    const name = inferName(text);
    const preset = PRESETS.find((p) => p.match.test(text));
    let fields;
    const explicit = parseExplicitFields(text);
    if (explicit) fields = explicit.map((label, i) => fieldFromLabel(label, i));
    else if (preset) {
      fields = preset.fields.map(([key, label, spec, required]) => {
        const type = spec.startsWith('enum:') ? 'enum' : spec;
        return {
          key, label, type, required: !!required,
          autoNow: (type === 'datetime') && /日期|时间|发生|创建|出发|读完/.test(label),
          options: type === 'enum' ? enumOptions(label, spec) : [],
          agentHint: `${name}的${label}`,
        };
      });
    } else {
      fields = FALLBACK_FIELDS.map(([key, label, type, required]) => ({
        key, label, type, required, autoNow: type === 'datetime',
        options: [], agentHint: `${name}的${label}`,
      }));
    }
    // 枚举字段给一个合理默认值：优先级默认「中」，状态默认第一个选项。
    // 模型没填或填了别的值时不会整条写入失败，也不会反过来逼用户选优先级。
    for (const f of fields) {
      if (f.type !== 'enum' || !Array.isArray(f.options) || !f.options.length) continue;
      if (f.default === null || f.default === undefined || f.default === '') {
        f.default = /优先级|priority|难度|等级/i.test(f.key + ' ' + f.label)
          ? '中' : U.str(f.options[0].value !== undefined ? f.options[0].value : f.options[0]);
      }
    }
    // 至少有一个必填主字段与一个时间字段
    if (!fields.some((f) => f.required)) fields[0].required = true;
    const primary = (fields.find((f) => f.type === 'text') || fields[0]).key;
    const dateField = (fields.find((f) => f.type === 'datetime' || f.type === 'date') || {}).key || 'createdAt';
    const tagField = (fields.find((f) => f.type === 'tags') || {}).key || '';
    const id = 'mod_' + U.slug(name);
    const keywords = U.unique([name, ...(name.match(/.{1,2}/g) || [])]).slice(0, 8);

    // 3 条示例（含 1 条历史记录），静态时间戳，保证可持久化
    const sample = [0, 1, 4].map((offset, i) => {
      const rec = { createdAt: now - offset * 86400000 };
      for (const f of fields) {
        if (f.key === primary) rec[f.key] = `示例${name} ${i + 1}`;
        else if (f.type === 'datetime' || f.type === 'date') rec[f.key] = now - offset * 86400000 - i * 3600000;
        else if (f.type === 'tags') rec[f.key] = ['示例'];
        else if (f.type === 'number') rec[f.key] = (i + 1) * 10;
        else if (f.type === 'boolean') rec[f.key] = i === 0;
        else if (f.type === 'enum') rec[f.key] = U.str((f.options[0] || {}).value || f.options[0] || '默认');
        else if (f.type === 'url') rec[f.key] = 'https://example.com';
        else if (f.type === 'image') rec[f.key] = '';
        else rec[f.key] = i === 0 ? '这是一条示例记录，可随时清空' : '';
      }
      return rec;
    });

    return {
      generated: true,
      metadata: {
        id, name, description: `由助理从「${U.str(text).slice(0, 40)}」生成的自定义模块`,
        version: '1.0.0', icon: 'grid', builtin: false,
        capabilities: ['search', 'tagFilter', 'import', 'export'],
        keywords, ui: 'generic',
      },
      schema: { primary, dateField, tagField, title: name, fields },
      sample,
      permissions: { read: true, write: true, agentWrite: true, admin: true },
    };
  }

  class ModuleGenerator {
    constructor(registry) { this.registry = registry; }

    /** 只解析不注册，用于写操作预览 */
    preview(text, now) {
      const def = buildDefinition(text, now || Date.now());
      return {
        moduleId: def.metadata.id, name: def.metadata.name,
        fields: def.schema.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required })),
        capabilities: def.metadata.capabilities,
        explanation: `已解析出模块「${def.metadata.name}」，包含 ${def.schema.fields.length} 个字段（${def.schema.fields.map((f) => `${f.label}:${f.type}`).join('、')}），将自动生成列表 + 表单 + 筛选界面，并具备与现有模块一致的查询与操作能力。`,
        def,
      };
    }

    generate(text) {
      return E.attempt(() => {
        const built = this.preview(text, Date.now());
        const r = this.registry.register(built.def);
        if (!E.isOk(r)) return r;
        return { definition: built.def, explanation: built.explanation, module: r.data };
      });
    }

    /**
     * 幂等升级早期生成的自定义模块：补「提醒时间」字段、补「已过期」状态、
     * 给枚举补默认值。只改结构定义，已录入的数据一行不动。
     */
    ensureUpgrades() {
      let upgraded = 0;
      for (const [id, rec] of Object.entries(this.registry.manifest.modules)) {
        if (!rec || !rec.custom || rec.cloudBackupRestored || !rec.customDef || !rec.customDef.schema) continue;
        const def = U.clone(rec.customDef);
        const fields = Array.isArray(def.schema.fields) ? def.schema.fields : null;
        if (!fields || !fields.length) continue;
        let changed = false;
        const hasKey = (k) => fields.some((f) => f.key === k);
        const isTodo = /待办|任务|todo/i.test(U.str(def.metadata && def.metadata.name) + ' ' + id);
        if (isTodo && !hasKey('remindAt')) {
          const at = fields.findIndex((f) => f.key === 'dueAt');
          const nf = {
            key: 'remindAt', label: '提醒时间', type: 'datetime', required: false, autoNow: false,
            options: [], default: null, placeholder: '', hint: '到点会弹窗提醒', agentHint: '提醒时间',
          };
          if (at >= 0) fields.splice(at + 1, 0, nf); else fields.push(nf);
          changed = true;
        }
        for (const f of fields) {
          if (f.type !== 'enum') continue;
          const opts = Array.isArray(f.options) ? f.options : (f.options = []);
          const vals = opts.map((o) => U.str(o.value !== undefined ? o.value : o));
          if (/状态|status/i.test(f.key + ' ' + f.label) && !vals.includes('已过期')) {
            opts.push({ value: '已过期', label: '已过期' });
            changed = true;
          }
          if (f.default === null || f.default === undefined || f.default === '') {
            f.default = /优先级|priority|难度|等级/i.test(f.key + ' ' + f.label) ? '中' : (vals[0] || '');
            changed = true;
          }
        }
        if (!changed) continue;
        def.schema.fields = fields;
        const [a, b, c] = U.str(def.metadata.version).split('.').map((x) => Number(x) || 0);
        def.metadata.version = `${a}.${b}.${c + 1}`;
        const r = this.registry.upgrade(id, def);
        if (E.isOk(r)) { upgraded += 1; this._repairTimes(id, def, isTodo); }
      }
      return upgraded;
    }

    /**
     * 一次性补偿：早期模型把 system prompt 里的 UTC 当本地时间，
     * 「明天早上9点」被存成 17:00。标题里能解析出明确本地时间、且与存储值
     * 正好差 8 小时时改回来；同时给没有提醒时间的记录补上 remindAt。
     */
    _repairTimes(id, def, isTodo) {
      if (!isTodo) return;
      let rows = [];
      try {
        const q = this.registry.invoke(id, 'query', { limit: 10000 }, { actor: 'system' });
        if (E.isOk(q) && q.data && Array.isArray(q.data.items)) rows = q.data.items;
      } catch { return; }
      for (const row of rows) {
        if (!row || row.remindAt) continue;
        const parsed = U.parseDateTime(U.str(row[def.schema.primary] || ''), U.toTime(row.createdAt) || Date.now());
        const due = U.toTime(row.dueAt);
        const patch = {};
        if (parsed && due !== null && Math.abs(due - parsed.ts) === 8 * 3600000) {
          patch.dueAt = parsed.ts;
          patch.remindAt = parsed.ts;
        } else if (due !== null) patch.remindAt = due;
        if (!Object.keys(patch).length) continue;
        try { this.registry.invoke(id, 'mutate', { action: 'update', payload: { id: row.id, patch } }, { actor: 'system' }); }
        catch { /* 单条失败不阻断升级 */ }
      }
    }

    /** 修改自定义模块（版本递增，数据不动） */
    modify(id, patch) {
      return E.attempt(() => {
        const mod = this.registry.get(id);
        if (!mod) E.raise('MODULE_NOT_FOUND');
        const rec = this.registry.manifest.modules[id];
        if (!rec) E.raise('MODULE_NOT_FOUND');
        if (!rec.custom) this.registry.makeCustomizable(id);
        const base = U.clone(rec.customDef);
        if (patch.name) base.metadata.name = U.str(patch.name, 30);
        if (patch.description) base.metadata.description = U.str(patch.description, 200);
        if (Array.isArray(patch.fields) && patch.fields.length) {
          base.schema.fields = patch.fields.map((f, i) => {
            const type = NS.Schema.TYPES.includes(f.type) ? f.type : 'text';
            const options = Array.isArray(f.options) ? f.options : [];
            let def = f.default === undefined ? null : f.default;
            // 默认值必须仍在新的枚举里，否则下一次写入会落到不存在的值上
            if (type === 'enum' && def !== null && options.length && !options.some((o) => U.str(o.value !== undefined ? o.value : o) === U.str(def))) {
              def = U.str(options[0].value !== undefined ? options[0].value : options[0]);
            }
            if (type === 'enum' && def === null && options.length) def = U.str(options[0].value !== undefined ? options[0].value : options[0]);
            return {
              key: U.str(f.key) || ('field' + i), label: U.str(f.label) || ('字段' + i), type,
              required: !!f.required, autoNow: !!f.autoNow, options,
              agentHint: U.str(f.agentHint), default: def,
              placeholder: U.str(f.placeholder), hint: U.str(f.hint),
            };
          });
        }
        const [a, b, c] = U.str(base.metadata.version).split('.').map((x) => Number(x) || 0);
        base.metadata.version = `${a}.${b}.${c + 1}`;
        const r = this.registry.upgrade(id, base);
        if (!E.isOk(r)) return r;
        return r.data;
      });
    }
  }

  NS.ModuleGen = { ModuleGenerator, buildDefinition, inferName, inferType };
  if (typeof module === 'object' && module.exports) module.exports = NS.ModuleGen;
})(typeof globalThis !== 'undefined' ? globalThis : this);
