'use strict';

/*
 * Adapted from DeepSeek Harness dsh-v0.2.2-rc.4, ui-chat StatsPills.tsx.
 *
 * MIT License
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
;(function (root) {
  const W = (root.WBCore ||= {});
  const known = value => Number.isFinite(value) && value >= 0;
  const value = n => known(n) ? n : 0;

  function cacheUsage(usage, kind, promptTokens) {
    if (!usage) return {};
    const read = kind === 'claude' ? usage.cache_read_input_tokens
      : usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
    const write = kind === 'claude' ? usage.cache_creation_input_tokens : usage.prompt_tokens_details?.cache_write_tokens;
    if (read == null && write == null) return {};
    if ((read != null && !known(read)) || (write != null && !known(write))
      || !known(promptTokens) || value(read) + value(write) > promptTokens) return {};
    return { cacheReadTokens: value(read), cacheWriteTokens: value(write) };
  }

  function meter() {
    return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, modelMs: 0, toolMs: 0,
      generationMs: 0, ttftMs: 0, ttftSamples: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, cacheKnownCalls: 0, estimated: false, speedEstimated: false };
  }

  function add(target, metrics) {
    if (!metrics) return target;
    const calls = known(metrics.calls) ? metrics.calls : 1;
    target.calls += calls;
    for (const name of ['promptTokens', 'completionTokens', 'generationMs', 'toolMs', 'cacheReadTokens', 'cacheWriteTokens', 'ttftMs']) {
      target[name] += value(metrics[name]);
    }
    target.totalTokens = target.promptTokens + target.completionTokens;
    target.modelMs += value(metrics.modelMs ?? metrics.elapsedMs);
    target.ttftSamples += value(metrics.ttftSamples ?? (known(metrics.ttftMs) ? 1 : 0));
    target.cacheKnownCalls += value(metrics.cacheKnownCalls ?? (known(metrics.cacheReadTokens) ? calls : 0));
    target.estimated ||= metrics.estimated === true;
    target.speedEstimated ||= metrics.speedEstimated === true;
    return target;
  }

  // As in StatsPills, billed input includes both cache reads and cache writes.
  function cacheDetails(metrics) {
    if (!metrics.calls || metrics.cacheKnownCalls !== metrics.calls || metrics.estimated) return null;
    const { promptTokens, cacheReadTokens, cacheWriteTokens } = metrics;
    return { uncached: Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens),
      rate: promptTokens ? cacheReadTokens / promptTokens : null };
  }

  function context(total, system, withTools) {
    return { system, tools: Math.max(0, withTools - system), messages: Math.max(0, total - withTools) };
  }

  W.AgentMetrics = Object.freeze({ cacheUsage, meter, add, cacheDetails, context });
})(globalThis);
