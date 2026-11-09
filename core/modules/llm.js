'use strict';
/* ============================================================
 * LLMClient · 可插拔的「大脑」接入层
 *
 * AgentLoop 只说一种中立语言：
 *   messages: [{role:'user'|'assistant'|'tool', content,
 *               toolCalls?:[{id,name,arguments}], callId?, name?}]
 *   tools:    [{name, description, parameters}]
 *   → 返回 { ok, text, toolCalls:[{id,name,arguments}], usage }
 *
 * 本文件负责把它翻译成各模型协议并解码回来。因此换模型（外部 API
 * 或本地部署）只改配置，工作台的工具、权限、界面、Agent 循环完全不动。
 *   openai / lmstudio / llamacpp → OpenAI 兼容 tools(function calling)
 *   claude                       → Anthropic tool_use / tool_result
 *   ollama                       → /api/chat tools，兼容无工具模型 JSON 兜底
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;

  const PROVIDERS = [
    { value: 'offline', label: '未配置 · 离线指令模式' },
    { value: 'openai', label: 'OpenAI 兼容 API' },
    { value: 'claude', label: 'Claude API' },
    { value: 'ollama', label: 'Ollama（本地部署）' },
    { value: 'lmstudio', label: 'LM Studio（本地部署）' },
    { value: 'llamacpp', label: 'llama.cpp / 本地代理' },
  ];

  const DEFAULT = {
    provider: 'offline',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    temperature: 0.3,
    maxTokens: 1024,
    localModelPath: '',
    serviceUrl: 'http://127.0.0.1:11434',
    timeoutMs: 30000,
    maxToolRounds: 6,
  };

  function joinUrl(base, suffix) {
    const b = U.str(base).replace(/\/+$/, '');
    return b.endsWith(suffix) ? b : b + suffix;
  }
  /** OpenAI 兼容端点：自动补 /v1/chat/completions；本地服务常只填 host:port，旧逻辑会漏掉 /v1 */
  function openAIChatUrl(base) {
    const b = U.str(base).replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(b)) return b;
    if (/\/v1$/i.test(b)) return b + '/chat/completions';
    return b + '/v1/chat/completions';
  }
  function claudeUrl(base) {
    const b = U.str(base).replace(/\/+$/, '');
    return /\/v1\/messages$/i.test(b) ? b : b.replace(/\/v1$/, '') + '/v1/messages';
  }
  /**
   * 统一解析请求地址（前端实时预览也复用，避免两处逻辑漂移）。
   * LM Studio / llama.cpp 是「本地 OpenAI 兼容代理」，界面上填的是「本地服务地址」
   * serviceUrl，必须优先用它；旧逻辑只读 baseUrl，导致本地模型永远连到 OpenAI 默认地址。
   */
  function resolveEndpoint(provider, baseUrl, serviceUrl) {
    if (provider === 'offline') return '';
    if (provider === 'ollama') return joinUrl(serviceUrl || DEFAULT.serviceUrl, '/api/chat');
    if (provider === 'claude') return claudeUrl(baseUrl || DEFAULT.baseUrl);
    const local = provider === 'lmstudio' || provider === 'llamacpp';
    const custom = U.str(serviceUrl);
    const base = local && custom && custom !== DEFAULT.serviceUrl
      ? custom : (U.str(baseUrl) || DEFAULT.baseUrl);
    return openAIChatUrl(base);
  }
  function parseJson(v, fallback) {
    if (v && typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return fallback; }
  }
  function uid() { return U.uid('tc'); }
  /** 不支持原生 tools 的模型：允许在正文里用 JSON 声明工具调用 */
  function textToolCalls(text) {
    if (!/^\s*\{/.test(U.str(text))) return [];
    const j = parseJson(text, null);
    if (!j || !(j.tool || j.tool_calls || j.name)) return [];
    const raw = j.tool_calls || [j.tool || j];
    return (Array.isArray(raw) ? raw : [raw])
      .map((x) => (typeof x === 'string' ? { name: x, arguments: j.arguments || j.input || j.parameters || {} } : x))
      .filter((x) => x && (x.name || x.tool))
      .map((x) => ({
        id: uid(), name: x.name || x.tool,
        arguments: x.arguments || x.input || x.parameters || j.arguments || {},
      }));
  }

  /**
   * 归一化三种协议的 token 用量。
   * Ollama / LM Studio / llama.cpp 本地推理会额外返回 eval_duration（纳秒），
   * 因此本地模型能算出「纯生成」的精确 tok/s；OpenAI / Claude 只有 usage，
   * 用本次请求耗时作分母（平均值），并在 source 里如实标注。
   */
  function modelUsage(kind, json) {
    const j = json || {};
    if (kind === 'ollama') {
      const prompt = U.num(j.prompt_eval_count, 0);
      const completion = U.num(j.eval_count, 0);
      return {
        promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
        generationMs: U.num(j.eval_duration, 0) / 1e6, source: 'ollama',
      };
    }
    const u = j.usage || {};
    const isClaude = kind === 'claude';
    const prompt = U.num(isClaude ? u.input_tokens : u.prompt_tokens, 0);
    const completion = U.num(isClaude ? u.output_tokens : u.completion_tokens, 0);
    return {
      promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
      generationMs: 0, source: isClaude ? 'claude' : 'openai',
    };
  }

  class LLMClient {
    constructor(config) { this.config = Object.assign({}, DEFAULT, config || {}); }

    static providers() { return U.clone(PROVIDERS); }
    getConfig(mask) {
      const c = U.clone(this.config);
      if (mask && c.apiKey) c.apiKey = c.apiKey.slice(0, 3) + '••••••' + c.apiKey.slice(-3);
      return c;
    }
    setConfig(patch) {
      const p = patch || {};
      for (const k of Object.keys(DEFAULT)) {
        if (!Object.prototype.hasOwnProperty.call(p, k)) continue;
        // 配置弹窗显示的是掩码密钥；用户没重新填写时保留原值，别把掩码写回去
        if (k === 'apiKey' && /••••••/.test(U.str(p[k]))) continue;
        if (k === 'temperature') this.config[k] = Math.min(2, Math.max(0, U.num(p[k], 0.3)));
        else if (['maxTokens', 'timeoutMs', 'maxToolRounds'].includes(k)) this.config[k] = Math.max(1, Math.round(U.num(p[k], DEFAULT[k])));
        else this.config[k] = U.str(p[k]);
      }
      return this.getConfig(true);
    }
    isConfigured() {
      const c = this.config;
      if (c.provider === 'offline') return false;
      if (c.provider === 'ollama') return !!U.str(c.serviceUrl) && !!U.str(c.model);
      if (c.provider === 'claude' || c.provider === 'openai') {
        return !!U.str(c.baseUrl) && !!U.str(c.apiKey) && !!U.str(c.model);
      }
      // LM Studio / llama.cpp：填过本地服务地址或接口地址即可，模型名可留空（用服务端已加载的模型）
      const changedLocal = U.str(c.serviceUrl) && U.str(c.serviceUrl) !== DEFAULT.serviceUrl;
      const changedBase = U.str(c.baseUrl) && U.str(c.baseUrl) !== DEFAULT.baseUrl;
      return !!(changedLocal || changedBase);
    }
    describe() {
      const c = this.config;
      const p = PROVIDERS.find((x) => x.value === c.provider) || PROVIDERS[0];
      return {
        provider: c.provider, providerLabel: p.label, configured: this.isConfigured(),
        model: U.str(c.model) || 'local-model', toolCalling: c.provider !== 'offline',
        maxToolRounds: c.maxToolRounds,
        toolSupport: this.toolSupport || 'unknown',
        endpoint: this._endpoint().url,
        localModelPath: U.str(c.localModelPath),
      };
    }

    // ---------- 协议编码 ----------
    _endpoint() {
      const c = this.config;
      const kind = c.provider === 'ollama' ? 'ollama' : c.provider === 'claude' ? 'claude' : 'openai';
      return { url: resolveEndpoint(c.provider, c.baseUrl, c.serviceUrl), kind };
    }
    encodeTools(tools) {
      const list = Array.isArray(tools) ? tools : [];
      if (this.config.provider === 'claude') {
        return list.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      }
      return list.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
    encodeMessages(messages, system) {
      const list = Array.isArray(messages) ? messages : [];
      const kind = this.config.provider === 'claude' ? 'claude' : this.config.provider === 'ollama' ? 'ollama' : 'openai';
      const out = kind === 'claude' ? [] : [{ role: 'system', content: U.str(system) }];
      for (const m of list) {
        const content = m.content === undefined || m.content === null ? '' : String(m.content);
        if (m.role === 'tool') {
          if (kind === 'claude') {
            const block = { type: 'tool_result', tool_use_id: m.callId || m.name, content };
            const last = out[out.length - 1];
            if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0] && last.content[0].type === 'tool_result') last.content.push(block);
            else out.push({ role: 'user', content: [block] });
          } else if (kind === 'ollama') {
            out.push({ role: 'tool', content, tool_name: m.name || m.callId });
          } else {
            out.push({ role: 'tool', tool_call_id: m.callId || m.name, content });
          }
        } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length) {
          const calls = m.toolCalls;
          if (kind === 'claude') {
            const blocks = [];
            if (content) blocks.push({ type: 'text', text: content });
            for (const c of calls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments || {} });
            out.push({ role: 'assistant', content: blocks });
          } else if (kind === 'ollama') {
            out.push({
              role: 'assistant', content,
              tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.arguments || {} } })),
            });
          } else {
            out.push({
              role: 'assistant', content: content || null,
              tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments || {}) } })),
            });
          }
        } else {
          const role = m.role === 'assistant' ? 'assistant' : 'user';
          const imgs = Array.isArray(m.images)
            ? m.images.filter((x) => typeof x === 'string' && /^data:image\//i.test(x)) : [];
          if (!imgs.length) { out.push({ role, content }); continue; }
          // 多模态消息：OpenAI 兼容用 image_url，Claude 用 base64 source，Ollama 用 images 数组
          if (kind === 'ollama') {
            out.push({ role, content, images: imgs.map((x) => x.replace(/^data:image\/[^;]+;base64,/i, '')) });
          } else if (kind === 'claude') {
            const blocks = [];
            if (content) blocks.push({ type: 'text', text: content });
            for (const url of imgs) {
              const hit = /^data:(image\/[a-z0-9+.-]+);base64,(.+)$/i.exec(url);
              if (hit) blocks.push({ type: 'image', source: { type: 'base64', media_type: hit[1], data: hit[2] } });
            }
            out.push({ role, content: blocks });
          } else {
            const parts = [];
            if (content) parts.push({ type: 'text', text: content });
            for (const url of imgs) parts.push({ type: 'image_url', image_url: { url } });
            out.push({ role, content: parts });
          }
        }
      }
      return out;
    }

    // ---------- 协议解码 ----------
    decode(json) {
      const kind = this.config.provider === 'claude' ? 'claude' : this.config.provider === 'ollama' ? 'ollama' : 'openai';
      let text = '', calls = [];
      if (kind === 'claude') {
        for (const b of (json.content || [])) {
          if (b.type === 'text') text += b.text || '';
          else if (b.type === 'tool_use') calls.push({ id: b.id || uid(), name: b.name, arguments: b.input || {} });
        }
      } else if (kind === 'ollama') {
        const msg = json.message || {};
        text = msg.content || json.response || '';
        for (const c of (msg.tool_calls || [])) {
          const fn = c.function || c;
          calls.push({ id: c.id || uid(), name: fn.name, arguments: parseJson(fn.arguments, {}) });
        }
        if (!calls.length) { const tc = textToolCalls(text); if (tc.length) { calls = tc; text = ''; } }
      } else {
        const msg = (json.choices && json.choices[0] && json.choices[0].message) || {};
        const raw = msg.content;
        text = Array.isArray(raw)
          ? raw.filter((b) => b && (b.type === 'text' || typeof b.text === 'string')).map((b) => b.text || '').join('')
          : (raw || '');
        for (const c of (msg.tool_calls || [])) {
          const fn = c.function || {};
          calls.push({ id: c.id || uid(), name: fn.name, arguments: parseJson(fn.arguments, {}) });
        }
        // 本地 OpenAI 兼容服务（如 llama.cpp Content-only 格式）会忽略 tools 字段，
        // 这里同样接受文本 JSON 工具协议，给能听指令的模型一条可用路径
        if (!calls.length) { const tc = textToolCalls(text); if (tc.length) { calls = tc; text = ''; } }
      }
      return { text: U.str(text), toolCalls: calls, usage: json.usage || null };
    }

    /** 大脑的统一入口：中立消息 + 工具定义 → 中立结果 */
    async chat(options) {
      const o = options || {};
      if (!this.isConfigured()) return { ok: false, code: 'LLM_NOT_CONFIGURED', error: NS.Errors.MESSAGES.LLM_NOT_CONFIGURED };
      if (typeof fetch !== 'function') return { ok: false, code: 'LLM_ERROR', error: '当前环境不支持 fetch' };
      const c = this.config, ep = this._endpoint(), tools = Array.isArray(o.tools) ? o.tools : [];
      const system = U.str(o.system);
      // 本地服务（llama.cpp / LM Studio）会用已加载的模型，model 字段可留空，补一个占位值即可
      const model = U.str(c.model) || 'local-model';
      let headers = { 'Content-Type': 'application/json' };
      let body;
      if (ep.kind === 'claude') {
        headers['x-api-key'] = c.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        if (typeof window !== 'undefined') headers['anthropic-dangerous-direct-browser-access'] = 'true';
        body = {
          model, max_tokens: c.maxTokens, temperature: c.temperature, system,
          messages: this.encodeMessages(o.messages, system),
          ...(tools.length ? { tools: this.encodeTools(tools) } : {}),
        };
      } else if (ep.kind === 'ollama') {
        body = {
          model, stream: false,
          messages: this.encodeMessages(o.messages, system),
          options: { temperature: c.temperature, num_predict: c.maxTokens },
          ...(tools.length ? { tools: this.encodeTools(tools) } : {}),
        };
      } else {
        if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`;
        body = {
          model, temperature: c.temperature, max_tokens: c.maxTokens, stream: false,
          messages: this.encodeMessages(o.messages, system),
          ...(tools.length ? { tools: this.encodeTools(tools), tool_choice: 'auto' } : {}),
        };
      }
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), c.timeoutMs) : null;
      const t0 = Date.now();
      try {
        const res = await fetch(ep.url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined });
        const raw = await res.text();
        if (!res.ok) return { ok: false, code: 'LLM_ERROR', endpoint: ep.url, error: `HTTP ${res.status}：${raw.slice(0, 200)}` };
        let json;
        try { json = JSON.parse(raw); } catch { return { ok: false, code: 'LLM_ERROR', error: '模型返回不是 JSON' }; }
        const decoded = this.decode(json);
        const usage = modelUsage(ep.kind, json);
        const elapsedMs = Math.max(1, Date.now() - t0);
        const generationMs = usage.generationMs > 0 ? usage.generationMs : elapsedMs;
        const tokensPerSecond = usage.completionTokens > 0
          ? Math.round(usage.completionTokens / (generationMs / 1000) * 10) / 10 : 0;
        // 请求带了工具却一个都没被模型调用 —— 说明该模型/服务端不支持工具调用
        const toolsIgnored = tools.length > 0 && !decoded.toolCalls.length;
        if (tools.length) this.toolSupport = toolsIgnored ? 'none' : 'supported';
        return {
          ok: true, text: decoded.text, toolCalls: decoded.toolCalls, toolsIgnored,
          usage: decoded.usage, provider: c.provider, model, endpoint: ep.url,
          metrics: Object.assign({}, usage, { elapsedMs, generationMs, tokensPerSecond }),
        };
      } catch (err) {
        return { ok: false, code: 'LLM_ERROR', endpoint: ep.url, error: err && err.name === 'AbortError' ? '模型调用超时' : (err && err.message ? err.message : String(err)) };
      } finally { if (timer) clearTimeout(timer); }
    }

    /** 测试连通性（不带工具，发一句最短的话） */
    async testConnection() {
      const ep = this._endpoint().url;
      if (!this.isConfigured()) {
        const local = this.config.provider === 'lmstudio' || this.config.provider === 'llamacpp';
        return {
          ok: false, endpoint: ep,
          error: local ? '还没填本地服务地址：请在「本地服务地址」里填写 llama.cpp / LM Studio 的地址，例如 http://127.0.0.1:8080'
            : '尚未配置模型，请先填写接入信息',
        };
      }
      const t0 = Date.now();
      const r = await this.chat({
        messages: [{ role: 'user', content: '只回复 OK 两个字母。' }],
        system: '你是连通性测试助手。',
        tools: [],
      });
      // 再探测一次工具调用能力：很多本地模型（如 llama.cpp 的 Content-only 格式）
      // 能正常对话却会忽略 tools 字段，这种模型无法查询工作台数据。
      let toolSupport = 'unknown';
      if (r.ok) {
        const probe = await this.chat({
          messages: [{ role: 'user', content: '请调用 probe 工具。' }],
          system: '你必须调用工具，不要输出普通文字。',
          tools: [{ name: 'probe', description: '仅用于检测工具调用能力', parameters: { type: 'object', properties: {} } }],
        });
        toolSupport = probe.ok && probe.toolCalls && probe.toolCalls.length ? 'supported' : 'none';
        this.toolSupport = toolSupport;
      }
      return {
        ok: r.ok, latencyMs: Date.now() - t0, endpoint: ep, toolSupport,
        provider: this.config.provider, model: U.str(this.config.model) || 'local-model',
        reply: (r.text || '').slice(0, 80), error: r.error || null,
      };
    }

    /** 兼容旧接口：纯文本补全 */
    async complete(messages, options) {
      const o = options || {};
      const list = Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages) }];
      const r = await this.chat({ messages: list, system: o.system || '', tools: [] });
      return r.ok ? { ok: true, text: r.text } : { ok: false, error: r.error };
    }
  }

  NS.LLM = { LLMClient, PROVIDERS, DEFAULT, modelUsage, resolveEndpoint, openAIChatUrl };
  if (typeof module === 'object' && module.exports) module.exports = NS.LLM;
})(typeof globalThis !== 'undefined' ? globalThis : this);
