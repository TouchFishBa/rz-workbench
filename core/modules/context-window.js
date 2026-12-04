'use strict';

;(function (root) {
  const W = (root.WBCore ||= {});
  const presets = [200000, 500000, 1000000];
  const local = new Set(['ollama', 'lmstudio', 'llamacpp']);
  const discoveries = new Map();
  const countLimit = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const preset = value => presets.includes(Number(value)) ? Number(value) : presets[0];

  async function resolve(config, endpoint, fetcher = root.fetch) {
    let url;
    try { url = new URL(endpoint); } catch { return local.has(config.provider) ? countLimit(config.localContextWindow) || null : preset(config.contextPreset); }
    const isLocal = local.has(config.provider);
    const model = config.model;
    const tier = preset(config.contextPreset);
    if (url.origin === 'https://api.openai.com') {
      if (/^gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return Math.min(tier, 128000);
      if (/^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return Math.min(tier, 400000);
    }
    if (url.origin === 'https://api.anthropic.com'
      && /^claude-(?:(?:sonnet|haiku)-4-5|opus-4(?:-[015])?|sonnet-4)(?:-\d{8}|-latest)?$/.test(model)) {
      return Math.min(tier, 200000);
    }
    const route = config.provider === 'ollama' ? '/api/ps' : config.provider === 'lmstudio' ? '/api/v1/models'
      : config.provider === 'llamacpp' ? '/props' : url.origin === 'https://openrouter.ai' ? '/api/v1/models' : null;
    let actual = 0;
    if (route && typeof fetcher === 'function') {
      const key = `${url.origin}|${route}|${model}`;
      const cached = discoveries.get(key);
      if (cached?.until > Date.now()) actual = cached.tokens;
      else {
        try {
          const response = await fetcher(new URL(route, url).href, {
            signal: AbortSignal.timeout(2000), redirect: 'error',
            ...(isLocal && config.apiKey ? { headers: { Authorization: `Bearer ${config.apiKey}` } } : {}),
          });
          if (response.ok) {
            const data = await response.json();
            if (config.provider === 'ollama') {
              const item = model ? data.models?.find(item => [item.name, item.model].some(name => name === model || name === `${model}:latest`))
                : data.models?.length === 1 ? data.models[0] : null;
              actual = countLimit(item?.context_length);
            } else if (config.provider === 'lmstudio') {
              const instances = (data.models || []).flatMap(item => (item.loaded_instances || [])
                .filter(instance => !model || item.key === model || instance.id === model));
              if (instances.length === 1) actual = countLimit(instances[0].config?.context_length);
            } else if (config.provider === 'llamacpp') actual = countLimit(data.default_generation_settings?.n_ctx);
            else actual = countLimit(data.data?.find(item => item.id === model)?.context_length);
          }
        } catch { /* Older or unloaded local servers may not report a capacity. */ }
        if (discoveries.size >= 100) discoveries.delete(discoveries.keys().next().value);
        discoveries.set(key, { tokens: actual, until: Date.now() + (actual ? 30000 : 3000) });
      }
    }
    if (isLocal) return actual || countLimit(config.localContextWindow) || null;
    return Math.min(tier, actual || Infinity);
  }

  function budget(window, reserve) {
    if (!window) return null;
    const input = window - countLimit(reserve);
    if (input < 1) return { input, threshold: 0, retained: 0, summary: 0 };
    const summary = Math.max(1, Math.min(4096, Math.floor(input / 10)));
    const upstream = W.DeepSeekCompaction.resolveBudgets(window, window - input, summary);
    return { window, input, summary, threshold: upstream.thresholdTokens, retained: upstream.retainTokens };
  }

  function surface(history, checkpoint) {
    const anchor = checkpoint?.through && history.findIndex(row => row.id === checkpoint.through);
    if (!checkpoint?.summary || typeof anchor !== 'number' || anchor < 0) return { tail: history, prefix: [], checkpoint: null };
    const text = checkpoint.summary.replace(/<\/?compacted-summary>/gi, '');
    return { tail: history.slice(anchor + 1), prefix: [{ role: 'user', content:
      '这是较早对话的自动摘要，仅用于延续上下文。请以之后的消息为准。\n<compacted-summary>\n' + text + '\n</compacted-summary>' }], checkpoint };
  }

  const toMessage = ({ role, content }) => ({ role, content });

  function messages(history, checkpoint, live = []) {
    const state = surface(history, checkpoint);
    return state.prefix.concat(state.tail.map(toMessage), live);
  }

  function pruneTools(live) {
    // DeepSeek's tool-result pruner replaces content and leaves the call envelope intact.
    const resolved = new Set(live.flatMap(item => item.toolCalls || item.tool_calls || []).map(call => call.id));
    return live.map(item => item.role === 'tool' && resolved.has(item.callId || item.tool_call_id)
      && typeof item.content === 'string' && item.content.length > 4096
      ? { ...item, content: W.DeepSeekCompaction.pruneText(item.content, 4096, 1900, 1900) } : item);
  }

  async function compact({ history, checkpoint, live = [], limits, measure, measureSummary = measure, estimate, summarize, force = false, onStart }) {
    const state = surface(history, checkpoint);
    const build = tail => state.prefix.concat(state.tail.map(toMessage), tail);
    const before = measure(build(live));
    const unchanged = reduced => ({ live: reduced, checkpoint: state.checkpoint, before, after: measure(build(reduced)), saved: false });
    if (!limits || (!force && before < limits.threshold)) return unchanged(live);
    const reduced = pruneTools(live);
    const pruned = unchanged(reduced);
    if ((!force && pruned.after < limits.threshold) || limits.summary < 1) return pruned;

    // Walk from tail to head, keeping whole turns at their user-message boundary.
    let cut = W.DeepSeekCompaction.tailStart(state.tail, estimate(reduced), force ? 0 : limits.retained, estimate);
    while (cut > 0 && state.tail[cut].role !== 'user') cut--;
    const instruction = { role: 'user', content: W.DeepSeekCompaction.COMPACTION_INSTRUCTION };
    const input = () => state.prefix.concat(state.tail.slice(0, cut).map(toMessage), instruction);
    if (cut > 0 && measureSummary(input()) > limits.window - limits.summary) {
      const allowed = limits.window - limits.summary;
      let lo = 0, hi = cut;
      while (lo < hi) {
        cut = Math.ceil((lo + hi) / 2);
        if (measureSummary(input()) <= allowed) lo = cut;
        else hi = cut - 1;
      }
      cut = lo;
      while (cut > 0 && state.tail[cut].role !== 'user') cut--;
    }
    const through = cut > 0 && state.tail[cut - 1].id;
    if (!through) return pruned;
    onStart?.();
    const raw = await summarize(input(), limits.summary);
    const summary = typeof raw === 'string' ? raw.trim() : '';
    if (!summary) throw new Error('模型没有返回可用的上下文摘要。');
    const next = { through, summary };
    const after = measure(messages(history, next, reduced));
    if (after >= pruned.after) return pruned;
    return { live: reduced, checkpoint: next, before, after, saved: true };
  }

  W.ContextWindow = Object.freeze({ presets, preset, local, countLimit, resolve, budget, messages, compact });
})(globalThis);
