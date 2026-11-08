'use strict';
/* ============================================================
 * AgentService · 私人秘书助理 / 工作台中枢
 *  - 只读查询：通过 UnifiedDataLayer 访问任意已接入模块
 *  - 受限写操作：一律先给变更预览，用户确认后才执行
 *  - 未匹配 → 「未找到对应模块，是否创建新模块？」
 *  - 配置外部 API 或本地模型时先走 LLM 意图解析，失败自动回退离线引擎
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  class AgentService {
    constructor(options) {
      const o = options || {};
      this.registry = o.registry;
      this.datalayer = o.datalayer || new NS.DataLayer.UnifiedDataLayer(this.registry);
      this.intentEngine = o.intent || new NS.Intent.IntentEngine(this.registry);
      this.generator = o.generator || new NS.ModuleGen.ModuleGenerator(this.registry);
      this.adapter = o.adapter || this.registry.adapter;
      const saved = St.readJson(this.adapter, 'agent_config', {});
      this.llm = o.llm || new NS.LLM.LLMClient(saved);
      this.pending = new Map();
      this.PENDING_TTL = 10 * 60 * 1000;
    }

    // ---------- 配置 ----------
    getConfig() { return { config: this.llm.getConfig(true), describe: this.llm.describe(), providers: NS.LLM.LLMClient.providers() }; }
    setConfig(patch) {
      const cfg = this.llm.setConfig(patch || {});
      St.writeJson(this.adapter, 'agent_config', this.llm.getConfig(false));
      return { config: cfg, describe: this.llm.describe(), providers: NS.LLM.LLMClient.providers() };
    }

    _writeMessage(role, content, intent) {
      try {
        this.registry.invoke('agent', 'mutate', {
          action: 'create', payload: { role, content, intent: U.str(intent), occurredAt: Date.now() },
        }, { actor: 'system' });
      } catch (err) { console.warn('[agent] 写入对话历史失败', err && err.message); }
    }
    history(limit) {
      const r = this.registry.invoke('agent', 'query', { limit: 1000, sortDir: 'asc' }, { actor: 'system' });
      const items = E.isOk(r) && r.data ? r.data.items : [];
      return items.slice(-(limit || 60));
    }
    clearHistory() {
      const r = this.registry.invoke('agent', 'mutate', { action: 'clear', payload: {} }, { actor: 'system' });
      return E.isOk(r);
    }

    // ---------- 意图 ----------
    _fromLLM(j, fallback, message) {
      const mod = j.moduleId ? this.registry.get(j.moduleId) : null;
      if (j.kind === 'query' && !mod) return null;
      if (j.kind === 'mutate' && (!mod || !j.payload || typeof j.payload !== 'object')) return null;
      const base = Object.assign({}, fallback, {
        kind: j.kind, moduleId: mod ? mod.id : null, action: j.kind === 'mutate' ? 'create' : null,
        params: (j.params && typeof j.params === 'object') ? j.params : {},
        payload: (j.payload && typeof j.payload === 'object') ? j.payload : null,
        answerStyle: j.answerStyle || fallback.answerStyle || 'generic',
        confidence: U.num(j.confidence, 0.7), explain: U.str(j.explain) || '由模型解析意图',
        source: 'llm', text: message,
      });
      if (!base.params.limit) base.params.limit = 50;
      return base;
    }

    async _resolveIntent(message, useLLM) {
      const local = this.intentEngine.parse(message);
      if (useLLM === false || !this.llm.isConfigured()) return local;
      try {
        const j = await this.llm.parseIntent(message, this.datalayer.describe());
        const fromLLM = j ? this._fromLLM(j, local, message) : null;
        if (fromLLM) {
          // 模型没给时间范围时，沿用离线引擎解析出的中文时间词
          if (!fromLLM.params.from && local.period) {
            fromLLM.params.from = local.period.from;
            fromLLM.params.to = local.period.to;
          }
          fromLLM.period = local.period;
          return fromLLM;
        }
      } catch (err) { console.warn('[agent] LLM 意图解析失败，回退离线引擎：', err && err.message); }
      return local;
    }

    // ---------- 回复渲染 ----------
    _answer(intent, result) {
      const mod = intent.moduleId ? this.registry.get(intent.moduleId) : null;
      const label = intent.period ? intent.period.label : '全部时间';
      const items = (result && result.data && result.data.items) || [];
      const total = (result && result.data && result.data.total) || 0;
      const stats = (result && result.data && result.data.stats) || null;
      const periodWord = label === '全部时间' ? '' : label;
      const citation = mod ? [{ moduleId: mod.id, moduleName: mod.metadata.name, count: total }] : [];
      let reply = '';

      if (intent.answerStyle === 'spend' || intent.answerStyle === 'income') {
        const isIncome = intent.answerStyle === 'income';
        const sum = (result && result.data && typeof result.data.aggregate === 'number')
          ? result.data.aggregate : items.reduce((n, r) => n + U.num(r.amount), 0);
        if (!total) reply = `${periodWord || '这段时间'}还没有记到${isIncome ? '收入' : '支出'}哦。`;
        else {
          const cats = (stats ? stats.categories : []).filter((c) => (isIncome ? c.income : c.expense) > 0)
            .sort((a, b) => (isIncome ? b.income - a.income : b.expense - a.expense)).slice(0, 3)
            .map((c) => `${c.label} ${U.fmtMoney(isIncome ? c.income : c.expense)}`).join('、');
          reply = `${periodWord || '这段时间'}${isIncome ? '一共进账' : '一共花了'} ${U.fmtMoney(sum)}，共 ${total} 笔${cats ? `，主要是${cats}` : ''}。`;
        }
      } else if (intent.answerStyle === 'life-where') {
        const places = items.filter((r) => U.str(r.location));
        if (!places.length) reply = `${periodWord || '这段时间'}的记录里没写到地点。要不要我帮你补一条？`;
        else reply = `${periodWord || '这段时间'}去过 ${U.unique(places.map((r) => r.location)).join('、')}。${places.slice(0, 3).map((r) => `「${r.title}」在${r.location}`).join('；')}。`;
      } else if (intent.answerStyle === 'life-what') {
        if (!total) reply = `${periodWord || '这段时间'}还没有记录琐事。`;
        else reply = `${periodWord || '这段时间'}记录了 ${total} 件事：` + items.slice(0, 5).map((r) => `「${r.title}」${r.location ? `（${r.location}）` : ''}`).join('、') + (total > 5 ? ` 等` : '') + '。';
      } else if (intent.answerStyle === 'nav-describe') {
        if (!items.length) reply = `导航里没有找到相关网址。要我把它收录进网站导航吗？`;
        else {
          const r = items[0];
          reply = `「${r.name}」是用来${U.str(r.description)}的，地址是 ${r.url}。${items.length > 1 ? `另外还找到 ${items.length - 1} 条相近记录。` : ''}`;
        }
      } else if (intent.answerStyle === 'nav-list') {
        reply = total ? `导航里共有 ${total} 个网址：` + items.slice(0, 8).map((r) => r.name).join('、') + (total > 8 ? ' 等' : '') + '。'
          : '网站导航还是空的，说一句「把某网站收入导航」我就能帮你收。';
      } else {
        reply = total
          ? `在「${mod ? mod.metadata.name : '工作台'}」里查到 ${total} 条记录` + (items.length ? `，例如 ${items.slice(0, 3).map((r) => U.str(r[mod ? mod.schema.primary : 'id'] || r.id)).join('、')}` : '') + '。'
          : `在「${mod ? mod.metadata.name : '工作台'}」里没有查到${periodWord ? periodWord + '的' : ''}记录。`;
      }
      return { reply, citations: citation, count: total, stats };
    }

    _overview(params) {
      const r = this.datalayer.queryMany({ params: { limit: 100, from: params.from, to: params.to } });
      if (!E.isOk(r)) return { reply: '工作台数据暂时读不出来。', citations: [] };
      const parts = [], citations = [];
      for (const [id, res] of Object.entries(r.data.results)) {
        if (!E.isOk(res) || !res.data) continue;
        const mod = this.registry.get(id);
        const n = res.data.total || 0;
        parts.push(`${mod ? mod.metadata.name : id} ${n} 条`);
        if (n) citations.push({ moduleId: id, moduleName: mod ? mod.metadata.name : id, count: n });
      }
      return { reply: parts.length ? `工作台现在有：${parts.join('，')}。想细看哪一块直接说就行。` : '工作台里还没有数据。', citations };
    }

    // ---------- 变更预览 ----------
    _buildPreview(kind, intent, extra) {
      const token = U.uid('cfm');
      let changes = [], moduleId = intent.moduleId, moduleName = '', action = intent.action;
      if (kind === 'mutate') {
        const mod = this.registry.get(moduleId);
        moduleName = mod ? mod.metadata.name : moduleId;
        const payload = intent.payload || {};
        const schema = mod ? mod.schema : null;
        const known = new Set();
        if (schema) {
          for (const f of schema.fields) {
            known.add(f.key);
            changes.push({ key: f.key, label: f.label, value: payload[f.key], type: f.type, options: f.options, required: f.required });
          }
        } else for (const [k, v] of Object.entries(payload)) changes.push({ key: k, label: k, value: v, type: 'text', options: [], required: false });
        for (const [k, v] of Object.entries(payload)) if (!known.has(k)) changes.push({ key: k, label: k, value: v, type: 'text', options: [], required: false });
      } else {
        const built = (extra && extra.built) || this.generator.preview(intent.target || intent.text, Date.now());
        moduleId = built.moduleId; moduleName = built.name; action = 'create-module';
        changes = built.fields.map((f) => ({ key: f.key, label: f.label, value: `[${f.type}]`, type: f.type, options: [], required: f.required, readonly: true }));
      }
      const preview = {
        token, kind, moduleId, moduleName, action,
        title: kind === 'create-module' ? '创建新模块' : `向「${moduleName}」新增记录`,
        summary: kind === 'create-module'
          ? (extra && extra.explanation) || '将生成 schema 与统一接口骨架，并注册到工作台'
          : '确认后才会写入，未确认前不会对数据产生任何改动',
        changes, payload: kind === 'mutate' ? U.clone(intent.payload || {}) : null,
        warnings: U.clone(intent.warnings || []),
        explain: intent.explain, expiresAt: Date.now() + this.PENDING_TTL,
      };
      this.pending.set(token, {
        kind, moduleId, action, payload: U.clone(intent.payload || {}),
        text: intent.text, target: intent.target || intent.text, createdAt: Date.now(),
      });
      return preview;
    }

    // ---------- 主入口 ----------
    async chat(options) {
      const o = options || {};
      const message = U.str(o.message);
      if (!message) return { reply: '说点什么吧，我听着呢。', intent: null };
      this._writeMessage('user', message, '');
      const intent = await this._resolveIntent(message, o.useLLM);
      let out = {
        reply: '', intent: { kind: intent.kind, moduleId: intent.moduleId, action: intent.action, explain: intent.explain, source: intent.source, confidence: intent.confidence },
        preview: null, needsConfirm: false, suggestCreate: false, citations: [], model: this.llm.describe(),
      };

      try {
        if (intent.kind === 'smalltalk') {
          out.reply = intent.reply;
        } else if (intent.kind === 'query') {
          const r = this.datalayer.query({ moduleId: intent.moduleId, params: intent.params, context: { actor: 'agent' } });
          if (!E.isOk(r)) out.reply = `查询没成功：${r.error.message}`;
          else Object.assign(out, this._answer(intent, r));
        } else if (intent.kind === 'overview') {
          Object.assign(out, this._overview(intent.params || {}));
        } else if (intent.kind === 'mutate') {
          out.preview = this._buildPreview('mutate', intent);
          out.needsConfirm = true;
          out.reply = `好的，我先列一下要写入的内容，你确认后我再动手。`;
        } else if (intent.kind === 'create-module') {
          const built = this.generator.preview(intent.target || message, Date.now());
          out.preview = this._buildPreview('create-module', intent, { built, explanation: built.explanation });
          out.needsConfirm = true;
          out.reply = `可以，我按你说的搭一个新模块：${built.explanation}`;
        } else {
          out.reply = intent.reply || E.MESSAGES.AGENT_NO_MODULE;
          out.suggestCreate = true;
          out.suggestedText = message;
        }
      } catch (err) {
        out.reply = `刚才这一步出了点问题：${err && err.message ? err.message : String(err)}。可以换个说法再试一次。`;
      }
      this._writeMessage('assistant', out.reply, intent.kind);
      return out;
    }

    /** 用户确认变更预览后才真正执行 */
    async confirm(options) {
      const o = options || {};
      const item = this.pending.get(o.token);
      if (!item) return { ok: false, reply: E.MESSAGES.CONFIRM_EXPIRED };
      if (Date.now() - item.createdAt > this.PENDING_TTL) { this.pending.delete(o.token); return { ok: false, reply: E.MESSAGES.CONFIRM_EXPIRED }; }
      this.pending.delete(o.token);
      try {
        if (item.kind === 'create-module') {
          const r = this.generator.generate(item.target || item.text);
          if (!E.isOk(r)) return { ok: false, reply: `模块没建成：${r.error.message}` };
          const reply = `模块「${r.data.definition.metadata.name}」已经建好并出现在左侧栏了，现在就能用它记数据、也能直接问我。`;
          this._writeMessage('assistant', reply, 'create-module');
          return { ok: true, reply, moduleAdded: r.data.module };
        }
        const payload = (o.payload && typeof o.payload === 'object') ? o.payload : item.payload;
        const r = this.datalayer.mutate({
          moduleId: item.moduleId, action: item.action, payload,
          context: { actor: 'agent', confirmed: true },
        });
        if (!E.isOk(r)) return { ok: false, reply: `没能写入：${r.error.message}` };
        const mod = this.registry.get(item.moduleId);
        const primary = mod ? mod.schema.primary : 'id';
        const name = U.str((r.data || {})[primary] || r.data.id || '新记录');
        const reply = `已经记好了：${mod ? mod.metadata.name : item.moduleId}里新增了「${name}」。`;
        this._writeMessage('assistant', reply, 'mutate');
        return { ok: true, reply, data: r.data };
      } catch (err) {
        return { ok: false, reply: `执行失败：${err && err.message ? err.message : String(err)}` };
      }
    }

    cancel(token) { this.pending.delete(token); return { ok: true }; }
  }

  NS.Agent = { AgentService };
  if (typeof module === 'object' && module.exports) module.exports = NS.Agent;
})(typeof globalThis !== 'undefined' ? globalThis : this);
