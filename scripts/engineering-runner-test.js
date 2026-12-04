'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { createEngineeringRunner } = require('../core/engineering-runner');

const token = 'fixture-runner-secret';
const env = {
  WORKBENCH_ENGINEERING_RUNNER_URL: 'http://127.0.0.1:8765/runner/',
  WORKBENCH_ENGINEERING_RUNNER_TOKEN: token,
};
const status = { id: 'local-runner', isolation: 'hyper-v', ready: true };
const snapshot = { id: 'job-1', revision: 2, state: 'running', detail: { step: 'build' } };
const json = (value, options) => new Response(JSON.stringify(value), options);

test('returns null with no runner endpoint configured', () => {
  assert.equal(createEngineeringRunner({}), null);
});

test('requires a loopback endpoint and a valid host token without exposing config values', () => {
  const invalidUrls = [
    'https://runner.example',
    'http://localhost.runner.example',
    'http://0.0.0.0',
    'http://[::]',
    'http://192.168.1.2',
    'file:///runner',
    'http://127.0.0.1?',
    'http://127.0.0.1#',
    'http://@127.0.0.1',
    'http://fixture-runner-secret@127.0.0.1',
  ];
  for (const url of invalidUrls) {
    assert.throws(() => createEngineeringRunner({ ...env, WORKBENCH_ENGINEERING_RUNNER_URL: url }), (error) => {
      return /loopback/i.test(error.message) && !String(error).includes(token);
    });
  }
  for (const value of [undefined, '', 'fixture-runner-secret\r\nOther: value']) {
    assert.throws(() => createEngineeringRunner({ ...env, WORKBENCH_ENGINEERING_RUNNER_TOKEN: value }), (error) => {
      return /WORKBENCH_ENGINEERING_RUNNER_TOKEN/.test(error.message) && !String(error).includes(token);
    });
  }
});

test('uses authenticated versioned job endpoints and keeps the submitted job unchanged', async () => {
  const calls = [];
  const runner = createEngineeringRunner(env, {
    fetch: async (url, init) => {
      calls.push([String(url), init]);
      return json(String(url).endsWith('/status') ? status : snapshot);
    },
  });
  const job = Object.freeze({ id: 'job-1', instruction: 'build', repository: Object.freeze({ branch: 'main' }) });
  assert.deepEqual(await runner.probe(), { id: 'local-runner' });
  assert.deepEqual(await runner.inspect(job.id), snapshot);
  assert.deepEqual(await runner.start(job), snapshot);
  assert.deepEqual(await runner.start(job), snapshot);
  assert.deepEqual(await runner.cancel(job.id), snapshot);

  assert.deepEqual(calls.map(([url, options]) => [new URL(url).pathname, options.method]), [
    ['/runner/v1/status', 'GET'],
    ['/runner/v1/jobs/job-1', 'GET'],
    ['/runner/v1/jobs/job-1', 'PUT'],
    ['/runner/v1/jobs/job-1', 'PUT'],
    ['/runner/v1/jobs/job-1', 'DELETE'],
  ]);
  for (const [url, options] of calls) {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:8765');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${token}`);
    assert.equal(new Headers(options.headers).get('connection'), 'close');
  }
  assert.equal(calls[2][1].body, calls[3][1].body);
  assert.deepEqual(JSON.parse(calls[2][1].body), job);
});

test('accepts loopback IPs and keeps localhost on an IP literal', async () => {
  for (const [host, expected] of [
    ['127.7.8.9', '127.7.8.9'],
    ['[::1]', '[::1]'],
    ['localhost', '127.0.0.1'],
  ]) {
    const runner = createEngineeringRunner({ ...env, WORKBENCH_ENGINEERING_RUNNER_URL: `https://${host}` }, {
      fetch: async (url) => {
        assert.equal(new URL(url).hostname, expected);
        return json(status);
      },
    });
    assert.deepEqual(await runner.probe(), { id: status.id });
  }
});

test('rejects unready or unverified runner status', async () => {
  for (const value of [{ ...status, ready: false }, { ...status, isolation: 'host' }, { ...status, id: '' }, []]) {
    const runner = createEngineeringRunner(env, { fetch: async () => json(value) });
    await assert.rejects(runner.probe(), /runner status/i);
  }
});

test('successful responses cannot reflect the runner token into a displayed detail or persisted runner ID', async () => {
  const runner = createEngineeringRunner(env, {
    fetch: async (url) => json(String(url).endsWith('/status')
      ? { ...status, id: token }
      : { ...snapshot, detail: `Authorization: Bearer ${token}` }),
  });
  await assert.rejects(runner.probe(), (error) => !String(error).includes(token));
  assert.equal((await runner.inspect(snapshot.id)).detail, 'Authorization: Bearer [已隐藏]');
});

test('returns null on inspection of an absent job and requires a snapshot for cancellation', async () => {
  const runner = createEngineeringRunner(env, { fetch: async () => json({}, { status: 404 }) });
  assert.equal(await runner.inspect('job-1'), null);
  await assert.rejects(runner.cancel('job-1'), /404/);
  const invalid = createEngineeringRunner(env, { fetch: async () => json(null) });
  await assert.rejects(invalid.inspect('job-1'), /job snapshot/i);
});

test('rejects job IDs that can change the request path and snapshots with the wrong shape', async () => {
  const runner = createEngineeringRunner(env, { fetch: async () => assert.fail('should never call fetch') });
  for (const id of ['', '.', '..', '../status', 'first/second', 'job%2f1']) {
    await assert.rejects(runner.inspect(id), /job ID/i);
  }
  for (const value of [{ ...snapshot, id: 'other' }, { ...snapshot, revision: '2' }, { ...snapshot, state: null }, []]) {
    const bad = createEngineeringRunner(env, { fetch: async () => json(value) });
    await assert.rejects(bad.inspect(snapshot.id), /job snapshot/i);
  }
});

test('rejects redirects and does not expose remote errors or malformed response content', async () => {
  for (const fetch of [
    async () => new Response(null, { status: 307, headers: { location: 'https://remote.example' } }),
    async () => new Response(token, { status: 503 }),
    async () => new Response(token),
    async () => { throw new Error(token); },
  ]) {
    const runner = createEngineeringRunner(env, { fetch });
    await assert.rejects(runner.probe(), (error) => /runner/i.test(error.message) && !String(error).includes(token));
  }
});

test('rejects declared and streamed oversized responses and releases the body', async () => {
  for (const headers of [{ 'content-length': '70000' }, {}]) {
    let canceled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() { canceled = true; },
    });
    const runner = createEngineeringRunner(env, { fetch: async () => new Response(body, { headers }) });
    await assert.rejects(runner.probe(), /response.*large/i);
    assert.equal(canceled, true);
  }
});

test('bounds slow response headers and slow response bodies', async () => {
  const timeouts = [
    async () => new Promise(() => {}),
    async () => new Response(new ReadableStream({ start() {} })),
  ];
  for (const fetch of timeouts) {
    const runner = createEngineeringRunner(env, { fetch, timeoutMs: 20 });
    await assert.rejects(runner.probe(), /timed out/i);
  }
});

test('propagates caller cancellation to fetch and discards the caller abort reason', async () => {
  const controller = new AbortController();
  let requestSignal;
  const runner = createEngineeringRunner(env, {
    fetch: async (_url, { signal }) => {
      requestSignal = signal;
      return new Promise(() => {});
    },
  });
  const pending = runner.probe({ signal: controller.signal });
  controller.abort(new Error(token));
  await assert.rejects(pending, (error) => /cancel/i.test(error.message) && !String(error).includes(token));
  assert.equal(requestSignal.aborted, true);
});

test('native fetch sends the token over loopback and refuses to follow a redirect', async (t) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization, connection: request.headers.connection });
    if (request.url === '/v1/status') {
      response.writeHead(307, { location: '/unexpected' });
    }
    response.end(JSON.stringify(status));
  });
  t.after(() => server.close());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const runner = createEngineeringRunner({
    ...env,
    WORKBENCH_ENGINEERING_RUNNER_URL: `http://127.0.0.1:${server.address().port}`,
  });
  await assert.rejects(runner.probe(), /runner/i);
  assert.deepEqual(requests, [{ path: '/v1/status', authorization: `Bearer ${token}`, connection: 'close' }]);
});
