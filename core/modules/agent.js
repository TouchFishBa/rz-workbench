'use strict';
/* ============================================================
 * AgentService · 工作台的「大脑编排层」
 *
 * 模型本身就是大脑：它收到 system prompt + 工具清单后，自己决定
 * 调用哪些工具、查哪个模块、如何组织回复。AgentLoop 负责
 *  模型 → 工具调用 → 执行 → 结果回填 → 模型 … 直到给出最终答复。
 * 换任何模型（外部 API / 本地部署）都不影响这段编排与工具层。
 *
 * 安全边界不变：
 *  - 读工具经 UnifiedDataLayer，actor=agent
 *  - 写工具只产出变更提案，必须用户确认后由 confirm() 执行
 *  - 未配置模型 / 调用失败 → 明确降级为「离线指令模式」，不伪装成 AI
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage, T = NS.Tools;

  function systemPrompt(registry, now, identity, addendum) {
    const name = identity && identity.name ? identity.name : '小秘';
    const today = U.startOfDay(now);
    const d = new Date(now);
    const p2 = (n) => (n < 10 ? '0' + n : String(n));
    const tz = -d.getTimezoneOffset() / 60;
    const tzLabel = 'UTC' + (tz >= 0 ? '+' : '') + tz;
    const localNow = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    return [
      '你是这个个人工作台的大脑，也就是用户的私人秘书助理。工作台里的数据是真实的，你必须通过工具读取，绝不凭空编造记录、金额或网址。',
      `用户给你起的名字是「${name}」，被问到名字时请用这个名字自称；不要另取名字。`,
      '',
      '工作原则：',
      '1. 先调用 list_modules 了解当前有哪些模块；构造查询或写入数据前用 get_schema 确认字段。',
      '2. 查询类问题用 query_module 或 search_workbench；拿到结果后直接给自然、口语化的简体中文结论，不要输出 JSON、字段名或工具名。同一个查询最多重复 2 次，然后就必须总结。',
      '3. 涉及金额时统一用 ¥ 并保留两位小数；所有时间一律写成【本机本地时间】的毫秒时间戳，绝不要用 UTC 的 ISO 字符串。',
      '4. 用户要「记一笔」「记一下开会」「帮我记一条待办」「把某网站收入导航」时用 propose_write，向【已经存在】的模块新增一条记录。系统会给变更预览，确认后才写入；此时不要说「已经记好了」。',
      '5. 用户说「加一个 / 新建 / 创建 / 生成 / 做一个 … 模块（清单 / 看板 / 台账）」时，必须调用 propose_module 建新模块。哪怕描述里举了「明天9点开会」这类例子，那也只是说明模块用途，绝不是让你现在记一条记录。禁止用 propose_write 往「生活琐事日志」里塞一条「待办事项」来冒充建模块。',
      '6. 用户说「状态新增一个 X」「加个状态叫 X」「状态不能写死」时，用 propose_module_schema 修改自定义模块的状态枚举。状态不是写死的，不要回答「目前只支持三种」。',
      '7. 优先级由你根据事项内容自行判断：默认「中」；只有用户明确说「很急 / 紧急 / 着急 / 重要 / 优先级很高」才给「高」。不要反问用户「高中低你自己决定」，也不要填枚举之外的值。',
      '8. 用户说「N 点提醒我」「明天早上9点开会」这类带具体时间的事项时，把换算后的本地时间戳同时写进 remindAt（提醒时间）与 dueAt（截止日期）。工作台到点会自动弹窗提醒，回复时可以明确告诉用户「到点会弹窗提醒你」。没有具体时间的待办不要编造时间。',
      '9. 工作台能力类问题（有没有提醒、能不能改状态、模块是干什么的）依据本说明直接回答，不必反复查数据。',
      '10. 回答简洁、像真人助理；查不到就如实说没查到，并可以建议用户补录。',
      '11. 若你的接口无法使用原生工具调用，就只输出一行 JSON 来调用工具，例如 {"tool":"query_module","arguments":{"module_id":"ledger","params":{}}}，不要夹带解释文字。',
      '12. 绝对不能凭空编造金额、记录或网址；没有通过工具查到数据，就明确说没查到，不要猜测数字。',
      '',
      '时间基准（下面所有时间戳都是本机本地毫秒，不是 UTC）：',
      `本机当前时间：${localNow}（时区 ${tzLabel}）`,
      `今天 00:00 = ${today}；明天 00:00 = ${today + U.DAY}；后天 00:00 = ${today + 2 * U.DAY}`,
      '换算示例：「明天早上9点」= 明天 00:00 + 9 小时；「后天10点」= 后天 00:00 + 10 小时；「下午3点」= 当天 00:00 + 15 小时。切勿把 UTC 的 09:00 当成本地 9 点（那会显示成 17:00）。',
      '',
      '当前已启用模块（由工作台注册中心实时生成）：',
      T.moduleSummary(registry),
      addendum || '',
    ].join('\n');
  }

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
      // 旧版只存单份 agent_config、没有预设文件：首次启动迁移成一份可切换配置。
      // 只在「文件根本不存在」时迁移——用户主动删空配置后不能被自动加回来。
      const legacy = St.readJson(this.adapter, 'agent_profiles', null);
      if (this.llm.isConfigured() && (!legacy || !Array.isArray(legacy.list))) {
        this._migrateLegacyConfig();
      }
    }

    // ---------- 助理身份：名字与头像 ----------
    identity() {
      const v = St.readJson(this.adapter, 'agent_identity', null);
      const pic = v && typeof v.avatarData === 'string' && /^data:image\//.test(v.avatarData) ? v.avatarData.slice(0, 300000) : '';
      return {
        name: U.str(v && v.name, 24) || '小秘',
        avatar: U.str(v && v.avatar, 8) || '秘',
        avatarColor: U.str(v && v.avatarColor, 20) || 'c1',
        avatarData: pic,
      };
    }
    setIdentity(patch) {
      const p = patch || {};
      const cur = this.identity();
      const next = {
        name: p.name === undefined ? cur.name : (U.str(p.name, 24) || cur.name),
        avatar: p.avatar === undefined ? cur.avatar : (U.str(p.avatar, 8) || cur.avatar),
        avatarColor: p.avatarColor === undefined ? cur.avatarColor : (U.str(p.avatarColor, 20) || cur.avatarColor),
        avatarData: p.avatarData === undefined ? cur.avatarData
          : (typeof p.avatarData === 'string' && /^data:image\//.test(p.avatarData) ? p.avatarData.slice(0, 300000) : ''),
      };
      St.writeJson(this.adapter, 'agent_identity', next);
      return next;
    }
    /** 写入权限：confirm=变更预览需确认（默认）；auto=模型写入不经用户审批 */
    writeMode() {
      const v = St.readJson(this.adapter, 'agent_write_mode', null);
      return v && v.mode === 'auto' ? 'auto' : 'confirm';
    }
    setWriteMode(mode) {
      const m = mode === 'auto' ? 'auto' : 'confirm';
      St.writeJson(this.adapter, 'agent_write_mode', { mode: m });
      return m;
    }
    /**
     * 对话里起名：「你叫小爱同学」「以后叫你阿秘」「改名叫小台」
     * 「你名字改成小爱同学」「把名字改成 X」「名字设为 X」也必须命中 —— 旧正则要求「把」字
     * 或「改名」连写，用户那句「你名字改成小爱同学」一个都不沾，模型便只能嘴上答应、实际没写盘。
     */
    _detectRename(message) {
      const s = U.str(message);
      if (/(叫什么|啥名字|名字是|叫什么名|什么名字|名字吗)/.test(s)) return null; // 问名字不是改名
      // 明确提到模块/页面/字段的是「给模块改名」，交给 rename_module 工具，别抢过来改助理名
      if (/(模块|页面|栏目|字段|按钮|标签页)/.test(s) && !/(助理|你的名字|你名字)/.test(s)) return null;
      const m = s.match(/(?:你(?:以后)?(?:就)?叫|叫你|给你(?:起|取)(?:个)?名(?:字)?(?:叫)?|(?:把|将)?(?:你的?|助理的?)?名字(?:是|改|设|换|取|起)?(?:成|为|叫|作)|(?:把|将)?(?:你|助理)(?:的名字)?(?:改|设|换)(?:成|为|叫)|改名(?:叫|为|成)?|以后(?:就)?叫)\s*([^\s，。！？,.!?、]{1,12})/);
      if (!m) return null;
      const name = m[1].replace(/^(你|做|为|叫|是|个|了|的)+/, '').trim();
      if (!name || /^(什么|啥|吗|呢|吧|啊|多少|名字|模块|页面)/.test(name)) return null;
      return name;
    }

    // ---------- 配置 / 大脑状态 ----------
    getConfig() {
      return {
        config: this.llm.getConfig(true), describe: this.llm.describe(),
        providers: NS.LLM.LLMClient.providers(),
        tools: this.tools().map((t) => ({ name: t.name, description: t.description })),
      };
    }
    setConfig(patch) {
      const cfg = this.llm.setConfig(patch || {});
      const full = this.llm.getConfig(false);
      St.writeJson(this.adapter, 'agent_config', full);
      // 配置变了，旧的连通性结果立刻作废，避免换模型后 30 秒内还显示上一个模型的状态
      this._lastBrainTest = null;
      // 只改「当前生效的大脑」和 agent_config，绝不隐式增删配置列表。
      // 旧版在这里按 provider:model 把当前配置 upsert 进列表：编辑 / 测试连接 /
      // 切换配置都会算出新 id 追加一份，删除后又会被写回来。列表必须由显式操作维护。
      return {
        config: cfg, describe: this.llm.describe(),
        providers: NS.LLM.LLMClient.providers(),
        tools: this.tools().map((t) => ({ name: t.name, description: t.description })),
      };
    }

    // ---------- 模型配置列表：唯一真相，增删改动全部是显式操作 ----------
    _stableId() { return 'custom_' + U.uid('p'); }

    /**
     * 读取列表并做一次性规范化（结果写回，之后幂等）：
     *  - 旧版 id 由 provider:model 派生，改模型后 id 与内容不符 → 换成稳定 id
     *  - 旧版自动登记的派生 id 重复项 → 清理（显式保存的配置不动）
     *  - active 指向已删除项 → 收敛到第一份
     */
    _profiles() {
      const raw = St.readJson(this.adapter, 'agent_profiles', null);
      const base = raw && Array.isArray(raw.list) ? raw : { active: null, list: [] };
      let changed = !raw || !Array.isArray(raw.list);
      let activeId = base.active || null;
      const valid = base.list.filter((x) => x && typeof x === 'object' && x.config && typeof x.config === 'object');
      if (valid.length !== base.list.length) changed = true;
      const sigOf = (cfg) => JSON.stringify([
        U.str(cfg.provider), U.str(cfg.baseUrl), U.str(cfg.serviceUrl), U.str(cfg.model),
        U.str(cfg.apiKey), U.str(cfg.localModelPath), cfg.temperature, cfg.maxTokens,
        cfg.maxToolRounds, cfg.timeoutMs,
      ]);
      // 只清理旧版「按 provider:model 派生 id」自动登记的重复项；
      // 用户显式保存（custom_ 稳定 id）的配置一律保留，哪怕参数完全相同。
      const isStable = (x) => /^custom_/.test(U.str(x.id));
      const stable = valid.filter(isStable), computed = valid.filter((x) => !isStable(x));
      const stableSigs = new Set(stable.map((x) => sigOf(x.config)));
      // 若当前启用的旧派生项与用户显式保存的那份重复，把 active 指到显式保存项
      const activeItem = valid.find((x) => U.str(x.id) === activeId);
      if (activeItem && !isStable(activeItem) && stableSigs.has(sigOf(activeItem.config))) {
        const match = stable.find((x) => sigOf(x.config) === sigOf(activeItem.config));
        if (match) activeId = U.str(match.id);
      }
      const keepComputed = new Map();
      computed.forEach((item, i) => {
        const s = sigOf(item.config);
        if (stableSigs.has(s)) return;
        if (!keepComputed.has(s)) keepComputed.set(s, i);
        else if (activeId && U.str(item.id) === activeId) keepComputed.set(s, i);
      });
      const keep = new Set(stable.map((x) => valid.indexOf(x)));
      computed.forEach((item, i) => {
        if (keepComputed.get(sigOf(item.config)) === i) keep.add(valid.indexOf(item));
      });
      const idMap = new Map(), seenId = new Set(), list = [];
      valid.forEach((item, i) => {
        if (!keep.has(i)) { changed = true; return; }
        const cfg = item.config;
        let id = U.str(item.id, 80);
        let name = U.str(item.name, 30);
        const derived = /^[a-z]+:(.*)$/.exec(id);
        if (derived) {
          // 自动生成的名字随模型一起更新，避免「改了模型名，卡片还叫旧名」
          if (name === derived[1] && U.str(cfg.model)) name = U.str(cfg.model, 30);
          const nextId = this._stableId();
          if (id) idMap.set(id, nextId);
          id = nextId;
          changed = true;
        }
        if (!id || seenId.has(id)) { id = this._stableId(); changed = true; }
        seenId.add(id);
        list.push({
          id, name: name || U.str(cfg.model, 30) || '未命名配置',
          config: U.clone(cfg), savedAt: item.savedAt || Date.now(),
          endpoint: U.str(item.endpoint) || (NS.LLM.resolveEndpoint(cfg.provider, cfg.baseUrl, cfg.serviceUrl) || '离线指令模式'),
        });
      });
      let active = activeId && idMap.has(activeId) ? idMap.get(activeId) : activeId;
      if (active && !list.some((x) => x.id === active)) { active = list.length ? list[0].id : null; changed = true; }
      const data = { active, list };
      if (changed) St.writeJson(this.adapter, 'agent_profiles', data);
      return data;
    }
    _migrateLegacyConfig() {
      const full = this.llm.getConfig(false);
      const id = this._stableId();
      St.writeJson(this.adapter, 'agent_profiles', {
        active: id,
        list: [{
          id, name: U.str(full.model, 30) || (full.provider === 'ollama' ? 'Ollama 本地模型' : '本地模型'),
          config: U.clone(full), savedAt: Date.now(),
          endpoint: this.llm._endpoint().url || '离线指令模式',
        }],
      });
    }
    profiles() {
      const p = this._profiles();
      const d = this.llm.describe();
      return {
        active: p.active,
        current: {
          id: '__current__', name: d.configured ? d.model : '离线指令模式',
          provider: d.provider, model: d.model, configured: d.configured,
        },
        list: p.list.map((x) => ({
          id: x.id, name: x.name, endpoint: U.str(x.endpoint) || '离线指令模式',
          provider: (x.config || {}).provider, model: (x.config || {}).model,
        })),
      };
    }
    /** 取单份可编辑配置；密钥掩码，避免把明文密钥送到渲染层 */
    getProfile(id) {
      const item = this._profiles().list.find((x) => x.id === id);
      if (!item) throw new Error('未找到这个配置');
      const cfg = Object.assign({}, item.config || {});
      if (cfg.apiKey) cfg.apiKey = cfg.apiKey.slice(0, 3) + '••••••' + cfg.apiKey.slice(-3);
      return {
        config: cfg,
        describe: { provider: cfg.provider, providerLabel: this.llm.describe().providerLabel, configured: true, model: cfg.model || 'local-model', toolCalling: true, maxToolRounds: cfg.maxToolRounds || 6 },
        providers: NS.LLM.LLMClient.providers(),
        tools: this.tools().map((t) => ({ name: t.name, description: t.description })),
      };
    }
    /** 编辑某份配置：原地更新这一份，绝不新增；保留未改动的密钥 */
    updateProfile(id, patch) {
      const p = this._profiles();
      const i = p.list.findIndex((x) => x.id === id);
      if (i < 0) throw new Error('未找到这个配置');
      const old = Object.assign({}, p.list[i].config || {});
      const next = Object.assign({}, old, patch || {});
      if (/••••••/.test(U.str(next.apiKey))) next.apiKey = old.apiKey;
      const label = U.str(next.model, 30) || (next.provider === 'ollama' ? 'Ollama 本地模型' : '本地模型');
      const oldLabel = U.str(old.model, 30) || (old.provider === 'ollama' ? 'Ollama 本地模型' : '本地模型');
      p.list[i].config = next;
      p.list[i].endpoint = NS.LLM.resolveEndpoint(next.provider, next.baseUrl, next.serviceUrl) || '离线指令模式';
      // 名称若来自自动生成，跟着模型名一起更新（用户自定义名称保持不变）
      if (!p.list[i].name || p.list[i].name === oldLabel || p.list[i].name === '未命名配置') p.list[i].name = label;
      p.list[i].savedAt = Date.now();
      St.writeJson(this.adapter, 'agent_profiles', p);
      // 正在使用的配置立即应用到大脑；setConfig 不会再往列表里追加任何东西
      if (p.active === id) this.setConfig(next);
      return this.profiles();
    }
    /** 把「当前生效的配置」另存为一份带名字的预设，方便保存多套地址/模型 */
    saveProfile(name, config) {
      // 传入 config 表示「新建一份并启用」，不再经过 setConfig 的按 provider:model upsert，
      // 因此即使地址与已有配置相同也不会被覆盖
      const full = config ? Object.assign({}, this.llm.getConfig(false), config) : this.llm.getConfig(false);
      if (config) this.setConfig(full);
      const p = this._profiles();
      const id = 'custom_' + U.uid('p');
      p.list.push({
        id, name: U.str(name, 30) || U.str(full.model) || '未命名配置',
        config: U.clone(full), savedAt: Date.now(),
        endpoint: NS.LLM.resolveEndpoint(full.provider, full.baseUrl, full.serviceUrl) || '离线指令模式',
      });
      p.active = id;
      St.writeJson(this.adapter, 'agent_profiles', p);
      return this.profiles();
    }
    removeProfile(id) {
      const p = this._profiles();
      const i = p.list.findIndex((x) => x.id === id);
      if (i < 0) throw new Error('未找到这个配置');
      const wasActive = p.active === id;
      p.list.splice(i, 1);
      p.active = wasActive ? (p.list.length ? p.list[0].id : null) : p.active;
      St.writeJson(this.adapter, 'agent_profiles', p);
      // 删掉正在使用的那份时，让实时大脑与新的 active 保持一致；
      // 否则 agent_config 还留着旧配置，下次切换又会被当成新配置写回来。
      if (wasActive) {
        const next = p.list.find((x) => x.id === p.active);
        this.setConfig(next ? (next.config || {}) : { provider: 'offline' });
      }
      return this.profiles();
    }
    switchProfile(id) {
      const p = this._profiles();
      if (id === '__offline__') {
        p.active = null;
        St.writeJson(this.adapter, 'agent_profiles', p);
        return this.setConfig({ provider: 'offline' });
      }
      const item = p.list.find((x) => x.id === id);
      if (!item) throw new Error('未找到这个模型预设');
      const res = this.setConfig(item.config || {});
      const p2 = this._profiles();
      p2.active = id;
      St.writeJson(this.adapter, 'agent_profiles', p2);
      return res;
    }
    /** 测试一份草稿配置：不写入当前大脑、不落盘、不产生新配置 */
    async testConfig(patch) {
      const draft = Object.assign({}, this.llm.getConfig(false), patch || {});
      return new NS.LLM.LLMClient(draft).testConnection();
    }
    brain() {
      const d = this.llm.describe();
      return Object.assign({}, d, {
        mode: d.configured ? 'model' : 'offline',
        toolCount: this.tools().length,
        moduleCount: this.registry.digest().length,
      });
    }
    tools() {
      const base = T.definitions(this.registry);
      return NS.AgentOps ? base.concat(NS.AgentOps.definitions()) : base;
    }
    /** 模块宇宙的能力与边界说明，每轮请求动态生成 */
    _promptAddendum() {
      return NS.AgentOps ? NS.AgentOps.promptAddendum({
        universe: this.universe, permission: this.permission, audit: this.audit,
      }) : '';
    }
    _configKey() {
      const c = this.llm.getConfig(false);
      return JSON.stringify([c.provider, c.baseUrl, c.serviceUrl, c.model, c.apiKey,
        c.maxTokens, c.maxToolRounds, c.temperature, c.timeoutMs, c.localModelPath]);
    }
    /** 显式「测试连接」：真实发一次请求，并写入缓存供各页面共用 */
    async testBrain() {
      const r = await this.llm.testConnection();
      this._lastBrainTest = { key: this._configKey(), at: Date.now(), result: r };
      return r;
    }
    /**
     * 被动状态刷新：30 秒内同一份配置复用结果；并发调用共享同一个进行中的请求，
     * 避免设置页与输入框同时探测时各发一次 fetch（本地服务不通时会连弹多个失败）。
     */
    async brainStatus() {
      const key = this._configKey();
      const last = this._lastBrainTest;
      if (last && last.key === key && Date.now() - last.at < 30000) return last.result;
      if (this._brainProbe) return this._brainProbe;
      this._brainProbe = this.testBrain().finally(() => { this._brainProbe = null; });
      return this._brainProbe;
    }

    // ---------- 对话历史 ----------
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
    _historyMessages(history) {
      const list = Array.isArray(history) ? history.slice(-10) : [];
      return list.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && U.str(m.content))
        .map((m) => ({ role: m.role, content: U.str(m.content, 2000) }));
    }
    /** 只接受压缩后的 dataURL 图片，限制数量与体积，避免把大 base64 塞进请求 / 历史 */
    _normalizeImages(list) {
      const arr = Array.isArray(list) ? list : [];
      return arr.filter((x) => typeof x === 'string'
        && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(x) && x.length <= 4_000_000).slice(0, 4);
    }

    // ---------- 主入口：模型驱动的多轮工具循环 ----------
    async chat(options) {
      const o = options || {};
      const message = U.str(o.message);
      const images = this._normalizeImages(o.images);
      if (!message && !images.length) return { reply: '想问什么直接说就行。', intent: null, brain: this.brain(), mode: this.brain().mode };
      // 对话历史只落文本；图片仅在本轮请求里传给模型，避免 base64 撑爆数据文件
      this._writeMessage('user', message || '[图片]', '');

      const brain = this.brain();
      const out = {
        reply: '', intent: null, preview: null, needsConfirm: false, suggestCreate: false,
        citations: [], brain, mode: brain.mode, toolTrace: [], rounds: 0, fallback: null, notice: null, toolWarning: null,
        identityUpdated: null, autoApplied: null, autoAppliedCount: null,
      };

      // 对话里直接起名，不依赖模型是否支持工具调用
      const rename = this._detectRename(message);
      if (rename) out.identityUpdated = this.setIdentity({ name: rename });

      if (!this.llm.isConfigured() || o.useLLM === false) {
        const r = this._offlineChat(message, out, o.useLLM === false);
        if (rename) {
          r.reply = `好的，以后就叫我「${rename}」。`;
          r.suggestCreate = false;
          r.preview = null;
          r.needsConfirm = false;
        } else {
          await this._autoApplyIfNeeded(r);
        }
        this._writeMessage('assistant', r.reply, 'offline');
        return r;
      }

      const tools = this.tools();
      const userMessage = { role: 'user', content: message };
      if (images.length) userMessage.images = images;
      const messages = this._historyMessages(o.history).concat([userMessage]);
      const maxRounds = Math.min(12, Math.max(1, U.num(this.llm.config.maxToolRounds, 6)));
      let reply = '', proposals = [], lastError = null, sawToolsIgnored = false;
      let lastCallSig = '', repeatCalls = 0;
      const tStart = Date.now();
      // 多轮工具循环里逐次累计真实 token 用量与模型耗时，供输入框展示
      const meter = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, modelMs: 0, generationMs: 0, source: null };

      for (let round = 0; round < maxRounds; round++) {
        out.rounds = round + 1;
        // 流式回调由传输层注入（同进程函数，不进 RPC payload）。带工具的一轮若转成
        // tool_calls，llm 层会自动停止推文本并回调 onToolCalls，前端把占位换成「正在查询…」。
        const r = await this.llm.chat({
          messages, tools, system: systemPrompt(this.registry, Date.now(), this.identity(), this._promptAddendum()),
          onDelta: o.onDelta, onToolCalls: o.onToolCalls, onReasoning: o.onReasoning, stream: o.stream,
        });
        if (!r.ok) { lastError = { code: r.code, reason: r.error }; break; }
        if (r.toolsIgnored) sawToolsIgnored = true;
        if (r.metrics) {
          const m = r.metrics;
          meter.calls += 1;
          meter.promptTokens += U.num(m.promptTokens, 0);
          meter.completionTokens += U.num(m.completionTokens, 0);
          meter.totalTokens += U.num(m.totalTokens, 0);
          meter.modelMs += U.num(m.elapsedMs, 0);
          meter.generationMs += U.num(m.generationMs, 0);
          meter.source = m.source || meter.source;
        }

        if (!r.toolCalls.length) { reply = r.text; break; }
        if (r.text) reply = r.text;
        // 连续三次用完全相同的参数查同一个模块 = 死循环，提前熔断去做收尾总结
        const sig = r.toolCalls.map((c) => c.name + ':' + JSON.stringify(c.arguments || {})).join('|');
        if (sig && sig === lastCallSig) repeatCalls += 1; else repeatCalls = 0;
        lastCallSig = sig;
        if (repeatCalls >= 2) break;
        messages.push({ role: 'assistant', content: r.text || '', toolCalls: r.toolCalls });

        for (const call of r.toolCalls) {
          const res = T.execute(call.name, call.arguments, {
            registry: this.registry, datalayer: this.datalayer, generator: this.generator,
            universe: this.universe, audit: this.audit, permission: this.permission,
            guard: this.guard, agent: this, actor: 'agent',
          });
          const payload = T.resultForModel(res, call.name);
          out.toolTrace.push({
            name: call.name, moduleId: (call.arguments || {}).module_id || null,
            ok: payload.ok,
            summary: payload.ok
              ? (res.data && res.data.__proposal ? '生成变更预览' : `返回 ${(res.data && res.data.total !== undefined) ? res.data.total + ' 条' : '数据'}`)
              : (payload.error && payload.error.message) || '失败',
          });
          if (call.name === 'query_module' && res.success && res.data) {
            const mod = this.registry.get((call.arguments || {}).module_id);
            out.citations.push({ moduleId: mod ? mod.id : null, moduleName: mod ? mod.metadata.name : '', count: res.data.total || 0 });
          }
          const data = res.success ? res.data : null;
          if (data && data.__proposal === 'write') proposals.push({ kind: 'write', data });
          else if (data && data.__proposal === 'module') proposals.push({ kind: 'module', data });
          else if (data && data.__proposal === 'schema') proposals.push({ kind: 'schema', data });
          messages.push({ role: 'tool', callId: call.id, name: call.name, content: JSON.stringify(payload).slice(0, 16000) });
        }
        if (proposals.length) break; // 写提案必须停下来（确认模式下预览，自动模式下逐条落库）
      }

      // 轮数耗尽 / 熔断却没拿到最终文本：去掉工具再问一次，让模型基于已查到的结果总结。
      // 本地小模型常每轮只返回 tool_calls、content 为空，以前会直接落进「没能组织出回答」。
      if (!reply && !lastError && !proposals.length && out.toolTrace.length) {
        try {
          const finalR = await this.llm.chat({
            messages: messages.concat([{ role: 'user', content: '请直接基于上面已经查到的信息，用简体中文给出结论；不要再调用任何工具，也不要输出 JSON。' }]),
            tools: [], system: systemPrompt(this.registry, Date.now(), this.identity(), this._promptAddendum()),
            onDelta: o.onDelta, onReasoning: o.onReasoning, stream: o.stream,
          });
          if (finalR.ok && U.str(finalR.text)) reply = U.str(finalR.text);
        } catch { /* 收尾失败仍走兜底文案 */ }
      }

      if (meter.calls) {
        const genMs = meter.generationMs > 0 ? meter.generationMs : meter.modelMs;
        out.metrics = {
          calls: meter.calls, rounds: out.rounds,
          promptTokens: meter.promptTokens, completionTokens: meter.completionTokens, totalTokens: meter.totalTokens,
          durationMs: Date.now() - tStart,
          generationMs: Math.round(genMs),
          tokensPerSecond: meter.completionTokens > 0 && genMs > 0
            ? Math.round(meter.completionTokens / (genMs / 1000) * 10) / 10 : 0,
          source: meter.source, model: brain.model, provider: brain.provider,
        };
      }

      // 模型能聊天却完全忽略工具：这类回复不能当作来自工作台的真实数据
      if (sawToolsIgnored && !out.toolTrace.length) {
        const probe = this.intentEngine.parse(message);
        if (['query', 'overview', 'mutate', 'create-module'].includes(probe.kind)) {
          out.toolWarning = '当前模型没有调用任何工作台工具，下面的回答不是来自你的真实数据；请更换支持工具调用（function calling）的指令模型。';
        }
      }

      if (lastError) {
        // 模型不可用：如实降级，不把规则模板伪装成 AI 回答；写入权限仍要生效
        const r = this._offlineChat(message, out, false);
        r.fallback = lastError;
        r.notice = `模型调用失败（${lastError.reason}），本次已降级为离线指令模式。`;
        await this._autoApplyIfNeeded(r);
        this._writeMessage('assistant', r.reply, 'fallback');
        return r;
      }

      if (proposals.length) {
        const pvs = proposals.map((p) => this._previewFromProposal(p, message));
        if (this.writeMode() === 'auto') {
          // 自动写入：一次回复里的多个提案逐条落库，不再弹确认卡
          let okCount = 0; const replies = [];
          for (const pv of pvs) {
            const done = await this.confirm({ token: pv.token, silent: true });
            if (done.ok) okCount += 1;
            if (done.reply) replies.push(done.reply);
          }
          out.autoApplied = okCount > 0;
          out.autoAppliedCount = okCount;
          reply = okCount > 1 ? `已经记好了 ${okCount} 条记录。`
            : (replies.join(' ') || (okCount ? '已经按你说的记好了。' : '写入没成功，可以再试一次。'));
        } else {
          const main = pvs[0];
          if (pvs.length > 1 && pvs.every((x) => x.kind === 'mutate')) {
            // 合并成一张多组预览卡，用户一次确认即可写入多笔
            main.batches = pvs.map((x, i) => ({ title: `第 ${i + 1} 笔`, changes: x.changes, payload: x.payload }));
            main.title = `向「${main.moduleName}」新增 ${pvs.length} 条记录`;
            const rec = this.pending.get(main.token);
            if (rec) rec.payloads = pvs.map((x) => U.clone(x.payload || {}));
            for (const x of pvs.slice(1)) this.pending.delete(x.token);
          }
          out.preview = main;
          out.needsConfirm = true;
        }
      }
      out.reply = reply || (proposals.length
        ? '我先把要写入的内容列出来，你确认后我再动手。'
        : out.toolTrace.length
          ? `我查了 ${out.toolTrace.length} 次工作台数据，但模型没能给出总结回答。可以直接说想看哪一条记录，或换用支持工具调用（function calling）的指令模型。`
          : '我刚才没能组织出回答，可以换个说法再问一次。');
      out.intent = {
        kind: proposals.length ? 'mutate' : 'query', source: 'model',
        moduleId: out.citations.length ? out.citations[0].moduleId : null,
        confidence: 1, explain: `模型自主调用了 ${out.toolTrace.length} 次工具`,
      };
      this._writeMessage('assistant', out.reply, out.intent.kind);
      return out;
    }

    /** 所有会产生变更预览的路径（模型提案 / 离线兜底 / 模型失败降级）统一应用写入权限 */
    async _autoApplyIfNeeded(out) {
      if (this.writeMode() !== 'auto' || !out.preview || !out.needsConfirm) return;
      const done = await this.confirm({ token: out.preview.token, silent: true });
      out.autoApplied = !!done.ok;
      out.autoAppliedCount = done.data && done.data.count ? done.data.count : (done.ok ? 1 : 0);
      out.reply = done.reply || (done.ok ? '已经按你说的记好了。' : '写入没成功，可以再试一次。');
      out.preview = null;
      out.needsConfirm = false;
      out.suggestCreate = false;
    }

    _previewFromProposal(proposal, message) {
      if (proposal.kind === 'write') {
        const d = proposal.data;
        return this._buildPreview('mutate', {
          moduleId: d.moduleId, action: 'create', payload: d.payload,
          warnings: d.warnings || [], explain: d.reason || '由 AI 大脑解析并提案', text: message,
        });
      }
      if (proposal.kind === 'schema') {
        const d = proposal.data;
        return this._buildPreview('modify-module', {
          moduleId: d.moduleId, text: message, warnings: d.warnings || [],
          explain: d.reason || '由 AI 大脑提案修改模块状态',
          fieldKey: d.fieldKey, fieldLabel: d.fieldLabel,
          addOptions: d.addOptions, options: d.options,
        });
      }
      const d = proposal.data;
      return this._buildPreview('create-module', {
        target: d.text, text: message, warnings: [], explain: '由 AI 大脑提案创建新模块',
      }, { built: d.built, explanation: d.built.explanation });
    }

    // ---------- 离线指令模式（未接入模型时的兜底，不是 AI 大脑） ----------
    _offlineChat(message, out, forced) {
      const intent = this.intentEngine.parse(message);
      Object.assign(out, {
        mode: 'offline',
        brain: this.brain(),
        notice: forced ? '已手动切换为离线指令模式。' : '当前未接入 AI 模型，使用离线指令模式（只能理解固定说法）。接入模型后才会由 AI 大脑驱动。',
        intent: { kind: intent.kind, moduleId: intent.moduleId, action: intent.action, source: 'offline', explain: intent.explain },
      });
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
        out.reply = '好的，我先列一下要写入的内容，你确认后我再动手。';
      } else if (intent.kind === 'create-module') {
        const built = this.generator.preview(intent.target || message, Date.now());
        out.preview = this._buildPreview('create-module', intent, { built, explanation: built.explanation });
        out.needsConfirm = true;
        out.reply = `可以，我按你说的搭一个新模块：${built.explanation}`;
      } else if (intent.kind === 'modify-schema') {
        const mod = this.registry.get(intent.moduleId);
        const field = mod ? mod.schema.fields.find((f) => f.key === intent.fieldKey) : null;
        const current = field ? field.options.map((o) => U.str(o.value !== undefined ? o.value : o)) : [];
        out.preview = this._buildPreview('modify-module', {
          moduleId: intent.moduleId, text: message, warnings: [],
          explain: intent.explain, fieldKey: intent.fieldKey,
          fieldLabel: field ? field.label : intent.fieldKey,
          addOptions: intent.addOptions, options: current.concat(intent.addOptions || []),
        });
        out.needsConfirm = true;
        out.reply = `可以，我把「${(intent.addOptions || []).join('、')}」加进${field ? field.label : '状态'}里，确认后生效。`;
      } else {
        out.reply = intent.reply || E.MESSAGES.AGENT_NO_MODULE;
        out.suggestCreate = true;
        out.suggestedText = message;
      }
      return out;
    }

    // ---------- 离线模式的回复渲染 ----------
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
        else reply = `${periodWord || '这段时间'}记录了 ${total} 件事：` + items.slice(0, 5).map((r) => `「${r.title}」${r.location ? `（${r.location}）` : ''}`).join('、') + (total > 5 ? ' 等' : '') + '。';
      } else if (intent.answerStyle === 'nav-describe') {
        if (!items.length) reply = '导航里没有找到相关网址。要我把它收录进网站导航吗？';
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

    // ---------- 变更预览与确认 ----------
    _buildPreview(kind, intent, extra) {
      const token = U.uid('cfm');
      let changes = [], batches = null, moduleId = intent.moduleId, moduleName = '', action = intent.action;
      const buildChanges = (payload) => {
        const out = [], known = new Set(), p = payload || {}, mod = this.registry.get(moduleId);
        if (mod) {
          for (const f of mod.schema.fields) {
            known.add(f.key);
            out.push({ key: f.key, label: f.label, value: p[f.key], type: f.type, options: f.options, required: f.required });
          }
        } else for (const [k, v] of Object.entries(p)) out.push({ key: k, label: k, value: v, type: 'text', options: [], required: false });
        for (const [k, v] of Object.entries(p)) if (!known.has(k)) out.push({ key: k, label: k, value: v, type: 'text', options: [], required: false });
        return out;
      };
      if (kind === 'mutate') {
        const mod = this.registry.get(moduleId);
        moduleName = mod ? mod.metadata.name : moduleId;
        const multi = Array.isArray(intent.payloads) && intent.payloads.length > 1 ? intent.payloads : null;
        if (multi) {
          batches = multi.map((p, i) => ({ title: `第 ${i + 1} 笔`, changes: buildChanges(p), payload: U.clone(p) }));
          changes = batches[0].changes;
        } else changes = buildChanges(intent.payload || {});
      } else if (kind === 'modify-module') {
        const mod = this.registry.get(moduleId);
        moduleName = mod ? mod.metadata.name : moduleId;
        action = 'modify-module';
        changes = [
          { key: '__field', label: `字段：${U.str(intent.fieldLabel || intent.fieldKey)}`, value: '枚举选项', type: 'text', options: [], required: false, readonly: true },
          { key: '__add', label: '新增状态', value: (intent.addOptions || []).join('、'), type: 'text', options: [], required: false, readonly: true },
          { key: '__all', label: '修改后全部状态', value: (intent.options || []).join(' / '), type: 'text', options: [], required: false, readonly: true },
        ];
      } else {
        const built = (extra && extra.built) || this.generator.preview(intent.target || intent.text, Date.now());
        moduleId = built.moduleId; moduleName = built.name; action = 'create-module';
        changes = built.fields.map((f) => ({ key: f.key, label: f.label, value: `[${f.type}]`, type: f.type, options: [], required: f.required, readonly: true }));
      }
      const preview = {
        token, kind, moduleId, moduleName, action,
        title: kind === 'create-module' ? '创建新模块'
          : kind === 'modify-module' ? `修改「${moduleName}」的状态选项`
            : `向「${moduleName}」新增 ${batches ? batches.length : 1} 条记录`,
        summary: kind === 'create-module'
          ? (extra && extra.explanation) || '将生成 schema 与统一接口骨架，并注册到工作台'
          : kind === 'modify-module' ? '只改字段定义，已有记录不会变动；状态列表与看板会同步多出这一列'
            : '确认后才会写入，未确认前不会对数据产生任何改动',
        changes, batches, payload: kind === 'mutate' ? U.clone(intent.payload || (batches ? batches[0].payload : {})) : null,
        warnings: U.clone(intent.warnings || []),
        explain: intent.explain, expiresAt: Date.now() + this.PENDING_TTL,
      };
      this.pending.set(token, {
        kind, moduleId, action, payload: U.clone(preview.payload || {}),
        payloads: batches ? batches.map((b) => U.clone(b.payload)) : null,
        text: intent.text, target: intent.target || intent.text, createdAt: Date.now(),
        fieldKey: intent.fieldKey || null,
        addOptions: U.clone(intent.addOptions || []),
        options: U.clone(intent.options || []),
      });
      return preview;
    }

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
          if (!o.silent) this._writeMessage('assistant', reply, 'create-module');
          return { ok: true, reply, moduleAdded: r.data.module };
        }
        // 扩展状态枚举：只改 schema，记录数据一行不动
        if (item.kind === 'modify-module') {
          const mod = this.registry.get(item.moduleId);
          if (!mod) return { ok: false, reply: '找不到要修改的模块' };
          const field = mod.schema.fields.find((f) => f.key === item.fieldKey);
          if (!field) return { ok: false, reply: `字段「${item.fieldKey}」不存在` };
          const current = field.options.map((o) => U.str(o.value !== undefined ? o.value : o));
          const next = U.unique(current.concat(item.addOptions || []));
          const patch = {
            fields: mod.schema.fields.map((f) => ({
              key: f.key, label: f.label, type: f.type, required: f.required, autoNow: f.autoNow,
              options: f.key === item.fieldKey ? next.map((v) => ({ value: v, label: v })) : U.clone(f.options || []),
              default: f.default, agentHint: f.agentHint, hint: f.hint, placeholder: f.placeholder,
            })),
          };
          const r = this.generator.modify(item.moduleId, patch);
          if (!E.isOk(r)) return { ok: false, reply: `状态没改成：${r.error.message}` };
          const reply = `「${mod.metadata.name}」的状态已经加上「${(item.addOptions || []).join('、')}」，现在是：${next.join(' / ')}。`;
          if (!o.silent) this._writeMessage('assistant', reply, 'modify-module');
          return { ok: true, reply, schemaUpdated: true };
        }
        // 一句话里多笔记录：批量写入，一次确认全部落库
        const list = Array.isArray(o.payloads) ? o.payloads : item.payloads;
        if (Array.isArray(list) && list.length > 1) {
          const mod = this.registry.get(item.moduleId);
          const primary = mod ? mod.schema.primary : 'id';
          let ok = 0; const names = [];
          for (const p of list) {
            const r = this.datalayer.mutate({
              moduleId: item.moduleId, action: item.action, payload: p,
              context: { actor: 'agent', confirmed: true },
            });
            if (E.isOk(r)) { ok += 1; names.push(U.str((r.data || {})[primary] || (r.data || {}).id || '新记录')); }
          }
          const reply = `已经记好了 ${ok} 条记录${names.length ? '：' + names.join('、') : ''}。`;
          if (!o.silent) this._writeMessage('assistant', reply, 'mutate');
          return { ok: ok > 0, reply, data: { count: ok } };
        }
        const payload = (o.payload && typeof o.payload === 'object') ? o.payload : item.payload;
        const r = this.datalayer.mutate({
          moduleId: item.moduleId, action: item.action, payload,
          context: { actor: 'agent', confirmed: true },
        });
        if (!E.isOk(r)) return { ok: false, reply: `没能写入：${r.error.message}` };
        const mod = this.registry.get(item.moduleId);
        const name = U.str((r.data || {})[mod ? mod.schema.primary : 'id'] || (r.data || {}).id || '新记录');
        const reply = `已经记好了：${mod ? mod.metadata.name : item.moduleId}里新增了「${name}」。`;
        if (!o.silent) this._writeMessage('assistant', reply, 'mutate');
        return { ok: true, reply, data: r.data };
      } catch (err) {
        return { ok: false, reply: `执行失败：${err && err.message ? err.message : String(err)}` };
      }
    }

    cancel(token) { this.pending.delete(token); return { ok: true }; }
  }

  NS.Agent = { AgentService, systemPrompt };
  if (typeof module === 'object' && module.exports) module.exports = NS.Agent;
})(typeof globalThis !== 'undefined' ? globalThis : this);
