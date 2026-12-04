'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WBCore: W, createKernel } = require('../core/modules');
const C = W.ContextWindow;

test('native history pages keep a stable boundary and expose original snippets after compaction', async t => {
  const adapter = new W.Storage.MemoryAdapter();
  const kernel = createKernel({ adapter, seedSamples: false });
  t.after(() => kernel.destroy());
  const agent = kernel.agent;
  const at = Date.UTC(2026, 10, 19, 6);
  const old = agent._writeMessage('user', '早期约定：旧版编号为 Ax%R7。', '', at);
  const cut = agent._writeMessage('assistant', '收到旧版编号。', '', at + 1);
  for (let i = 0; i < 125; i++) agent._writeMessage(i % 2 ? 'assistant' : 'user', '普通消息 ' + i, '', at + 2 + i);
  let page = agent.historyPage();
  const newest = page.items.map(item => item.id);
  assert.equal(newest.length, 60);
  page = agent.historyPage({ before: page.nextBefore });
  assert.equal(page.items.length, 60);
  assert.ok(page.items.every(item => !newest.includes(item.id)));
  const oldest = agent.historyPage({ before: page.nextBefore });
  assert.equal(oldest.items.length, 7);
  assert.equal(oldest.items[0].id, old);
  assert.equal(oldest.nextBefore, null);
  assert.equal(agent.historyPage({ before: 'missing' }).stale, true);
  assert.equal(agent.searchHistory('ax%r7').data.items[0].excerpt, '早期约定：旧版编号为 Ax%R7。');
  assert.deepEqual(agent.searchHistory('%', old).data.items, []);

  W.Storage.writeJson(adapter, 'agent_context_checkpoint', { through: cut, summary: '用户有一项旧版编号约定。' });
  agent.setConfig({ provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'fixture' });
  let steps = 0;
  agent.llm.chat = async ({ messages }) => {
    if (++steps === 1) {
      assert.ok(!messages.some(row => row.content?.includes('Ax%R7')));
      return { ok: true, text: '', toolCalls: [{ id: 'recall', name: 'search_chat_history', arguments: { query: 'Ax%' } }] };
    }
    assert.match(messages.at(-1).content, /早期约定：旧版编号为 Ax%R7。/);
    return { ok: true, text: '旧版编号是 Ax%R7。', toolCalls: [] };
  };
  const recalled = await agent.chat({ message: '以前约定的旧版编号是什么？' });
  assert.equal(recalled.reply, '旧版编号是 Ax%R7。');
  assert.equal(recalled.preview, null);
  assert.equal(recalled.toolTrace[0].name, 'search_chat_history');
  assert.equal(agent.clearHistory(), true);
  assert.deepEqual(agent.searchHistory('Ax%').data.items, []);
});

test('native Agent reuses the prior request prefix while keeping each turn clock and raw history', async t => {
  const kernel = createKernel({ adapter: new W.Storage.MemoryAdapter(), seedSamples: false });
  t.after(() => kernel.destroy());
  kernel.agent.setConfig({ provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'fixture' });
  let now = new Date(2026, 10, 19, 23, 59).getTime();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  kernel.agent.llm.chat = async ({ system, messages, tools }) => {
    calls.push({ tools, messages: [{ role: 'system', content: system }, ...structuredClone(messages)] });
    return { ok: true, text: '已收到', toolCalls: [] };
  };
  await kernel.agent.chat({ message: '第一轮' });
  now += 120000;
  await kernel.agent.chat({ message: '第二轮' });
  const [first, second] = calls;
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  assert.deepEqual(second.tools, first.tools);
  assert.match(first.messages[1].content, /23:59/);
  assert.match(second.messages.at(-1).content, /00:01/);
  assert.deepEqual(kernel.agent.history().filter(x => x.role === 'user').map(x => x.content), ['第一轮', '第二轮']);
});

test('Agent statistics sum cache reads and writes only when the complete usage is known', () => {
  const M = W.AgentMetrics;
  const first = M.cacheUsage({ prompt_cache_hit_tokens: 90 }, 'openai', 100);
  const second = M.cacheUsage({ cache_read_input_tokens: 20, cache_creation_input_tokens: 10 }, 'claude', 50);
  const totals = M.meter();
  M.add(totals, { ...first, promptTokens: 100, completionTokens: 8, elapsedMs: 700, ttftMs: 250 });
  M.add(totals, { ...second, promptTokens: 50, completionTokens: 2, elapsedMs: 500, ttftMs: null });
  assert.equal(totals.totalTokens, 160);
  assert.equal(totals.modelMs, 1200);
  assert.equal(totals.ttftSamples, 1);
  assert.deepEqual(M.cacheDetails(totals), { uncached: 30, rate: 110 / 150 });
  M.add(totals, { promptTokens: 50, completionTokens: 7 });
  assert.equal(M.cacheDetails(totals), null);
  assert.deepEqual(M.cacheUsage({ prompt_cache_hit_tokens: 300 }, 'openai', 100), {});
  assert.deepEqual(M.context(200, 20, 55), { system: 20, tools: 35, messages: 145 });
});

test('profiles keep a configured API tier and resolve native contexts without a preset', async () => {
  const llm = new W.LLM.LLMClient({ provider: 'openai' });
  for (const value of [200000, 500000, 1000000]) {
    llm.setConfig({ contextPreset: String(value) });
    assert.equal(llm.getConfig().contextPreset, value);
  }
  assert.equal(await C.resolve({ model: 'gpt-4o-mini', contextPreset: 1000000 }, 'https://api.openai.com/v1/chat/completions'), 128000);
  assert.equal(await C.resolve({ model: 'deepseek-flash', contextPreset: 500000 }, 'https://api.deepseek.com/chat/completions'), 500000);
  assert.equal(await C.resolve({ provider: 'ollama', model: 'fixture', localContextWindow: 9000 }, 'http://127.0.0.1:11434/api/chat', async url => {
    assert.equal(new URL(url).pathname, '/api/ps');
    return Response.json({ models: [{ name: 'fixture:latest', context_length: 8192 }] });
  }), 8192);
  assert.equal(await C.resolve({ provider: 'llamacpp', model: 'fixture', localContextWindow: 6000 }, 'http://127.0.0.1:2329/v1/chat/completions', async () => new Response(null, { status: 404 })), 6000);
});

test('pressure compacts complete older turns, preserves pending tools, and keeps raw history', async () => {
  const makeTurn = (n, text) => [{ id: `${n}u`, role: 'user', content: text }, { id: `${n}a`, role: 'assistant', content: text }];
  const history = [makeTurn(1, '早期约束'.repeat(45)), makeTurn(2, '保留的最近轮次'.repeat(6))].flat();
  const snapshot = structuredClone(history);
  const live = [{ role: 'user', content: '当前用户要求'.repeat(95) }, { role: 'assistant', content: '', toolCalls: [{ id: 'pending' }] }];
  const limits = C.budget(1200, 100);
  assert.equal(limits.threshold, 960);
  const estimate = W.LLM.estimateTokens;
  const few = { history: [makeTurn(1, '短内容'), makeTurn(2, '最新')].flat(), limits, live, measure: estimate, estimate,
    summarize: () => assert.fail('pressure below the threshold must not call the model') };
  await C.compact(few);
  const result = await C.compact({ ...few, history, limits: C.budget(1200, 350), summarize(rows, budget) {
    assert.ok(rows[0].content.includes('早期约束'));
    assert.ok(rows.at(-1).content.includes('compaction engine'));
    assert.equal(budget, 85);
    return '摘要里的较早约束';
  } });
  assert.equal(result.saved, true);
  assert.ok(result.after < result.before);
  assert.equal(result.checkpoint.through, '1a');
  const projected = C.messages(history, result.checkpoint, result.live);
  assert.ok(projected[0].content.includes('<compacted-summary>'));
  assert.equal(projected[1].content, history[2].content);
  assert.deepEqual(projected.slice(-2), live);
  assert.deepEqual(history, snapshot);
  assert.ok(!C.messages([], result.checkpoint)[0], 'a removed anchor must not resurrect an old summary');
});
