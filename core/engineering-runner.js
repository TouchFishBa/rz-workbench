'use strict';

const { isIPv4 } = require('node:net');

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MISSING_JOB = Symbol('missing runner job');
const URL_KEY = 'WORKBENCH_ENGINEERING_RUNNER_URL';
const TOKEN_KEY = 'WORKBENCH_ENGINEERING_RUNNER_TOKEN';

function runnerBase(value) {
  const invalid = () => new Error(`${URL_KEY} must be a loopback HTTP(S) URL without credentials, query, or fragment.`);
  // Check the original text as URL canonicalization drops empty credentials and separators.
  if (typeof value !== 'string' || !/^https?:\/\/[^/@?#\\]+(?:\/[^?#\\]*)?$/i.test(value) || /\s/.test(value)) {
    throw invalid();
  }
  let base;
  try {
    base = new URL(value);
  } catch {
    throw invalid();
  }
  // Use an address literal so a hosts-file entry cannot route the bearer token off-host.
  if (base.hostname === 'localhost') base.hostname = '127.0.0.1';
  if (base.hostname !== '[::1]' && !(isIPv4(base.hostname) && base.hostname.startsWith('127.'))) {
    throw invalid();
  }
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}/v1`;
}

function jobPath(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(id) || id === '.' || id === '..') {
    throw new Error('Invalid engineering runner job ID.');
  }
  return `/jobs/${id}`;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function readJson(response, signal) {
  if (!response.body) throw new Error('Engineering runner returned an empty response.');
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    throw new Error('Engineering runner response is too large.');
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let content = '';
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        throw new Error('Could not read the engineering runner response.');
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('Engineering runner response is too large.');
      try {
        content += decoder.decode(chunk.value, { stream: true });
      } catch {
        throw new Error('Engineering runner returned invalid UTF-8.');
      }
    }
    try {
      return JSON.parse(content + decoder.decode());
    } catch {
      throw new Error('Engineering runner returned invalid JSON.');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function createEngineeringRunner(env = process.env, { fetch = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (env[URL_KEY] == null || env[URL_KEY] === '') return null;
  const base = runnerBase(env[URL_KEY]);
  const token = env[TOKEN_KEY];
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error(`${TOKEN_KEY} must contain a valid bearer token.`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('Engineering runner timeout must be a positive number of milliseconds within timer range.');
  }
  if (typeof fetch !== 'function') throw new Error('Engineering runner requires a fetch implementation.');

  async function send(method, route, body, signal, allowMissing) {
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      connection: 'close',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetch(`${base}${route}`, { method, headers, body, signal, redirect: 'error' });
    } catch {
      throw new Error('Could not contact the engineering runner.');
    }
    if (!response || !Number.isInteger(response.status) || typeof response.headers?.get !== 'function') {
      throw new Error('Engineering runner returned an invalid HTTP response.');
    }
    if (signal.aborted || response.redirected || (response.status >= 300 && response.status < 400) || !response.ok) {
      if (response.body) void response.body.cancel().catch(() => {});
      if (signal.aborted) throw new Error('Engineering runner request canceled.');
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        throw new Error('Engineering runner redirect refused.');
      }
      if (allowMissing && response.status === 404) return MISSING_JOB;
      throw new Error(`Engineering runner returned HTTP ${response.status}.`);
    }
    return readJson(response, signal);
  }

  async function request(method, route, { body, signal, allowMissing } = {}) {
    const controller = new AbortController();
    const canceled = () => new Error('Engineering runner request canceled.');
    if (signal?.aborted) throw canceled();
    let rejectRequest;
    const interruption = new Promise((_, reject) => { rejectRequest = reject; });
    function interrupt(error) {
      rejectRequest(error);
      controller.abort();
    }
    const cancel = () => interrupt(canceled());
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => interrupt(new Error('Engineering runner request timed out.')), timeoutMs);
    try {
      return await Promise.race([interruption, send(method, route, body, controller.signal, allowMissing)]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async function jobRequest(method, id, options) {
    const snapshot = await request(method, jobPath(id), options);
    if (snapshot === MISSING_JOB) return null;
    if (!isObject(snapshot) || snapshot.id !== id ||
        !Number.isSafeInteger(snapshot.revision) || typeof snapshot.state !== 'string') {
      throw new Error('Invalid engineering runner job snapshot.');
    }
    if (typeof snapshot.detail === 'string') snapshot.detail = snapshot.detail.replaceAll(token, '[已隐藏]');
    return snapshot;
  }

  return {
    async probe({ signal } = {}) {
      const status = await request('GET', '/status', { signal });
      if (!isObject(status) || typeof status.id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(status.id) || status.id.includes(token) ||
          status.isolation !== 'hyper-v' || status.ready !== true) {
        throw new Error('Invalid engineering runner status. The Hyper-V runner must be ready.');
      }
      return { id: status.id };
    },
    async inspect(id, { signal } = {}) {
      return jobRequest('GET', id, { signal, allowMissing: true });
    },
    async start(job, { signal } = {}) {
      if (!isObject(job)) throw new Error('Invalid engineering runner job.');
      let body;
      try {
        body = JSON.stringify(job);
      } catch {
        throw new Error('Invalid engineering runner job body.');
      }
      return jobRequest('PUT', job.id, { body, signal });
    },
    async cancel(id, { signal } = {}) {
      return jobRequest('DELETE', id, { signal });
    },
  };
}

module.exports = { createEngineeringRunner };
