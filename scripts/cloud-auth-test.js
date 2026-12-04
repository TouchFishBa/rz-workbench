'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CloudClient } = require('../renderer/cloud-client');
const { createCloudSessionStore } = require('../electron/cloud-session');

async function createClient(fetch) {
  const client = new CloudClient({
    MYDESK_CLOUD_CONFIG: { hosted: true, url: 'https://example.supabase.co', key: 'sb_publishable_test' },
    fetch,
  });
  await client.init();
  return client;
}

test('cloud client accepts streamed telemetry for the requested turn and returns its final result', async () => {
  const client = await createClient(async () => new Response([
    { requestId: 'another-turn', phase: 'metrics', metrics: { promptTokens: 999 } },
    { requestId: 'this-turn', phase: 'metrics', metrics: { promptTokens: 99 } },
    { requestId: 'this-turn', phase: 'delta', text: '你好' },
    { requestId: 'this-turn', phase: 'done', result: { reply: '你好', metrics: { promptTokens: 100 } } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }));
  client.session = {user:{id:'account'}, access_token:'access', refresh_token:'refresh', expires_at:Date.now()/1000+3600};
  const progress = [];
  const result = await client.assistant({ action: 'chat', requestId: 'this-turn', stream: true }, event => progress.push(event));
  assert.deepEqual(progress.map(event => event.phase), ['metrics', 'delta']);
  assert.equal(progress[0].metrics.promptTokens, 99);
  assert.equal(result.metrics.promptTokens, 100);
});

test('desktop streams Ollama and Claude with provider token counts', async t => {
  const { LLMClient } = require('../core/modules').WBCore.LLM;
  await t.test('Ollama JSON lines', async ctx => {
    ctx.mock.method(globalThis, 'fetch', async (_, request) => {
      assert.equal(JSON.parse(request.body).stream, true);
      return new Response([{ message: { content: '你好' } }, { done: true, eval_count: 8, eval_duration: 2e9, prompt_eval_count: 17 }]
        .map(frame => JSON.stringify(frame)).join('\n'), {headers:{'content-type':'application/x-ndjson'}});
    });
    const llm = new LLMClient({ provider:'ollama', serviceUrl:'http://127.0.0.1:11434', model:'fixture' });
    const deltas = [];
    const result = await llm.chat({ onDelta: text => deltas.push(text) });
    assert.deepEqual(deltas, ['你好']);
    assert.equal(result.metrics.promptTokens, 17);
    assert.equal(result.metrics.tokensPerSecond, 4);
    assert.equal(result.metrics.speedEstimated, false);
  });
  await t.test('Claude SSE and cached input', async ctx => {
    ctx.mock.method(globalThis, 'fetch', async (_, request) => {
      assert.equal(JSON.parse(request.body).stream, true);
      return new Response([
        {type:'message_start',message:{usage:{input_tokens:10,cache_read_input_tokens:30,output_tokens:0}}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'收到'}},
        {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}},
        {type:'message_stop'},
      ].map(frame=>`data: ${JSON.stringify(frame)}\n\n`).join(''), {headers:{'content-type':'text/event-stream'}});
    });
    const llm = new LLMClient({ provider:'claude', baseUrl:'https://api.anthropic.com', apiKey:'fixture', model:'fixture' });
    const deltas = [];
    const result = await llm.chat({ onDelta: text => deltas.push(text) });
    assert.deepEqual(deltas, ['收到']);
    assert.equal(result.metrics.promptTokens, 40);
    assert.equal(result.metrics.completionTokens, 5);
    assert.equal(result.metrics.estimated, false);
  });
});

test('Windows production migrates the old test project without reusing or sending its session', async () => {
  const production = 'https://official.supabase.co';
  const staging = 'https://staging.supabase.co';
  const custom = 'https://custom.supabase.co';
  const session = { user: { id: 'account' }, access_token: 'old-session', refresh_token: 'old-refresh' };
  for (const [savedUrl, expectedUrl, removesOverride] of [[staging, production, true], [custom, custom, false]]) {
    const storage = new Map([['mydesk.cloud.mode', 'cloud'], ['mydesk.cloud.connection', JSON.stringify({ url: savedUrl, key: 'sb_publishable_saved' })]]);
    const client = new CloudClient({
      MYDESK_CLOUD_CONFIG: { hosted: false, url: production, key: 'sb_publishable_dist', replaceDesktopConnectionFrom: staging },
      workbench: { async invoke(method) {
        if (method === 'cloud.mode.get') return { ok: true, data: 'cloud' };
        assert.equal(method, 'cloud.session.get');
        return { data: { url: staging, session } };
      } },
      localStorage: { getItem: key => storage.get(key), removeItem: key => storage.delete(key) },
      fetch() { assert.fail('The old session must never be sent'); },
    });
    await client.init();
    assert.equal(client.config.url, expectedUrl);
    assert.equal(client.hasSession, false);
    assert.equal(client.mode, 'cloud');
    assert.equal(client.needsDesktopEntry, true);
    assert.equal(storage.has('mydesk.cloud.connection'), !removesOverride);
  }
});

test('the first-run choice is explicit and scoped to the Windows workspace', async () => {
  const environment = saved => ({
    MYDESK_CLOUD_CONFIG: { hosted: false, url: 'https://example.supabase.co', key: 'sb_publishable_test' },
    localStorage: { getItem: key => key === 'mydesk.cloud.mode' ? 'local' : null },
    workbench: { async invoke(method, value) {
      if (method === 'cloud.mode.get') return { ok: true, data: saved.mode };
      if (method === 'cloud.mode.set') { saved.mode = value; return { ok: true }; }
      assert.equal(method, 'cloud.session.get');
      return { ok: true, data: null };
    } },
    fetch() { assert.fail('Offline entry must not use the network'); },
  });
  const installed = {};
  const portable = {};
  const first = new CloudClient(environment(installed));
  await first.init();
  assert.equal(first.mode, 'local');
  assert.equal(first.needsDesktopEntry, true);
  await first.setMode('local');
  assert.equal(first.needsDesktopEntry, false);
  const reopened = new CloudClient(environment(installed));
  await reopened.init();
  assert.equal(reopened.needsDesktopEntry, false);
  const separate = new CloudClient(environment(portable));
  await separate.init();
  assert.equal(separate.needsDesktopEntry, true);
});

test('installed and portable workspaces can sign in or out independently', (t) => {
  const parent = fs.realpathSync(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(parent, 'mydesk-session-test-'));
  t.after(() => {
    const real = fs.realpathSync(temp);
    assert.equal(path.dirname(real), parent);
    fs.rmSync(real, { recursive: true, force: true });
  });
  const create = scope => {
    const directory = path.join(temp, scope);
    fs.mkdirSync(directory);
    return createCloudSessionStore(directory, {
      isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v), decryptString: bytes => bytes.toString('utf8'),
    });
  };
  const installed = create('installed');
  const portable = create('portable');
  const record = id => ({ url: 'https://example.supabase.co', session: { user: { id }, access_token: 'access', refresh_token: 'refresh' } });
  assert.equal(installed.write(record('installed-user')), true);
  assert.equal(portable.read(), null);
  assert.equal(portable.write(record('portable-user')), true);
  assert.equal(installed.read().session.user.id, 'installed-user');
  assert.equal(portable.write(null), true);
  assert.equal(installed.read().session.user.id, 'installed-user');
});

test('localizes current and legacy Supabase auth errors', async () => {
  const responses = [
    [400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }],
    [400, { code: 400, msg: 'Invalid login credentials' }],
    [403, { code: 403, error_code: 'email_not_confirmed', msg: 'Email not confirmed' }],
    [429, { code: 429, error_code: 'over_email_send_rate_limit' }],
    [500, { code: 500, error_code: 'unexpected_failure', msg: 'Error sending confirmation email' }],
    [500, { code: 500, msg: 'Unexpected detail' }],
  ];
  const client = await createClient(async () => {
    const [status, body] = responses.shift();
    return Response.json(body, { status });
  });
  await assert.rejects(client.signIn('a@example.com', 'example-password'), {
    code: 'invalid_credentials', message: '邮箱或密码不正确', status: 400,
  });
  await assert.rejects(client.signIn('a@example.com', 'example-password'), {
    code: 'invalid_credentials', message: '邮箱或密码不正确', status: 400,
  });
  await assert.rejects(client.signIn('a@example.com', 'example-password'), { code: 'email_not_confirmed' });
  await assert.rejects(client.requestLoginCode('a@example.com'), { message: '邮件发送太频繁，请稍后重试' });
  await assert.rejects(client.resendSignupCode('a@example.com'), { message: '邮件发送失败，请稍后重试' });
  await assert.rejects(client.requestReset('a@example.com'), { message: '账号操作失败，请稍后重试' });
});

test('sends separate codes for login and signup, then verifies the complete code', async () => {
  const calls = [];
  const client = await createClient(async (url, request) => {
    const { pathname } = new URL(url);
    calls.push({ pathname, method: request.method, body: JSON.parse(request.body) });
    return Response.json(pathname.endsWith('/verify')
      ? { user: { id: 'account' }, access_token: 'access', refresh_token: 'refresh' }
      : {});
  });
  await client.requestLoginCode('a@example.com');
  assert.equal(client.hasSession, false);
  await client.resendSignupCode('a@example.com');
  await client.verifyEmail('a@example.com', '00123456');
  assert.equal(client.hasSession, true);
  assert.deepEqual(calls, [
    { pathname: '/auth/v1/otp', method: 'POST', body: { email: 'a@example.com', create_user: false } },
    { pathname: '/auth/v1/resend', method: 'POST', body: { email: 'a@example.com', type: 'signup' } },
    { pathname: '/auth/v1/verify', method: 'POST', body: { email: 'a@example.com', token: '00123456', type: 'email' } },
  ]);
});
