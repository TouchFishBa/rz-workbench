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
    contextPreset: 200000,
    localContextWindow: 0,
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
  /** 识别「上下文超窗」类 400：llama.cpp / OpenAI / Claude 措辞不同，统一归一 */
  function parseContextOverflow(raw) {
    const s = U.str(raw);
    if (!/exceed_context_size_error|context (size|length)|maximum context|too many tokens|prompt is too long/i.test(s)) return null;
    let promptTokens = 0, ctxTokens = 0;
    const j = parseJson(s, null);
    const err = j && (j.error || j);
    if (err && typeof err === 'object') {
      promptTokens = U.num(err.n_prompt_tokens, 0);
      ctxTokens = U.num(err.n_ctx, 0);
    }
    if (!promptTokens) { const m = s.match(/request \((\d+) tokens\)/); if (m) promptTokens = U.num(m[1], 0); }
    if (!ctxTokens) { const m = s.match(/(?:available context size|context size|window) \((\d+) tokens\)/); if (m) ctxTokens = U.num(m[1], 0); }
    return { promptTokens, ctxTokens };
  }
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
    const prompt = isClaude ? U.num(u.input_tokens, 0) + U.num(u.cache_creation_input_tokens, 0) + U.num(u.cache_read_input_tokens, 0) : U.num(u.prompt_tokens, 0);
    const completion = U.num(isClaude ? u.output_tokens : u.completion_tokens, 0);
    return {
      promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
      generationMs: 0, source: isClaude ? 'claude' : 'openai',
      ...NS.AgentMetrics.cacheUsage(u, kind, prompt),
    };
  }

  function estimateTokens(value) {
    if (value == null || value === '') return 0;
    const text = (typeof value === 'string' ? value : JSON.stringify(value, function (key, item) {
      return (key === 'data' && this?.type === 'base64') || (typeof item === 'string' && item.startsWith('data:image/'))
        ? '[图像]' : item;
    })).replace(/data:image\/[^\s"']+/g, '[图像]');
    const wide = (text.match(/[^\x00-\x7F]/gu) || []).length;
    const images = (text.match(/\[图像\]/g) || []).length;
    return Math.ceil((text.length - wide) / 4 + wide + images * 1024);
  }

  function nativeAccumulator(kind, onDelta, onToolCalls, onReasoning) {
    const blocks = [];
    let usage = {}, last = null, message = { content: '', tool_calls: [] }, hasTools = false;
    const toolStart = () => { if (!hasTools) { hasTools = true; onToolCalls?.(); } };
    return {
      feed(frame) {
        for (const line of frame.split('\n')) {
          const text = line.trim();
          const source = kind === 'ollama' ? text : text.startsWith('data:') ? text.slice(5).trim() : '';
          if (!source || source === '[DONE]') continue;
          const value = JSON.parse(source);
          if (value.error || value.type === 'error') throw new Error('模型流式请求中断');
          if (kind === 'ollama') {
            const piece = value.message || {};
            if (piece.tool_calls?.length) { toolStart(); message.tool_calls.push(...piece.tool_calls); }
            if (piece.thinking) onReasoning?.();
            if (piece.content) { message.content += piece.content; if (!hasTools) onDelta?.(piece.content); }
            if (value.done) last = value;
            continue;
          }
          if (value.type === 'message_start') usage = { ...value.message?.usage };
          if (value.type === 'message_delta') {
            usage = { ...usage, ...value.usage };
            last = value.delta;
          }
          if (value.type === 'content_block_start') {
            blocks[value.index] = { ...value.content_block };
            if (value.content_block?.type === 'tool_use') toolStart();
            if (value.content_block?.type === 'thinking') onReasoning?.();
          }
          const block = blocks[value.index], delta = value.delta;
          if (value.type !== 'content_block_delta' || !block || !delta) continue;
          if (delta.type === 'text_delta') { block.text = (block.text || '') + delta.text; if (!hasTools) onDelta?.(delta.text); }
          if (delta.type === 'input_json_delta') block.partial = (block.partial || '') + delta.partial_json;
        }
      },
      result() {
        if (!last) throw new Error('模型流式响应未完成');
        if (kind === 'ollama') return { ...last, message };
        return { ...last, usage, content: blocks.filter(Boolean).map(({ partial, ...block }) =>
          partial === undefined ? block : { ...block, input: JSON.parse(partial) }) };
      },
    };
  }

  /**
   * OpenAI 兼容端点的 SSE 增量累加器。
   * 服务端返回 `data: {...}\n\n` 分片：delta.content 是逐字文本，
   * delta.tool_calls 按 index 把 id / name / arguments 拼起来（arguments 是逐片字符串）。
   * 一旦出现 tool_calls 就说明本轮是「工具调用轮」，模型偶尔先吐的半句解释不该推给用户，
   * 因此停止推送文本并回调 onToolCalls，让前端把占位气泡换成「正在查询工作台…」。
   */
  function sseAccumulator(onDelta, onToolCalls, onReasoning) {
    let text = '', reasoning = '', usage = null, finishReason = '';
    let sawToolCalls = false, sawReasoning = false;
    const calls = [];
    const mergeCall = (index, patch) => {
      const i = Number(index) || 0;
      const cur = calls[i] || (calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (patch.id) cur.id = patch.id;
      if (patch.type) cur.type = patch.type;
      const fn = patch.function || {};
      if (fn.name && !cur.function.name) cur.function.name = fn.name;
      if (fn.arguments) cur.function.arguments += String(fn.arguments);
    };
    const pieceOf = (v) => {
      if (Array.isArray(v)) {
        return v.map((b) => (b && (typeof b === 'string' ? b : (b.type === 'text' ? b.text || '' : '')))).join('');
      }
      return typeof v === 'string' ? v : '';
    };
    return {
      /** 喂入一帧（不含结尾的 \n\n） */
      feed(frame) {
        for (const line of String(frame || '').split('\n')) {
          const s = line.trim();
          if (!s.startsWith('data:')) continue;
          const data = s.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let j; try { j = JSON.parse(data); } catch { continue; }
          if (j.usage) usage = j.usage;
          const ch = (j.choices && j.choices[0]) || {};
          if (ch.finish_reason) finishReason = ch.finish_reason;
          const d = ch.delta || {};
          for (const c of (d.tool_calls || [])) {
            mergeCall(c.index, c);
            if (!sawToolCalls) {
              sawToolCalls = true;
              if (typeof onToolCalls === 'function') { try { onToolCalls(); } catch { /* 回调不影响解析 */ } }
            }
          }
          // Qwen3 / DeepSeek 等推理模型把思考过程放在 reasoning_content：
          // 不混进回答正文，但要让前端知道「模型正在思考」，否则气泡会一直停在省略号。
          if (d.reasoning_content !== undefined && d.reasoning_content !== null) {
            const thought = pieceOf(d.reasoning_content);
            if (thought) {
              reasoning += thought;
              if (!sawReasoning) {
                sawReasoning = true;
                if (typeof onReasoning === 'function') { try { onReasoning(); } catch { /* noop */ } }
              }
            }
          }
          if (d.content !== undefined && d.content !== null) {
            const piece = pieceOf(d.content);
            if (piece) {
              text += piece;
              if (!sawToolCalls && typeof onDelta === 'function') {
                try { onDelta(piece); } catch { /* 回调不影响解析 */ }
              }
            }
          }
        }
      },
      result() {
        return {
          text, reasoning, usage, finishReason, sawToolCalls, sawReasoning,
          toolCalls: calls.filter(Boolean),
        };
      },
    };
  }

  /** 把 SSE 累加结果伪装成完整响应，复用既有 decode() / modelUsage()，避免两套解码逻辑漂移 */
  function streamAsJson(s) {
    return {
      choices: [{ message: { content: s.text, tool_calls: s.toolCalls }, finish_reason: s.finishReason }],
      usage: s.usage,
    };
  }

  /** 整段文本形式的 SSE（少数代理忽略 stream 参数但仍吐 data: 帧） */
  function parseSSEText(raw, onDelta, onToolCalls, onReasoning) {
    const acc = sseAccumulator(onDelta, onToolCalls, onReasoning);
    const frames = String(raw).replace(/\r\n/g, '\n').split('\n\n');
    for (const f of frames) acc.feed(f);
    return acc.result();
  }

  /** ReadableStream 逐块读取，UTF-8 边界用 TextDecoder 的 stream 模式处理 */
  async function readFrames(res, acc, separator = '\n\n') {
    if (!res.body || typeof res.body.getReader !== 'function') return null;
    const reader = res.body.getReader();
    const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
    const decode = (v) => decoder ? decoder.decode(v, { stream: true })
      : (typeof Buffer !== 'undefined' ? Buffer.from(v).toString('utf8') : String(v));
    let buf = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf = (buf + decode(chunk.value)).replace(/\r\n/g, '\n');
        let cut;
        while ((cut = buf.indexOf(separator)) >= 0) {
          acc.feed(buf.slice(0, cut));
          buf = buf.slice(cut + separator.length);
        }
      }
      if (decoder) buf += decoder.decode();
      if (buf.trim()) acc.feed(buf);
    } finally {
      try { reader.releaseLock(); } catch { /* 某些 polyfill 没有 releaseLock */ }
    }
    return acc.result();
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
        else if (k === 'contextPreset') this.config[k] = NS.ContextWindow.preset(p[k]);
        else if (k === 'localContextWindow') this.config[k] = NS.ContextWindow.countLimit(p[k]);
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
      const finishReason = U.str(kind === 'claude' ? json.stop_reason : kind === 'ollama' ? json.done_reason : json.choices?.[0]?.finish_reason);
      const truncated = kind === 'claude' ? ['max_tokens', 'model_context_window_exceeded'].includes(finishReason) : finishReason === 'length';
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
      return { text: U.str(text), toolCalls: truncated ? [] : calls, usage: json.usage || null, finishReason, truncated };
    }

    /**
     * 大脑的统一入口：中立消息 + 工具定义 → 中立结果
     *   options.onDelta(piece) —— 增量文本（仅 OpenAI 兼容端点、且服务端真返回 SSE 时生效）
     *   options.onToolCalls()  —— 本轮转为工具调用，前端应撤销已推送的占位文本
     * 未传 onDelta、或端点不返回 SSE（老版服务 / 代理）时自动退回一次性解析，行为与旧版完全一致。
     */
    async chat(options) {
      const o = options || {};
      if (!this.isConfigured()) return { ok: false, code: 'LLM_NOT_CONFIGURED', error: NS.Errors.MESSAGES.LLM_NOT_CONFIGURED };
      if (typeof fetch !== 'function') return { ok: false, code: 'LLM_ERROR', error: '当前环境不支持 fetch' };
      const c = this.config, ep = this._endpoint(), tools = Array.isArray(o.tools) ? o.tools : [];
      const system = U.str(o.system);
      const outputTokenLimit = Number.isSafeInteger(o.maxTokens) && o.maxTokens > 0 ? o.maxTokens : c.maxTokens;
      // 本地服务（llama.cpp / LM Studio）会用已加载的模型，model 字段可留空，补一个占位值即可
      const model = U.str(c.model) || 'local-model';
      const wantStream = typeof o.onDelta === 'function' && o.stream !== false;
      let headers = { 'Content-Type': 'application/json' };
      let body;
      if (ep.kind === 'claude') {
        headers['x-api-key'] = c.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        if (typeof window !== 'undefined') headers['anthropic-dangerous-direct-browser-access'] = 'true';
        body = {
          model, max_tokens: outputTokenLimit, temperature: c.temperature, system,
          ...(wantStream ? { stream: true } : {}),
          messages: this.encodeMessages(o.messages, system),
          ...(tools.length ? { tools: this.encodeTools(tools) } : {}),
        };
      } else if (ep.kind === 'ollama') {
        body = {
          model, stream: wantStream,
          messages: this.encodeMessages(o.messages, system),
          options: { temperature: c.temperature, num_predict: outputTokenLimit },
          ...(tools.length ? { tools: this.encodeTools(tools) } : {}),
        };
      } else {
        if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`;
        body = {
          model, temperature: c.temperature, max_tokens: outputTokenLimit, stream: wantStream,
          ...(wantStream && /^https:\/\/(api\.openai\.com|api\.deepseek\.com|openrouter\.ai)(?:\/|$)/.test(ep.url)
            ? { stream_options: { include_usage: true } } : {}),
          messages: this.encodeMessages(o.messages, system),
          ...(tools.length ? { tools: this.encodeTools(tools), tool_choice: 'auto' } : {}),
        };
      }
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const cancel = () => ctrl?.abort();
      o.signal?.addEventListener('abort', cancel, { once: true });
      if (o.signal?.aborted) cancel();
      // 调用方可传 timeoutMs 作为整次调用（含流式）的硬上限，避免收尾轮挂死拖住整轮对话
      const callTimeout = U.num(o.timeoutMs, 0) > 0 ? U.num(o.timeoutMs) : c.timeoutMs;
      let timer = ctrl ? setTimeout(() => ctrl.abort(), callTimeout) : null;
      const t0 = Date.now();
      const estimatedPrompt = estimateTokens({ messages: body.messages, system: body.system, tools: body.tools });
      let generated = '', firstDelta = 0, lastDelta = 0, lastReport = 0;
      let firstToken = null;
      const noteFirstToken = () => { firstToken ??= Math.max(0, Date.now() - t0); };
      const onToolCalls = () => { noteFirstToken(); o.onToolCalls?.(); };
      const onReasoning = () => { noteFirstToken(); o.onReasoning?.(); };
      const onDelta = piece => {
        noteFirstToken();
        const now = Date.now();
        if (!firstDelta) firstDelta = now;
        lastDelta = now;
        generated += piece;
        o.onDelta?.(piece);
        if (now - lastReport >= 200) {
          lastReport = now;
          const completionTokens = estimateTokens(generated);
          o.onMetrics?.({ promptTokens: estimatedPrompt, completionTokens,
            tokensPerSecond: now - firstDelta >= 200 ? Math.round(completionTokens * 10000 / (now - firstDelta)) / 10 : null });
        }
      };
      try {
        o.onMetrics?.({ promptTokens: estimatedPrompt, completionTokens: null, tokensPerSecond: null });
        const res = await fetch(ep.url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined });
        if (!res.ok) {
          const raw = await res.text();
          const ov = parseContextOverflow(raw);
          if (ov) {
            return {
              ok: false, code: 'LLM_CONTEXT_OVERFLOW', endpoint: ep.url, status: res.status,
              promptTokens: ov.promptTokens, ctxTokens: ov.ctxTokens,
              error: `上下文超出模型窗口：本次请求约 ${ov.promptTokens || '?'} tokens，模型窗口只有 ${ov.ctxTokens || '?'} tokens`,
            };
          }
          return { ok: false, code: 'LLM_ERROR', endpoint: ep.url, status: res.status, error: `HTTP ${res.status}：${raw.slice(0, 200)}` };
        }
        // timeoutMs 只覆盖「连上并拿到响应头」；流式长回复不能被 30 秒硬掐断。
        // 但调用方显式给了 timeoutMs 时，它是整次调用的硬上限（含流式），用于回合时限兜底。
        if (timer) clearTimeout(timer);
        timer = ctrl ? setTimeout(() => ctrl.abort(), U.num(o.timeoutMs, 0) > 0 ? callTimeout : Math.max(c.timeoutMs, 180000)) : null;
        const ct = res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '';
        let json, streamed = false, streamInfo = null;
        if (wantStream && /text\/event-stream/i.test(ct) && res.body) {
          const acc = ep.kind === 'openai' ? sseAccumulator(onDelta, onToolCalls, onReasoning)
            : nativeAccumulator(ep.kind, onDelta, onToolCalls, onReasoning);
          const s = await readFrames(res, acc);
          if (s) { json = ep.kind === 'openai' ? streamAsJson(s) : s; streamed = true; if (ep.kind === 'openai') streamInfo = s; }
        } else if (wantStream && ep.kind === 'ollama' && /(?:ndjson|json-seq)/i.test(ct) && res.body) {
          json = await readFrames(res, nativeAccumulator(ep.kind, onDelta, onToolCalls, onReasoning), '\n');
          streamed = Boolean(json);
        }
        if (!json) {
          const raw = await res.text();
          try { json = JSON.parse(raw); }
          catch {
            // 少数代理忽略 stream 参数却仍吐 data: 帧：按 SSE 整段兜底解析
            if (wantStream && /^\s*data:/m.test(raw)) {
              const s = parseSSEText(raw, onDelta, o.onToolCalls, o.onReasoning);
              firstToken = null; // The entire body was already downloaded before parsing.
              json = streamAsJson(s);
              streamed = true; streamInfo = s;
            } else return { ok: false, code: 'LLM_ERROR', error: '模型返回不是 JSON' };
          }
        }
        const decoded = this.decode(json);
        const usage = modelUsage(ep.kind, json);
        const elapsedMs = Math.max(1, Date.now() - t0);
        const reported = ep.kind === 'ollama' ? Number.isFinite(json.eval_count) && Number.isFinite(json.prompt_eval_count)
          : ep.kind === 'claude' ? Number.isFinite(json.usage?.input_tokens) && Number.isFinite(json.usage?.output_tokens)
            : Number.isFinite(json.usage?.prompt_tokens) && Number.isFinite(json.usage?.completion_tokens);
        if (!reported) {
          delete usage.cacheReadTokens;
          delete usage.cacheWriteTokens;
          usage.promptTokens = estimatedPrompt;
          usage.completionTokens = estimateTokens(decoded.toolCalls.length ? [decoded.text, decoded.toolCalls] : decoded.text);
          usage.totalTokens = usage.promptTokens + usage.completionTokens;
        }
        const generationMs = usage.generationMs > 0 ? usage.generationMs : lastDelta - firstDelta >= 200 ? lastDelta - firstDelta : elapsedMs;
        const tokensPerSecond = usage.completionTokens > 0
          ? Math.round(usage.completionTokens / (generationMs / 1000) * 10) / 10 : 0;
        // 请求带了工具却一个都没被模型调用 —— 说明该模型/服务端不支持工具调用
        const toolsIgnored = tools.length > 0 && !decoded.truncated && !decoded.toolCalls.length;
        if (tools.length && !decoded.truncated) this.toolSupport = toolsIgnored ? 'none' : 'supported';
        return {
          ok: true, text: decoded.text, toolCalls: decoded.toolCalls, toolsIgnored, streamed,
          finishReason: decoded.finishReason, truncated: decoded.truncated, outputTokenLimit,
          reasoning: streamInfo ? streamInfo.reasoning : '',
          usage: decoded.usage, provider: c.provider, model, endpoint: ep.url,
          metrics: Object.assign({}, usage, { elapsedMs, generationMs, tokensPerSecond, ttftMs: firstToken, estimated: !reported, speedEstimated: usage.generationMs <= 0 }),
        };
      } catch (err) {
        return { ok: false, code: 'LLM_ERROR', endpoint: ep.url, error: o.signal?.aborted ? '模型调用已取消'
          : err && err.name === 'AbortError' ? '模型调用超时' : (err && err.message ? err.message : String(err)) };
      } finally {
        if (timer) clearTimeout(timer);
        o.signal?.removeEventListener('abort', cancel);
      }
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
        if (!probe.truncated) toolSupport = probe.ok && probe.toolCalls?.length ? 'supported' : 'none';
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

  NS.LLM = { LLMClient, PROVIDERS, DEFAULT, modelUsage, resolveEndpoint, openAIChatUrl, estimateTokens };
  if (typeof module === 'object' && module.exports) module.exports = NS.LLM;
})(typeof globalThis !== 'undefined' ? globalThis : this);
