'use strict';
/* ============================================================
 * LLMClient · 两种模型接入方式
 *   1) 外部 API：OpenAI 兼容 / Claude / 本地代理 API（baseUrl + apiKey + model + temperature + maxTokens）
 *   2) 本地模型：Ollama / llama.cpp / LM Studio 的服务地址，或本地模型路径
 * 未配置或调用失败时一律返回失败，由 AgentService 回退到离线意图引擎。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;

  const PROVIDERS = [
    { value: 'offline', label: '内置离线意图引擎（无需配置）' },
    { value: 'openai', label: 'OpenAI 兼容 API' },
    { value: 'claude', label: 'Claude API' },
    { value: 'ollama', label: 'Ollama（本地服务）' },
    { value: 'lmstudio', label: 'LM Studio（本地服务）' },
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
    timeoutMs: 20000,
  };

  function joinUrl(base, suffix) {
    const b = U.str(base).replace(/\/+$/, '');
    if (b.endsWith(suffix)) return b;
    return b + suffix;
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
        if (k === 'temperature') this.config[k] = Math.min(2, Math.max(0, U.num(p[k], 0.3)));
        else if (k === 'maxTokens' || k === 'timeoutMs') this.config[k] = Math.max(1, Math.round(U.num(p[k], DEFAULT[k])));
        else this.config[k] = U.str(p[k]);
      }
      return this.getConfig(true);
    }
    isConfigured() {
      const c = this.config;
      if (c.provider === 'offline') return false;
      if (c.provider === 'ollama') return !!U.str(c.serviceUrl) && !!U.str(c.model);
      if (!U.str(c.baseUrl)) return false;
      if (c.provider === 'claude' || c.provider === 'openai') return !!U.str(c.apiKey) && !!U.str(c.model);
      return !!U.str(c.model);
    }
    describe() {
      const c = this.config;
      const p = PROVIDERS.find((x) => x.value === c.provider) || PROVIDERS[0];
      return { provider: c.provider, providerLabel: p.label, configured: this.isConfigured(), model: c.model };
    }

    _endpoint() {
      const c = this.config;
      if (c.provider === 'ollama') return { url: joinUrl(c.serviceUrl || DEFAULT.serviceUrl, '/api/chat'), kind: 'ollama' };
      if (c.provider === 'lmstudio') return { url: joinUrl(c.baseUrl, '/chat/completions'), kind: 'openai' };
      if (c.provider === 'llamacpp') return { url: joinUrl(c.baseUrl, '/chat/completions'), kind: 'openai' };
      if (c.provider === 'claude') return { url: joinUrl(c.baseUrl, '/v1/messages'), kind: 'claude' };
      return { url: joinUrl(c.baseUrl || DEFAULT.baseUrl, '/chat/completions'), kind: 'openai' };
    }

    /** @returns {Promise<{ok:boolean, text:string, error?:string}>} */
    async complete(messages, options) {
      const o = options || {};
      if (!this.isConfigured()) return { ok: false, error: NS.Errors.MESSAGES.LLM_NOT_CONFIGURED };
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持 fetch' };
      const c = this.config;
      const ep = this._endpoint();
      const msgs = Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages) }];
      const system = U.str(o.system);
      let headers = { 'Content-Type': 'application/json' };
      let body;
      if (ep.kind === 'claude') {
        headers['x-api-key'] = c.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        if (typeof window !== 'undefined') headers['anthropic-dangerous-direct-browser-access'] = 'true';
        body = {
          model: c.model, max_tokens: c.maxTokens, temperature: c.temperature,
          system, messages: msgs.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
        };
      } else if (ep.kind === 'ollama') {
        body = {
          model: c.model, stream: false, messages: system ? [{ role: 'system', content: system }, ...msgs] : msgs,
          options: { temperature: c.temperature, num_predict: c.maxTokens },
        };
      } else {
        if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`;
        body = {
          model: c.model, temperature: c.temperature, max_tokens: c.maxTokens, stream: false,
          messages: system ? [{ role: 'system', content: system }, ...msgs] : msgs,
        };
      }
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), c.timeoutMs) : null;
      try {
        const res = await fetch(ep.url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined });
        const raw = await res.text();
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}：${raw.slice(0, 180)}` };
        let json;
        try { json = JSON.parse(raw); } catch { return { ok: false, error: '模型返回不是 JSON' }; }
        let text = '';
        if (ep.kind === 'claude') text = (json.content || []).map((x) => x.text || '').join('');
        else if (ep.kind === 'ollama') text = (json.message && json.message.content) || json.response || '';
        else text = (json.choices && json.choices[0] && ((json.choices[0].message && json.choices[0].message.content) || json.choices[0].text)) || '';
        return text ? { ok: true, text } : { ok: false, error: '模型未返回内容' };
      } catch (err) {
        return { ok: false, error: err && err.name === 'AbortError' ? '模型调用超时' : (err && err.message ? err.message : String(err)) };
      } finally { if (timer) clearTimeout(timer); }
    }

    /** 让模型输出结构化意图；任何异常都返回 null 以便回退规则引擎 */
    async parseIntent(text, digest) {
      const c = this.config;
      const system = [
        '你是个人工作台的意图解析器。只输出 JSON，不要输出解释或 Markdown。',
        '可用模块（含字段定义）：' + JSON.stringify(digest),
        '输出格式：{"kind":"query|mutate|create-module|unknown","moduleId":"模块id或null","action":"create或null",',
        '"params":{query 条件，可含 search/from/to/type/aggregate/period},"payload":{mutate 的字段},',
        '"answerStyle":"spend|income|life-what|life-where|nav-describe|nav-list|generic",',
        '"periodLabel":"今天/昨天/本月等","confidence":0~1,"explain":"一句话说明"}',
        '规则：查询用 query；新增记录用 mutate 且只给已确定字段；无法匹配模块用 unknown。',
        '时间词请转成 from/to 毫秒时间戳（当前时间 ' + new Date().toISOString() + '）。',
      ].join('\n');
      const r = await this.complete([{ role: 'user', content: text }], { system });
      if (!r.ok) return null;
      let m = U.str(r.text).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const a = m.indexOf('{'), b = m.lastIndexOf('}');
      if (a === -1 || b <= a) return null;
      try {
        const j = JSON.parse(m.slice(a, b + 1));
        if (!['query', 'mutate', 'create-module', 'unknown'].includes(j.kind)) return null;
        return j;
      } catch { return null; }
    }
  }

  NS.LLM = { LLMClient, PROVIDERS, DEFAULT };
  if (typeof module === 'object' && module.exports) module.exports = NS.LLM;
})(typeof globalThis !== 'undefined' ? globalThis : this);
