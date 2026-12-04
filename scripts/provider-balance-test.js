'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WBCore, createKernel } = require('../core/modules');
const B = WBCore.ProviderBalance;

test('provider balance uses official origins and keeps account balance, key limits and billing distinct', async () => {
  const values = [
    [{ provider: 'openai', apiKey: 'deepseek-fixture' }, 'https://api.deepseek.com/v1/chat/completions',
      'https://api.deepseek.com/user/balance', 'deepseek-fixture',
      { is_available: true, balance_infos: [{ total_balance: '12.34', currency: 'CNY', granted_balance: '0.10' }] },
      { kind: 'balance', provider: 'deepseek', amounts: [{ currency: 'CNY', value: 12.34 }], available: true }],
    [{ provider: 'openrouter', apiKey: 'model-fixture' }, 'https://openrouter.ai/api/v1',
      'https://openrouter.ai/api/v1/key', 'model-fixture', { data: { limit: 10, limit_remaining: 4.8, limit_reset: 'monthly' } },
      { kind: 'key-limit', provider: 'openrouter', currency: 'USD', limit: 10, remaining: 4.8, reset: 'monthly' }],
    [{ provider: 'openai', apiKey: 'model-fixture', balanceKey: 'management-fixture' }, 'https://openrouter.ai/api/v1',
      'https://openrouter.ai/api/v1/credits', 'management-fixture', { data: { total_credits: 60, total_usage: 8.5 } },
      { kind: 'balance', provider: 'openrouter', amounts: [{ currency: 'USD', value: 51.5 }] }],
  ];
  for (const [profile, endpoint, expectedUrl, key, data, expected] of values) {
    const result = await B.query(profile, endpoint, async (url, options) => {
      assert.equal(url, expectedUrl);
      assert.equal(options.headers.Authorization, 'Bearer ' + key);
      assert.equal(options.redirect, 'error');
      return Response.json(data);
    });
    assert.deepEqual(result, expected);
  }
  const never = () => assert.fail('No balance call should be made');
  assert.equal(await B.query({ provider: 'openai' }, 'https://api.deepseek.com.fixture.invalid', never), null);
  assert.equal(await B.query({ provider: 'llamacpp' }, 'https://api.deepseek.com', never), null);
  assert.equal(await B.query({ provider: 'openai' }, 'https://someone@api.deepseek.com', never), null);
  assert.deepEqual(await B.query({ provider: 'openai' }, 'https://api.openai.com', never), { kind: 'billing', provider: 'openai' });
  assert.deepEqual(await B.query({ provider: 'claude' }, 'https://api.anthropic.com', never), { kind: 'billing', provider: 'claude' });
  const noLimit = await B.query({ provider: 'openrouter', apiKey: 'model-fixture' }, 'https://openrouter.ai',
    async () => Response.json({ data: { limit: null, limit_remaining: null } }));
  assert.equal(noLimit.limit, null);
});

test('a turn refresh is queued behind an initial balance request and a failure keeps the last successful value', async () => {
  const cache = new B.Cache();
  const type = { kind: 'balance', provider: 'deepseek' };
  let begin;
  const load = () => new Promise(resolve => { begin = resolve; });
  const initial = cache.read('profile', type, load);
  assert.equal(cache.read('profile', type, load), initial);
  const failed = cache.read('profile', type, async () => { throw new Error('failure'); }, true);
  await Promise.resolve();
  begin({ ...type, amounts: [{ currency: 'CNY', value: 20 }] });
  const success = await initial;
  const stale = await failed;
  assert.equal(success.state, 'ready');
  assert.equal(stale.state, 'stale');
  assert.equal(stale.updatedAt, success.updatedAt);
  assert.deepEqual(stale.amounts, success.amounts);
  const recovered = await cache.read('profile', type, async () => ({ ...type, amounts: [{ currency: 'CNY', value: 19 }] }), true);
  assert.equal(recovered.amounts[0].value, 19);
  assert.equal(recovered.state, 'ready');
});

test('Windows stores the management Key separately, refreshes by active credentials and clears it on key replacement', async t => {
  let secrets = {};
  const vault = {
    read: () => structuredClone(secrets),
    write: value => { secrets = value || {}; return true; },
  };
  const adapter = new WBCore.Storage.MemoryAdapter();
  const kernel = createKernel({ adapter, host: { balanceKeys: vault }, seedSamples: false });
  t.after(() => kernel.destroy());
  const main = { provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'fixture', apiKey: 'sk-normal-model-fixture' };
  const key = 'sk-management-fixture-only';
  const { active: first } = kernel.agent.saveProfile('first', { ...main, balanceKey: key });
  assert.ok(kernel.agent.getProfile(first).hasBalanceKey);
  assert.ok(!JSON.stringify(kernel.agent.getProfile(first)).includes(key));
  assert.ok(!adapter.get('agent_profiles').includes(key));
  assert.ok(!adapter.get('agent_config').includes(key));
  const { active: second } = kernel.agent.saveProfile('second', { ...main, apiKey: 'sk-other-model-fixture' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    if (url.endsWith('/credits')) return Response.json({ data: { total_credits: 101, total_usage: 2 } });
    return Response.json({ data: { limit: 17, limit_remaining: 15 } });
  });
  const invoke = (profileId, refresh = false) => WBCore.RPC.handle(kernel, 'agent.balance', { profileId, refresh });
  assert.equal((await invoke(first)).data, null);
  assert.equal((await invoke(second)).data.remaining, 15);
  kernel.agent.switchProfile(first);
  assert.equal((await invoke(first, true)).data.amounts[0].value, 99);
  assert.deepEqual(calls, [
    ['https://openrouter.ai/api/v1/key', 'Bearer sk-other-model-fixture'],
    ['https://openrouter.ai/api/v1/credits', 'Bearer ' + key],
  ]);
  assert.equal((await WBCore.RPC.handle(kernel, 'agent.balance', { actor: 'agent' })).error.code, 'PERMISSION_DENIED');
  kernel.agent.updateProfile(first, { apiKey: 'sk-replacement-fixture' });
  assert.equal(kernel.agent.getProfile(first).hasBalanceKey, false);
  assert.equal((await invoke(first, true)).data.kind, 'key-limit');
});
