'use strict';

;(function (root) {
  const ns = (root.WBCore ||= {});
  const endpoints = {
    'https://api.deepseek.com': 'deepseek',
    'https://openrouter.ai': 'openrouter',
    'https://api.openai.com': 'openai',
    'https://api.anthropic.com': 'claude',
  };
  const billing = {
    openai: 'https://platform.openai.com/settings/organization/billing/overview',
    claude: 'https://platform.claude.com/settings/billing',
  };
  const labels = { deepseek: 'DeepSeek', openrouter: 'OpenRouter', openai: 'OpenAI', claude: 'Claude' };

  function providerFor(provider, endpoint) {
    if (!['openai', 'deepseek', 'openrouter', 'claude'].includes(provider)) return null;
    try {
      const url = new URL(endpoint);
      if (url.username || url.password || url.search || url.hash) return null;
      const resolved = endpoints[url.origin] || null;
      return provider === 'openai' || provider === resolved ? resolved : null;
    } catch { return null; }
  }

  function descriptor(provider, endpoint, hasBalanceKey = false) {
    const name = providerFor(provider, endpoint);
    if (!name) return null;
    return { provider: name, kind: billing[name] ? 'billing' : name === 'openrouter' && !hasBalanceKey ? 'key-limit' : 'balance' };
  }

  function normalizeManagementKey(value) {
    if (typeof value !== 'string') throw new Error('OpenRouter 管理 Key 格式无效');
    const key = value.trim();
    if (key && !/^[A-Za-z0-9._-]{12,512}$/.test(key)) throw new Error('OpenRouter 管理 Key 格式无效');
    return key;
  }

  const number = value => typeof value === 'number' && Number.isFinite(value);
  const failed = () => new Error('暂时无法查询 API 余额或额度');
  const amount = (value, currency) => ({ value, currency });
  async function query(profile, endpoint, fetcher = root.fetch) {
    const type = descriptor(profile.provider, endpoint, Boolean(profile.balanceKey));
    if (!type || type.kind === 'billing') return type;
    const deepseek = type.provider === 'deepseek';
    const credits = !deepseek && type.kind === 'balance';
    const url = deepseek ? 'https://api.deepseek.com/user/balance'
      : credits ? 'https://openrouter.ai/api/v1/credits' : 'https://openrouter.ai/api/v1/key';
    const key = credits ? profile.balanceKey : profile.apiKey;
    if (!key) throw failed();
    let data;
    try {
      const response = await fetcher(url, { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(6500) });
      if (!response.ok || response.redirected) {
        await response.body?.cancel().catch(() => {});
        throw failed();
      }
      data = await response.json();
    } catch { throw failed(); }
    if (deepseek) {
      const rows = data?.balance_infos;
      if (typeof data?.is_available !== 'boolean' || !Array.isArray(rows) || !rows.length || rows.length > 2 ||
        rows.some(row => !['CNY', 'USD'].includes(row?.currency) || typeof row.total_balance !== 'string' ||
          !/^-?\d+(?:\.\d+)?$/.test(row.total_balance) || !number(Number(row.total_balance)))) throw failed();
      return { ...type, amounts: rows.map(row => amount(Number(row.total_balance), row.currency)), available: data.is_available };
    }
    const details = data?.data;
    if (credits) {
      if (!number(details?.total_credits) || !number(details?.total_usage)) throw failed();
      const value = details.total_credits - details.total_usage;
      if (!number(value)) throw failed();
      return { ...type, amounts: [amount(value, 'USD')] };
    }
    const limit = details?.limit, remaining = details?.limit_remaining;
    if ((limit !== null && !number(limit)) || (remaining !== null && !number(remaining)) ||
      ((limit === null) !== (remaining === null))) throw failed();
    return { ...type, limit, remaining, currency: 'USD',
      reset: ['daily', 'weekly', 'monthly'].includes(details.limit_reset) ? details.limit_reset : null };
  }

  class Cache {
    constructor() { this.entries = new Map(); }
    clear() { this.entries.clear(); }
    read(key, type, load, refresh = false) {
      if (!type || type.kind === 'billing') return Promise.resolve(type);
      let entry = this.entries.get(key);
      if (!entry) {
        if (this.entries.size >= 48) this.entries.delete(this.entries.keys().next().value);
        this.entries.set(key, entry = {});
      }
      if (entry.pending && !refresh) return entry.pending;
      if (!refresh && entry.result?.checkedAt > Date.now() - 30_000) return Promise.resolve(entry.result);
      // A completed turn must read again even when the initial query started before it.
      const pending = Promise.resolve(entry.pending).then(async () => {
        try {
          const value = await load();
          if (value?.provider !== type.provider || value.kind !== type.kind) throw failed();
          const now = Date.now();
          entry.good = { ...value, updatedAt: now };
          entry.result = { ...entry.good, checkedAt: now, state: 'ready' };
        } catch {
          entry.result = { ...type, ...entry.good, checkedAt: Date.now(), state: entry.good ? 'stale' : 'error' };
        }
        return entry.result;
      }).finally(() => { if (entry.pending === pending) entry.pending = null; });
      entry.pending = pending;
      return pending;
    }
  }

  ns.ProviderBalance = Object.freeze({ providerFor, descriptor, normalizeManagementKey, query, Cache, labels, billing });
})(globalThis);
