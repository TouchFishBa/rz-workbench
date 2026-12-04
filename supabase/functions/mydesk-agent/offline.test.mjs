import { test } from 'node:test';
import assert from 'node:assert/strict';
import { businessTools } from './business.ts';
import { handle } from './index.ts';

const owner = '12345678-0000-0000-0000-000000000001';
const turn = '12345678-0000-0000-0000-000000000002';
const lease = '12345678-0000-0000-0000-000000000003';
const key = 'sk-offline-test-fixture';
const image = 'data:image/png;base64,aaaa';
const root = 'https://project.example.test';
const toolsEndpoint = 'https://api.deepseek.com/chat/completions';
const moduleDefinition = {
  id: 'memo', version: 2,
  definition: { state: 'enabled', metadata: { name: '备忘' }, schema: {
    primary: 'title', fields: [{ key: 'title', type: 'text', required: true }, { key: 'amount', type: 'number' }],
  } },
};
const record = { id: 'real-id', module_id: 'memo', data: { id: 'real-id', title: '原值', amount: 5 }, version: 3 };
const snapshot = { modules: [moduleDefinition], records: [record] };

test('Edge balance selects the authenticated active profile and never returns or forwards a management key to a model', async t => {
  const other = '12345678-0000-0000-0000-000000000099';
  const management = 'sk-or-management-fixture';
  const ordinary = 'sk-or-model-fixture';
  const sealed = new Map();
  const hits = [];
  globalThis.Deno = { env: { get: name => ({ SUPABASE_URL: root, SUPABASE_ANON_KEY: 'pub', SUPABASE_SERVICE_ROLE_KEY: 'service' })[name] } };
  t.after(() => { delete globalThis.Deno; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === root + '/auth/v1/user') return Response.json({ id: init.headers.Authorization === 'Bearer user-a' ? owner : other });
    if (url.startsWith(root + '/rest/v1/rpc/')) {
      const body = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, 'Bearer service');
      if (url.endsWith('mydesk_agent_model_profiles_internal')) {
        assert.ok(!init.body.includes(management));
        sealed.set(body.p_user_id, body.p_ciphertext);
        return Response.json({ mode: 'confirm' });
      }
      if (body.p_action === 'key') return Response.json({ ciphertext: sealed.get(body.p_user_id) ?? null });
      if (body.p_action === 'config') return Response.json({ mode: 'confirm' });
      assert.fail('Unexpected internal action');
    }
    hits.push(url);
    assert.equal(init.redirect, 'error');
    if (url === 'https://openrouter.ai/api/v1/credits') {
      assert.equal(init.headers.Authorization, 'Bearer ' + management);
      return Response.json({ data: { total_credits: 25, total_usage: 1.75 } });
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + ordinary);
    if (url === 'https://openrouter.ai/api/v1/key') return Response.json({ data: { limit: 10, limit_remaining: 9 } });
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.ok(!init.body.includes(management));
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] });
  });
  const invoke = (body, account = 'user-a') => handle(new Request('https://fixture.invalid/agent', {
    method: 'POST', headers: { Authorization: 'Bearer ' + account }, body: JSON.stringify(body),
  }));
  const created = await (await invoke({ action: 'profile-save', profile: {
    provider: 'openrouter', baseUrl: 'https://fixture.invalid', model: 'openai/example', apiKey: ordinary, balanceKey: management,
  } })).json();
  assert.equal(created.current.hasBalanceKey, true);
  assert.ok(!JSON.stringify(created).includes(management));
  const { id, revision } = created.current;
  await invoke({ action: 'test', id });
  const request = { action: 'balance', id, revision };
  assert.equal((await invoke(request, 'user-b')).status, 409);
  const balance = await (await invoke(request)).json();
  assert.equal(balance.amounts[0].value, 23.25);
  const updated = await (await invoke({ action: 'profile-update', id, profile: { clearBalanceKey: true } })).json();
  assert.equal(updated.current.hasBalanceKey, false);
  assert.equal((await invoke(request)).status, 409);
  const limit = await (await invoke({ ...request, revision: updated.current.revision })).json();
  assert.equal(limit.kind, 'key-limit');
  assert.equal(limit.remaining, 9);
  assert.deepEqual(hits, ['https://openrouter.ai/api/v1/chat/completions', 'https://openrouter.ai/api/v1/credits', 'https://openrouter.ai/api/v1/key']);
});

test('business tools enforce target identity, schema, and optimistic guards', () => {
  const tools = businessTools(snapshot, turn);
  assert.equal(tools.run('query_records', { module_id: 'memo', sum_field: 'amount' }).sum, 5);
  assert.throws(() => tools.run('shell', {}));
  assert.throws(() => tools.run('propose_records', {
    module_id: 'memo', action: 'update', items: [{ record_id: 'invented', fields: { title: '新值' } }],
  }));
  assert.throws(() => tools.run('propose_records', {
    module_id: 'memo', action: 'update', items: [{ record_id: 'real-id', fields: { id: 'forged' } }],
  }));
  tools.run('propose_records', {
    module_id: 'memo', action: 'update', items: [{ record_id: 'real-id', fields: { title: '新值' } }],
  });
  assert.deepEqual(tools.staged.changes.map(({ id, expected_version, expected_module_version }) =>
    [id, expected_version, expected_module_version]), [['real-id', 3, 2]]);
  assert.ok(tools.staged.preview.changes.every((field) => field.readonly));
});

test('ledger proposals accept an inferred new category or an explicit category and still require an amount', () => {
  const ledger = { id: 'ledger', version: 1, definition: { metadata: { name: '收支记账' }, schema: {
    primary: 'category',
    fields: [
      { key: 'amount', type: 'number', required: true },
      { key: 'type', type: 'enum', required: true, options: ['income', 'expense'] },
      { key: 'category', type: 'text', required: true },
    ],
  } }};
  const make = () => businessTools({ modules: [ledger], records: [] }, turn);
  for (const category of ['奶茶', '餐饮']) {
    const tools = make();
    tools.run('propose_records', { module_id: 'ledger', action: 'create',
      items: [{ fields: { amount: 8, type: 'expense', category } }] });
    assert.equal(tools.staged.changes[0].data.category, category);
    assert.equal(tools.staged.preview.changes.find(field => field.key === 'category').value, category);
  }
  const missingAmount = make();
  assert.throws(() => missingAmount.run('propose_records', { module_id: 'ledger', action: 'create',
    items: [{ fields: { type: 'expense', category: '奶茶' } }] }), /必填字段/);
  assert.equal(missingAmount.staged, null);
});

test('Edge checks account, encrypts keys, verifies ids, and calls only the official model endpoint', async (context) => {
  const env = {
    SUPABASE_URL: root, SUPABASE_ANON_KEY: 'test-publishable', SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    MYDESK_MODEL_KEY_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 34).toString('base64'),
  };
  let source = 'env';
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === root + '/auth/v1/user') {
      assert.equal(init.headers.apikey, 'test-publishable');
      return Response.json({ id: owner });
    }
    if (url === root + '/rest/v1/rpc/mydesk_agent_model_profiles_internal') {
      assert.equal(init.headers.Authorization, 'Bearer test-service-role');
      const body = JSON.parse(init.body);
      assert.equal(body.p_user_id, owner);
      assert.equal(body.p_expected, ciphertext ?? null);
      assert.ok(body.p_ciphertext.startsWith('v2.' + source + '.'));
      assert.ok(!init.body.includes(key));
      assert.ok(body.p_mask.startsWith('••••'));
      ciphertext = body.p_ciphertext;
      return Response.json({ mode: 'confirm' });
    }
    if (url === root + '/rest/v1/rpc/mydesk_agent_context_internal') {
      assert.equal(JSON.parse(init.body).p_user_id, owner);
      return Response.json({ revision: 0, checkpoint: null });
    }
    if (url === root + '/rest/v1/rpc/mydesk_agent_archive_internal') {
      assert.equal(init.headers.Authorization, 'Bearer test-service-role');
      const body = JSON.parse(init.body);
      assert.equal(body.p_user_id, owner);
      if (body.p_action === 'config') return Response.json({ mode: 'confirm' });
      if (body.p_action === 'history') {
        if (body.p_input.before === undefined) return Response.json({ items: [], nextBefore: null });
        assert.deepEqual(body.p_input, { all: true, limit: 100, before: '42:2' });
        return Response.json({ items: [], checkpoints: [], nextBefore: null });
      }
      if (body.p_action === 'import') {
        assert.deepEqual(body.p_input, { items: [{ id: 'local-1', role: 'assistant', content: 'Earlier reply', occurredAt: 1700000000000 }] });
        return Response.json({ imported: 1, conflicts: [] });
      }
      if (body.p_action === 'key') return Response.json({ ciphertext });
      if (body.p_action === 'begin') {
        assert.equal(body.p_input.id, turn);
        assert.equal(body.p_input.message, '更新标题');
        assert.ok(!init.body.includes(image));
        assert.ok(body.p_input.requestHash);
        return Response.json({ ciphertext, lease, userMsgId: owner, replyMsgId: turn });
      }
      if (body.p_action === 'finish') {
        assert.equal(body.p_input.lease, lease);
        assert.equal(body.p_input.changes[0].expected_module_version, 2);
        assert.match(body.p_input.result.promptRuntime, /当前 Unix 毫秒时间戳/);
        return Response.json(body.p_input.result);
      }
      throw new Error('unexpected internal action ' + body.p_action);
    }
    if (url === root + '/rest/v1/rpc/mydesk_snapshot') {
      assert.equal(init.headers.Authorization, 'Bearer user-session');
      return Response.json(snapshot);
    }
    assert.equal(url, toolsEndpoint);
    assert.equal(init.headers.Authorization, 'Bearer ' + key);
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'deepseek-flash');
    let message = { role: 'assistant', content: 'OK' };
    if (body.tools) {
      assert.ok(!body.messages[0].content.includes('当前时间：'));
      assert.ok(body.messages[0].content.includes('省略 autoNow 字段'));
      assert.ok(body.messages[0].content.includes('category 可填写新分类'));
      assert.match(body.messages[1].content[0].text, /【工作台提供的本轮时间】/);
      assert.match(body.messages[1].content[0].text, /当前 Unix 毫秒时间戳：/);
      assert.equal(body.messages[1].content[1].image_url.url, image);
      assert.deepEqual(body.tools.map((tool) => tool.function.name), ['list_modules', 'query_records', 'propose_records', 'search_chat_history']);
      if (body.messages.length === 2) message = { role: 'assistant', content: null, tool_calls: [{
        id: 'call_1', type: 'function', function: { name: 'propose_records', arguments: JSON.stringify({
          module_id: 'memo', action: 'update', items: [{ record_id: 'real-id', fields: { title: '新值' } }],
        }) },
      }] };
    }
    return Response.json({ choices: [{ message }] });
  });

  let ciphertext;
  globalThis.Deno = { env: { get: (name) => env[name] } };
  context.after(() => { delete globalThis.Deno; });
  const invoke = (body, token = 'user-session') => handle(new Request('https://example.test/agent', {
    method: 'POST', body: JSON.stringify(body), headers: token ? { Authorization: 'Bearer ' + token } : {},
  }));
  assert.equal((await invoke({ action: 'config' }, '')).status, 401);
  const config = await (await invoke({ action: 'configure', apiKey: key, userId: turn, endpoint: 'https://ignored.invalid' })).json();
  assert.equal(config.configured, true);
  assert.equal(config.maskedKey, '••••ture');
  assert.equal(config.current.provider, 'deepseek');
  assert.equal(config.model, 'deepseek-flash');
  assert.ok(!JSON.stringify(config).includes(key));
  assert.equal(config.current.apiKey, undefined);
  assert.equal((await invoke({ action: 'test' })).status, 200);
  assert.equal((await invoke({ action: 'confirm', token: turn, ckptId: owner })).status, 400);
  assert.equal((await invoke({ action: 'confirm', token: turn, payload: { title: 'altered' } })).status, 400);
  assert.equal((await invoke({ action: 'chat', requestId: turn, images: ['https://ignored.invalid/image.png'] })).status, 400);
  assert.equal((await invoke({ action: 'history', all: true, before: '9223372036854775808:1' })).status, 400);
  assert.equal((await invoke({ action: 'history', all: true, before: '42:2' })).status, 200);
  assert.equal((await invoke({ action: 'import', items: [{ id: 'local-1', role: 'tool', content: 'Earlier reply' }] })).status, 400);
  const imported = await (await invoke({ action: 'import', items: [
    { id: 'local-1', role: 'assistant', content: 'Earlier reply', occurredAt: 1700000000000, preview: { token: turn } },
  ] })).json();
  assert.deepEqual(imported, { imported: 1, conflicts: [] });
  const chat = await (await invoke({ action: 'chat', requestId: turn, message: '更新标题', images: [image] })).json();
  assert.equal(chat.needsConfirm, true);
  assert.equal(chat.preview.token, turn);
  const dedicatedKey = env.MYDESK_MODEL_KEY_ENCRYPTION_KEY_BASE64;
  const legacyKey = await crypto.subtle.importKey('raw', Buffer.from(dedicatedKey, 'base64'), 'AES-GCM', false, ['encrypt']);
  const legacyIv = Buffer.alloc(12, 12);
  const legacyCiphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv: legacyIv, additionalData: new TextEncoder().encode(owner),
  }, legacyKey, new TextEncoder().encode(key));
  ciphertext = ['v1', legacyIv.toString('base64'), Buffer.from(legacyCiphertext).toString('base64')].join('.');
  assert.equal((await invoke({ action: 'test' })).status, 200);

  env.MYDESK_MODEL_KEY_ENCRYPTION_KEY_BASE64 = 'malformed';
  assert.equal((await invoke({ action: 'configure', apiKey: key })).status, 503);
  delete env.MYDESK_MODEL_KEY_ENCRYPTION_KEY_BASE64;
  ciphertext = undefined;
  source = 'project';
  assert.equal((await invoke({ action: 'configure', apiKey: key })).status, 200);
  assert.equal((await invoke({ action: 'test' })).status, 200);
  env.MYDESK_MODEL_KEY_ENCRYPTION_KEY_BASE64 = dedicatedKey;
  assert.equal((await invoke({ action: 'test' })).status, 200);
});

test('Cloud profiles use the selected OpenAI-compatible model for tests and Agent chat', async (context) => {
  const endpoint = 'https://api.openai.com/v1/chat/completions';
  const openAIKey = 'sk-openai-fixture-token';
  let ciphertext = null;
  let failCAS = false;
  let calls = 0;
  const providerRequests = [];
  let committed;
  let history = [];
  let checkpoint = null;
  let simulateOverflow = false;
  let searchNext = false;
  globalThis.Deno = { env: { get: name => ({ SUPABASE_URL: root, SUPABASE_ANON_KEY: 'pub', SUPABASE_SERVICE_ROLE_KEY: 'service' })[name] } };
  context.after(() => { delete globalThis.Deno; });
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === root + '/auth/v1/user') return Response.json({ id: owner });
    if (url === root + '/rest/v1/rpc/mydesk_agent_model_profiles_internal') {
      const body = JSON.parse(init.body);
      assert.equal(body.p_expected, ciphertext);
      assert.ok(!init.body.includes(openAIKey));
      if (failCAS) return Response.json({ message: 'agent_profile_conflict' }, { status: 409 });
      ciphertext = body.p_ciphertext;
      return Response.json({ mode: 'confirm' });
    }
    if (url === root + '/rest/v1/rpc/mydesk_agent_context_internal') {
      const body = JSON.parse(init.body);
      assert.equal(body.p_user_id, owner);
      if (!body.p_checkpoint) return Response.json({ revision: 0, checkpoint });
      assert.equal(body.p_revision, 0);
      if (simulateOverflow) assert.equal(body.p_lease, lease);
      checkpoint = body.p_checkpoint;
      return Response.json({ ok: true });
    }
    if (url === root + '/rest/v1/rpc/mydesk_agent_archive_internal') {
      const { p_action: action, p_input: input } = JSON.parse(init.body);
      if (action === 'key') return Response.json({ ciphertext });
      if (action === 'config') return Response.json({ mode: 'confirm' });
      if (action === 'history') return Response.json({ items: input.modelContext ? history : history.map(({ promptRuntime, ...row }) => row), nextBefore: null });
      if (action === 'begin') return Response.json(committed ? { cached: committed } : { ciphertext, lease, userMsgId: owner, replyMsgId: turn });
      if (action === 'finish') { committed = input.result; return Response.json(committed); }
    }
    if (url === root + '/rest/v1/rpc/mydesk_snapshot') return Response.json(snapshot);
    if (url === root + '/rest/v1/rpc/mydesk_agent_history_search_internal') {
      assert.deepEqual(JSON.parse(init.body), { p_user_id: owner, p_query: '旧发布编号' });
      assert.equal(init.headers.Authorization, 'Bearer service');
      return Response.json({ items: [{ id: 'old-history-1', role: 'user', excerpt: '旧发布编号是 H-172。', truncated: false }], total: 1 });
    }
    assert.equal(url, endpoint);
    assert.equal(init.headers.Authorization, 'Bearer ' + openAIKey);
    assert.equal(init.redirect, 'error');
    const request = JSON.parse(init.body);
    assert.equal(request.model, 'gpt-5-mini');
    assert.ok(request.max_completion_tokens >= 256);
    assert.equal(request.max_tokens, undefined);
    assert.equal(request.temperature, undefined);
    assert.equal(request.thinking, undefined);
    calls++;
    if (request.tools) providerRequests.push(request);
    if (request.messages.at(-1)?.content?.includes('compaction engine')) {
      assert.equal(request.tools, undefined);
      assert.ok(request.messages.some(item => item.content?.includes('早期对话内容')));
      return Response.json({ choices: [{ message: { role: 'assistant', content: '过去的约束' } }],
        usage: { prompt_tokens: 140, completion_tokens: 12 } });
    }
    if (simulateOverflow && request.messages.some(item => item.content?.includes('早期对话内容'))) {
      return Response.json({ error: { message: "This model's maximum context length is 10240 tokens." } }, { status: 400 });
    }
    if (searchNext) {
      const result = request.messages.at(-1);
      if (result.role !== 'tool') return Response.json({ choices: [{ message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'recall', type: 'function', function: { name: 'search_chat_history', arguments: '{"query":"旧发布编号"}' } }] } }] });
      assert.match(result.content, /旧发布编号是 H-172。/);
      return Response.json({ choices: [{ message: { role: 'assistant', content: '旧发布编号是 H-172。' } }] });
    }
    if (request.stream) {
      assert.equal(request.stream_options.include_usage, true);
      return new Response([
        { choices: [{ delta: { content: 'OK ' + openAIKey.slice(0, 9) } }] },
        { choices: [{ delta: { content: openAIKey.slice(9) } }] },
        { choices: [{ finish_reason: 'stop', delta: {} }], usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 90 } } },
      ].map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] });
  });
  const invoke = body => handle(new Request('https://example.test/agent', {
    method: 'POST', headers: { Authorization: 'Bearer user' }, body: JSON.stringify(body),
  }));
  const profile = { provider: 'openai', model: 'gpt-5-mini', apiKey: openAIKey, contextPreset: 500000, baseUrl: 'http://127.0.0.1:5466' };
  const created = await (await invoke({ action: 'profile-save', profile })).json();
  assert.equal(created.current.baseUrl, 'https://api.openai.com/v1');
  assert.equal(created.current.contextPreset, 500000);
  assert.ok(!JSON.stringify(created).includes(openAIKey));
  const id = created.active;
  const sameProvider = { ...profile, apiKey: '' };
  assert.equal((await invoke({ action: 'test', id, profile: sameProvider })).status, 200);
  assert.equal((await invoke({ action: 'test', id, profile: { ...sameProvider, provider: 'openrouter' } })).status, 400);
  const request = { action: 'chat', requestId: turn, message: '你好', stream: true };
  const response = await invoke(request);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const raw = await response.text();
  assert.ok(!raw.includes(openAIKey));
  const events = raw.trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)));
  assert.ok(events.every(event => event.requestId === turn));
  assert.ok(events.some(event => event.phase === 'metrics' && event.metrics.estimated));
  assert.equal(events.filter(event => event.phase === 'delta').map(event => event.text).join(''), 'OK [已隐藏]');
  const chat = events.at(-1).result;
  assert.equal(chat.promptRuntime, undefined);
  assert.equal(chat.reply, 'OK [已隐藏]');
  assert.equal(chat.metrics.promptTokens, 120);
  assert.equal(chat.metrics.completionTokens, 9);
  assert.equal(chat.metrics.estimated, false);
  assert.ok(chat.metrics.contextTokens > 0);
  assert.equal(chat.metrics.cacheReadTokens, 90);
  assert.equal(chat.metrics.cacheKnownCalls, 1);
  assert.equal(chat.metrics.ttftSamples, 1);
  assert.equal(Object.values(chat.metrics.contextBreakdown).reduce((sum, count) => sum + count, 0), chat.metrics.contextTokens);
  assert.equal(chat.metrics.contextLimit, 400000);
  const replay = await (await invoke(request)).text();
  assert.equal(JSON.parse(replay.trim().slice(6)).result.reply, chat.reply);
  assert.ok(!replay.includes('promptRuntime'));
  assert.equal(calls, 2);
  history = [
    { id: owner, role: 'user', content: request.message, promptRuntime: committed.promptRuntime },
    { id: turn, role: 'assistant', content: chat.reply },
  ];
  committed = null;
  const distinctTurn = '12345678-0000-0000-0000-000000000004';
  assert.equal((await invoke({ ...request, requestId: distinctTurn, message: '第二轮', timeZone: 'Asia/Tokyo', stream: false })).status, 200);
  assert.deepEqual(providerRequests[1].messages.slice(0, 2), providerRequests[0].messages);
  assert.deepEqual(providerRequests[1].tools, providerRequests[0].tools);
  assert.match(providerRequests[1].messages.at(-1).content, /Asia\/Tokyo/);
  const visible = await (await invoke({ action: 'history', all: true, modelContext: true })).json();
  assert.equal(visible.items[0].content, '你好');
  assert.equal(visible.items[0].promptRuntime, undefined);
  history = [
    { id: 'old-u', role: 'user', content: '早期对话内容'.repeat(40) },
    { id: 'old-a', role: 'assistant', content: '较长的旧回复'.repeat(40) },
    { id: 'last-u', role: 'user', content: '最近的提问' },
    { id: 'last-a', role: 'assistant', content: '最近的回复' },
  ];
  const compacted = await (await invoke({ action: 'compact-context' })).json();
  assert.ok(compacted.saved && compacted.after < compacted.before);
  assert.deepEqual(checkpoint, { through: 'old-a', summary: '过去的约束' });
  assert.ok((await (await invoke({ action: 'history' })).json()).items[0].content.includes('早期对话内容'));
  assert.equal(calls, 4);
  committed = checkpoint = null;
  simulateOverflow = true;
  const afterOverflow = await (await invoke({ ...request, stream: false })).json();
  assert.equal(afterOverflow.metrics.contextLimit, 10240);
  assert.equal(afterOverflow.metrics.calls, 2);
  assert.ok(afterOverflow.metrics.compaction.after < afterOverflow.metrics.compaction.before);
  assert.equal(calls, 7, 'one rejected call, one summary and just one retry');
  searchNext = true;
  simulateOverflow = false;
  committed = null;
  const recalled = await (await invoke({ ...request, requestId: '12345678-0000-0000-0000-000000000005',
    message: '查一下旧发布编号', stream: false })).json();
  assert.equal(recalled.reply, '旧发布编号是 H-172。');
  assert.deepEqual(recalled.toolTrace, [{ name: 'search_chat_history', ok: true }]);
  assert.equal(recalled.preview, null);
  failCAS = true;
  assert.equal((await invoke({ action: 'profile-update', id, profile: sameProvider })).status, 409);
  failCAS = false;
  assert.equal((await (await invoke({ action: 'profile-select', id: '__offline__' })).json()).configured, false);
  assert.equal((await (await invoke({ action: 'profile-select', id })).json()).active, id);
  assert.equal((await (await invoke({ action: 'profile-remove', id })).json()).list.length, 0);
});
