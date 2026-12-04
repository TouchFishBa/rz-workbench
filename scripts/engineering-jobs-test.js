'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { WBCore: W } = require('../core/modules');

const scope = { userId: 'local-user', workspaceId: 'default' };
const request = { goal: '更新验收页面', acceptance: '页面能正常打开' };

function fixture(adapter = new W.Storage.MemoryAdapter(), runner = null, options = {}) {
  const { EngineeringJobs } = require('../core/engineering-jobs');
  return new EngineeringJobs({ adapter, runner, ...options });
}

function applicationFixture(t) {
  const { EngineeringWorkspaces } = require('../core/engineering-workspaces');
  const fsParent = fs.realpathSync.native(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(fsParent, 'wb-apply-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(temp)), fsParent);
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const folder = path.join(temp, 'project');
  const root = path.join(temp, 'workspaces');
  const control = path.join(temp, 'jobs');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'a.txt'), 'original');
  fs.writeFileSync(path.join(folder, 'b.txt'), 'baseline');
  const workspaces = new EngineeringWorkspaces({ root });
  const adapter = new W.Storage.FsAdapter(control);
  const jobs = fixture(adapter, null, { workspaces, localChecks: {
    async run() { return { state: 'passed', checked: 2, failed: 0, issues: [] }; },
  } });
  const { id, workspace } = jobs.create({ ...request, folder }, scope);
  const edits = ['a.txt', 'b.txt'].map((name) => ({ path: name, text: 'candidate', expectedSha256: workspaces.read(id, { path: name }).sha256 }));
  const { revision } = jobs.files(id, 'patch', { revision: workspace.revision, changes: edits }, scope);
  const review = () => jobs.applyWorkspace(id, scope, 'applyPreview', { revision });
  const apply = (confirmation) => jobs.applyWorkspace(id, scope, 'apply', { revision, confirmation });
  return { folder, workspaces, jobs, adapter, id, revision, control, root, review, apply };
}

test('Windows durable application records survive a transient sharing violation', { skip: process.platform !== 'win32' }, (t) => {
  const { adapter } = applicationFixture(t);
  let failures = 0;
  adapter.fs = { ...fs, renameSync(from, to) {
    if (failures++ === 0) throw Object.assign(new Error('transient sharing violation'), { code: 'EPERM' });
    fs.renameSync(from, to);
  } };
  adapter.set('apply_record_test', 'revision two');
  assert.equal(adapter.get('apply_record_test'), 'revision two');
  assert.equal(failures, 2);
});

test('application requires an exact passed current revision and reports drift before writing', async (t) => {
  const { folder, jobs, id, revision, review, apply } = applicationFixture(t);
  const read = (name) => fs.readFileSync(path.join(folder, name), 'utf8');
  assert.equal(review().state, 'unverified');
  assert.throws(() => apply('unverified'), { code: 'CONFLICT' });
  assert.throws(() => jobs.applyWorkspace(id, { ...scope, userId: 'other' }, 'applyPreview', { revision }), { code: 'NOT_FOUND' });
  const passed = await jobs.check(id, revision, scope);
  assert.equal(passed.state, 'passed');
  const preview = review();
  assert.equal(preview.state, 'ready');
  assert.deepEqual(preview.counts, { added: 0, modified: 2, deleted: 0 });
  fs.writeFileSync(path.join(folder, 'b.txt'), 'concurrent edit');
  assert.equal(review().state, 'conflict');
  assert.throws(() => apply(preview.confirmation), { code: 'CONFLICT' });
  assert.equal(read('a.txt'), 'original');
  assert.equal(read('b.txt'), 'concurrent edit');
  fs.writeFileSync(path.join(folder, 'b.txt'), 'baseline');
  const receipt = apply(preview.confirmation);
  assert.equal(receipt.state, 'applied');
  assert.equal(receipt.candidateId, passed.candidateId);
  assert.deepEqual(apply(preview.confirmation), receipt);
  assert.equal(read('a.txt'), 'candidate');
  assert.equal(read('b.txt'), 'candidate');
  assert.deepEqual(jobs.files(id, 'diff', {}, scope).items, []);
  const updated = jobs.files(id, 'patch', { revision, changes: [
    { path: 'a.txt', expectedSha256: jobs.files(id, 'read', { path: 'a.txt' }, scope).sha256, text: 'unverified later' },
  ] }, scope);
  assert.equal(jobs.applyWorkspace(id, scope, 'applyPreview', { revision: updated.revision }).state, 'unverified');
});

test('partial write failure rolls back, and a stopped host can resume a pending recovery', async (t) => {
  const { folder, workspaces, jobs, adapter, id, revision, root, control, review, apply } = applicationFixture(t);
  const first = path.join(folder, 'a.txt');
  const second = path.join(folder, 'b.txt');
  await jobs.check(id, revision, scope);
  const { confirmation } = review();
  const createWriter = workspaces.applicationWriter.bind(workspaces);
  workspaces.applicationWriter = (...args) => {
    const write = createWriter(...args);
    return (step, options) => {
      if (step.path === 'b.txt' && !options.reverse) throw new Error('injected write failure');
      return write(step, options);
    };
  };
  assert.equal(apply(confirmation).state, 'rolled_back');
  assert.equal(fs.readFileSync(first, 'utf8'), 'original');
  assert.equal(fs.readFileSync(second, 'utf8'), 'baseline');
  workspaces.applicationWriter = createWriter;

  const child = spawnSync(process.execPath, ['-e', `
    const { EngineeringJobs } = require(${JSON.stringify(require.resolve('../core/engineering-jobs'))});
    const { EngineeringWorkspaces } = require(${JSON.stringify(require.resolve('../core/engineering-workspaces'))});
    const { WBCore } = require(${JSON.stringify(require.resolve('../core/modules'))});
    const workspaces = new EngineeringWorkspaces({ root: ${JSON.stringify(root)} });
    const make = workspaces.applicationWriter.bind(workspaces);
    workspaces.applicationWriter = (...args) => {
      const write = make(...args);
      return (step, options) => {
        if (step.path === 'b.txt') process.exit(42);
        return write(step, options);
      };
    };
    const adapter = new WBCore.Storage.FsAdapter(${JSON.stringify(control)});
    const jobs = new EngineeringJobs({ adapter, workspaces });
    jobs.applyWorkspace(${JSON.stringify(id)}, ${JSON.stringify(scope)}, 'apply', ${JSON.stringify({ revision, confirmation })});
  `], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 42, child.stderr);
  assert.equal(fs.readFileSync(first, 'utf8'), 'candidate');
  const restarted = fixture(adapter, null, { workspaces });
  assert.equal(restarted.applyWorkspace(id, scope, 'applyPreview', { revision }).state, 'interrupted');
  fs.writeFileSync(first, 'unrelated editor');
  assert.equal(restarted.applyWorkspace(id, scope, 'recoverApply').state, 'interrupted');
  assert.equal(fs.readFileSync(first, 'utf8'), 'unrelated editor');
  fs.writeFileSync(first, 'candidate');
  assert.equal(restarted.applyWorkspace(id, scope, 'recoverApply').state, 'rolled_back');
  assert.equal(fs.readFileSync(first, 'utf8'), 'original');
  assert.equal(fs.readFileSync(second, 'utf8'), 'baseline');
  assert.equal(restarted.applyWorkspace(id, scope, 'applyPreview', { revision }).state, 'ready');
});

function runnerFixture(id = 'vm-host-1') {
  const jobs = new Map();
  const calls = [];
  return {
    calls, jobs,
    async probe() { return { id }; },
    async inspect(jobId) { calls.push(['inspect', jobId]); return jobs.get(jobId) || null; },
    async start(job) {
      calls.push(['start', job.id]);
      if (!jobs.has(job.id)) jobs.set(job.id, { id: job.id, revision: 1, state: 'running' });
      return jobs.get(job.id);
    },
    async cancel(jobId) {
      calls.push(['cancel', jobId]);
      const current = jobs.get(jobId);
      const result = { id: jobId, revision: (current?.revision || 0) + 1, state: 'cancelled' };
      jobs.set(jobId, result);
      return result;
    },
  };
}

test('a task survives reopening when no isolated runner is configured', async () => {
  const store = new W.Storage.MemoryAdapter();
  const task = fixture(store).create(request, scope);
  assert.equal(task.state, 'waiting_runner');
  const restarted = fixture(store);
  assert.equal(restarted.list(scope).items[0].id, task.id);
  assert.deepEqual(restarted.list({ ...scope, userId: 'another-user' }).items, []);
  assert.throws(() => restarted.cancel(task.id, { ...scope, userId: 'another-user' }), { code: 'NOT_FOUND' });
  assert.equal((await restarted.reconcile(task.id, scope)).state, 'waiting_runner');
});

test('recovery checks an ambiguous launch before retrying it', async () => {
  const store = new W.Storage.MemoryAdapter();
  const runner = runnerFixture();
  const start = runner.start;
  runner.start = async (job) => { await start(job); throw new Error('simulated lost response'); };
  const jobs = fixture(store, runner);
  const task = jobs.create(request, scope);
  assert.equal((await jobs.reconcile(task.id, scope)).state, 'waiting_runner');
  assert.equal((await fixture(store, runner).reconcile(task.id, scope)).state, 'running');
  assert.equal(runner.calls.filter(([action]) => action === 'start').length, 1);
  const replacement = runnerFixture('replacement');
  assert.equal((await fixture(store, replacement).reconcile(task.id, scope)).state, 'waiting_runner');
  assert.deepEqual(replacement.calls, []);
});

test('cancelling while a task has no runner prevents later dispatch', async () => {
  const store = new W.Storage.MemoryAdapter();
  const initial = fixture(store);
  const task = initial.create(request, scope);
  assert.equal(initial.cancel(task.id, scope).state, 'cancelled');
  const runner = runnerFixture();
  assert.equal((await fixture(store, runner).reconcile(task.id, scope)).state, 'cancelled');
  assert.deepEqual(runner.calls, []);
});

test('cancellation remains pending through a lost response and resumes by checking the remote state', async () => {
  const store = new W.Storage.MemoryAdapter();
  const runner = runnerFixture();
  const jobs = fixture(store, runner);
  const task = jobs.create(request, scope);
  await jobs.reconcile(task.id, scope);
  const cancel = runner.cancel;
  runner.cancel = async (id) => { await cancel(id); throw new Error('simulated lost response'); };
  assert.equal(jobs.cancel(task.id, scope).state, 'cancelling');
  assert.equal((await jobs.reconcile(task.id, scope)).state, 'cancelling');
  assert.equal((await fixture(store, runner).reconcile(task.id, scope)).state, 'cancelled');
  assert.equal(runner.calls.filter(([action]) => action === 'cancel').length, 1);
});

test('a pending cancellation is reissued when the runner no longer sees the task', async () => {
  const store = new W.Storage.MemoryAdapter();
  const runner = runnerFixture();
  const jobs = fixture(store, runner);
  const task = jobs.create(request, scope);
  await jobs.reconcile(task.id, scope);
  const cancel = runner.cancel;
  runner.cancel = async (id) => {
    const current = { ...runner.jobs.get(id), state: 'cancelling', revision: 2 };
    runner.jobs.set(id, current);
    return current;
  };
  jobs.cancel(task.id, scope);
  assert.equal((await jobs.reconcile(task.id, scope)).state, 'cancelling');
  runner.jobs.delete(task.id);
  runner.cancel = async (id) => { await cancel(id); return { id, revision: 3, state: 'cancelled' }; };
  assert.equal((await fixture(store, runner).reconcile(task.id, scope)).state, 'cancelled');
});

test('the task list keeps every unfinished task available for cancellation', () => {
  const jobs = fixture();
  for (let i = 0; i < 51; i++) jobs.create(request, scope);
  assert.equal(jobs.list(scope).items.length, 51);
});

test('a task with a folder delivers its frozen workspace to the runner without the host path', async () => {
  const store = new W.Storage.MemoryAdapter();
  const runner = runnerFixture();
  const workspaces = new Map();
  const snapshot = { baselineId: 'sha256-fixture', files: [{ path: 'main.js', sha256: 'digest', contentBase64: 'YQ==' }] };
  const service = {
    capture(id, sourceDir) { workspaces.set(id, { sourceDir, baselineId: snapshot.baselineId, revision: 0, fileCount: 1 }); },
    info(id) { return workspaces.get(id) || null; },
    bundle() { return snapshot; },
  };
  const taskService = fixture(store, runner, { workspaces: service });
  const folder = path.join(os.tmpdir(), 'private-host-directory');
  const start = runner.start;
  runner.start = async (job) => {
    assert.deepEqual(job.workspace, snapshot);
    assert.equal(JSON.stringify(job).includes('private-host-directory'), false);
    return start(job);
  };
  assert.throws(() => taskService.create(request, scope), { code: 'INVALID_PARAMS' });
  const task = taskService.create({ ...request, folder }, scope);
  assert.equal(task.workspace.sourceDir, folder);
  assert.equal((await taskService.reconcile(task.id, scope)).state, 'running');
});

test('a task storage failure leaves no unowned folder snapshot', () => {
  const store = new W.Storage.MemoryAdapter();
  store.create = () => { throw new Error('task journal unavailable'); };
  let captured = false;
  const jobs = fixture(store, null, { workspaces: { capture() { captured = true; } } });
  assert.throws(() => jobs.create({ ...request, folder: path.join(os.tmpdir(), 'snapshot-fixture') }, scope), /task journal unavailable/);
  assert.equal(captured, false);
});

test('a queued task from before folder support can attach a snapshot before dispatch', async () => {
  const store = new W.Storage.MemoryAdapter();
  const old = fixture(store).create(request, scope);
  const runner = runnerFixture();
  const workspaces = new Map();
  const service = {
    capture(id, sourceDir) { workspaces.set(id, { sourceDir, baselineId: 'old', revision: 0, fileCount: 0 }); },
    info(id) { return workspaces.get(id) || null; },
    bundle() { return { baselineId: 'old', files: [] }; },
  };
  const jobs = fixture(store, runner, { workspaces: service });
  assert.equal((await jobs.reconcile(old.id, scope)).state, 'waiting_workspace');
  assert.deepEqual(runner.calls, []);
  const bound = jobs.attach(old.id, path.join(os.tmpdir(), 'legacy-task-folder'), scope);
  assert.equal(bound.workspace.fileCount, 0);
  assert.equal((await jobs.reconcile(old.id, scope)).state, 'running');
});

test('the configured model can edit only the explicitly selected task candidate', async () => {
  const workspaces = new Map();
  const operations = [];
  const service = {
    capture(id, sourceDir) { workspaces.set(id, { sourceDir, baselineId: 'fixture', revision: 1, fileCount: 1 }); },
    info(id) { return workspaces.get(id) || null; },
    search(id, options) { operations.push([id, 'search', options]); return { revision: 1, items: [{ path: 'main.js', line: 1 }] }; },
    read(id, options) { operations.push([id, 'read', options]); return { path: options.path, revision: 1, sha256: 'original', content: 'before' }; },
    patch(id, options) {
      operations.push([id, 'patch', options]);
      assert.equal(options.revision, 1);
      assert.equal(options.changes[0].expectedSha256, 'original');
      workspaces.get(id).revision++;
      return { revision: 2 };
    },
    diff(id, options) {
      operations.push([id, 'diff', options]);
      return { revision: 2, nextOffset: null, items: [{ path: 'main.js', kind: 'modified', before: '\\'.repeat(4096), after: '\\'.repeat(4095) }] };
    },
  };
  const jobs = fixture(new W.Storage.MemoryAdapter(), null, { workspaces: service });
  const task = jobs.create({ ...request, folder: path.join(os.tmpdir(), 'private-source-path') }, scope);
  const second = jobs.create({ ...request, folder: path.join(os.tmpdir(), 'second') }, scope);
  const calls = [
    { name: 'search_files', arguments: { id: second.id, query: 'before' } },
    { name: 'read_file', arguments: { path: 'main.js' } },
    { name: 'write_file', arguments: { path: 'main.js', content: 'wrong tool' } },
    { name: 'apply_patch', arguments: { revision: 99, changes: [{ path: 'main.js', expectedSha256: null, text: 'after' }] } },
    { name: 'preview_diff', arguments: { offset: 100 } },
  ];
  let index = 0;
  const model = {
    config: { maxToolRounds: 2 },
    isConfigured() { return true; },
    async chat(input) {
      assert.equal(input.tools.some((tool) => tool.name === 'write_file'), false);
      assert.equal(Object.hasOwn(input.tools.find((tool) => tool.name === 'apply_patch').parameters.properties, 'revision'), false);
      assert.equal(JSON.stringify(input).includes('private-source-path'), false);
      if (index === calls.length) {
        assert.match(input.messages.find((msg) => msg.name === 'write_file').content, /UNKNOWN_ACTION/);
        const diff = JSON.parse(input.messages.find((msg) => msg.name === 'preview_diff').content).data;
        assert.equal(diff.items[0].path, 'main.js');
        assert.equal(diff.items[0].previewOmitted, true);
        assert.equal(diff.nextOffset, null);
        return { ok: true, text: '已生成候选变更', toolCalls: [] };
      }
      const call = calls[index++];
      return { ok: true, text: '', toolCalls: [{ id: String(index), ...call }] };
    },
  };
  const result = await jobs.assist(task.id, scope, model);
  assert.equal(result.patches, 1);
  assert.deepEqual(operations.map(([id, name]) => [id, name]), [[task.id, 'search'], [task.id, 'read'], [task.id, 'patch'], [task.id, 'diff']]);
  assert.equal(workspaces.get(second.id).revision, 1);
});

test('model edits keep the observed file version when another editor changes it', async () => {
  const { editWorkspace } = require('../core/engineering-edit');
  const { StoreError } = require('../core/store');
  let round = 0;
  const model = {
    isConfigured() { return true; },
    async chat({ messages }) {
      round++;
      if (round === 1) return { ok: true, toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'page.js' } }] };
      if (round === 2) return { ok: true, toolCalls: [{ id: 'write', name: 'apply_patch', arguments: { changes: [{ path: 'page.js', text: 'after' }] } }] };
      const result = JSON.parse(messages.at(-1).content);
      assert.equal(result.error.code, 'CONFLICT');
      return { ok: true, toolCalls: [], text: '文件已变化' };
    },
  };
  const execute = (operation, options) => {
    if (operation === 'read') return { path: 'page.js', revision: 1, sha256: 'observed', content: 'before' };
    assert.equal(operation, 'patch');
    assert.equal(options.revision, 1);
    assert.equal(options.changes[0].expectedSha256, 'observed');
    throw new StoreError('候选文件已变化，请重新读取修订号', 'CONFLICT');
  };
  const result = await editWorkspace({ task: request, model, execute, stopped: () => false });
  assert.equal(result.patches, 0);
});

test('model adapters surface output limits and discard tool calls from truncated responses', async (t) => {
  const { LLMClient } = W.LLM;
  const tool = { name: 'apply_patch', description: 'update file', parameters: { type: 'object' } };
  const partial = { id: 'incomplete', function: { name: tool.name, arguments: '{"changes":[' } };
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  const scenarios = [
    ['llamacpp', 'length', { choices: [{ finish_reason: 'length', message: { tool_calls: [partial] } }] }],
    ['ollama', 'length', { done: true, done_reason: 'length', message: { tool_calls: [partial] } }],
    ['claude', 'max_tokens', { stop_reason: 'max_tokens', content: [{ type: 'tool_use', id: 'incomplete', name: tool.name, input: {} }] }],
  ];
  for (const [provider, reason, body] of scenarios) {
    globalThis.fetch = async (_url, request) => {
      const payload = JSON.parse(request.body);
      assert.equal(provider === 'ollama' ? payload.options.num_predict : payload.max_tokens, 2048);
      return new Response(JSON.stringify(body));
    };
    const response = new LLMClient({ provider, serviceUrl: 'http://127.0.0.1:8080', apiKey: 'fixture', model: 'fixture', maxTokens: 1024 });
    response.toolSupport = 'supported';
    const got = await response.chat({ messages: [], tools: [tool], maxTokens: 2048 });
    assert.deepEqual([got.ok, got.finishReason, got.truncated, got.outputTokenLimit, got.toolCalls], [true, reason, true, 2048, []]);
    assert.equal(got.toolsIgnored, false);
    assert.equal(response.toolSupport, 'supported');
    assert.equal(response.getConfig().maxTokens, 1024);
  }
  const frames = [
    { choices: [{ delta: { tool_calls: [{ ...partial, index: 0 }] } }] },
    { choices: [{ finish_reason: 'length', delta: {} }] },
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('');
  globalThis.fetch = async () => new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  const local = new LLMClient({ provider: 'llamacpp', serviceUrl: 'http://127.0.0.1:8080' });
  const streamed = await local.chat({ messages: [], tools: [tool], onDelta() {} });
  assert.deepEqual([streamed.streamed, streamed.truncated, streamed.toolCalls], [true, true, []]);
});

test('engineering retries a truncated model turn with the same messages and applies only the complete patch', async () => {
  const { editWorkspace } = require('../core/engineering-edit');
  const call = (name, args) => [{ id: name, name, arguments: args }];
  const patch = text => call('apply_patch', { changes: [{ path: 'page.js', text }] });
  const limits = [], applied = [];
  let history;
  const model = { isConfigured: () => true, async chat({ messages, maxTokens }) {
    limits.push(maxTokens);
    switch (limits.length) {
      case 1: return { ok: true, toolCalls: call('read_file', { path: 'page.js' }) };
      case 2:
        history = JSON.stringify(messages);
        return { ok: true, finishReason: 'length', truncated: true, outputTokenLimit: 1024, toolCalls: patch('truncated') };
      case 3:
        assert.equal(JSON.stringify(messages), history);
        return { ok: true, toolCalls: patch('complete') };
      case 4: return { ok: true, toolCalls: [], text: '已写入候选' };
      default: assert.fail('unexpected model call');
    }
  } };
  const execute = (op, options) => {
    if (op === 'read') return { path: 'page.js', sha256: 'original', revision: 1, content: 'before' };
    applied.push(options.changes[0].text);
    return { revision: 2 };
  };
  const result = await editWorkspace({ task: request, model, execute, stopped: () => false });
  assert.deepEqual(limits, [undefined, undefined, 2048, 2048]);
  assert.deepEqual(applied, ['complete']);
  assert.deepEqual([result.patches, result.partial, result.truncationRetries], [1, false, 1]);
});

test('engineering leaves repeated truncation incomplete after two retries', async () => {
  const { editWorkspace } = require('../core/engineering-edit');
  const limits = [];
  const model = { isConfigured: () => true, async chat({ maxTokens }) {
    limits.push(maxTokens ?? 1024);
    return { ok: true, finishReason: 'length', truncated: true, outputTokenLimit: limits.at(-1), toolCalls: [] };
  } };
  const result = await editWorkspace({ task: request, model, execute: () => assert.fail('No tool should run'), stopped: () => false });
  assert.deepEqual(limits, [1024, 2048, 4096]);
  assert.deepEqual([result.patches, result.partial, result.truncated, result.truncationRetries], [0, true, true, 2]);
  assert.match(result.reply, /截断/);
});

test('remote revisions cannot overwrite a newer recorded task status', async () => {
  const runner = runnerFixture();
  const events = [];
  const jobs = fixture(new W.Storage.MemoryAdapter(), runner, { emit: (item) => events.push(item) });
  const task = jobs.create(request, scope);
  await jobs.reconcile(task.id, scope);
  runner.jobs.set(task.id, { id: task.id, revision: 3, state: 'verifying' });
  assert.equal((await jobs.reconcile(task.id, scope)).state, 'verifying');
  runner.jobs.set(task.id, { id: task.id, revision: 2, state: 'running' });
  assert.equal((await jobs.reconcile(task.id, scope)).state, 'verifying');
  assert.ok(events.some(({ state }) => state === 'verifying'));
});

test('a cancellation on another host can win before the runner probe finishes', async () => {
  const store = new W.Storage.MemoryAdapter();
  const runner = runnerFixture();
  let release;
  runner.probe = () => new Promise((resolve) => { release = resolve; });
  const runningHost = fixture(store, runner);
  const cancellingHost = fixture(store, runner);
  const task = runningHost.create(request, scope);
  const checking = runningHost.reconcile(task.id, scope);
  assert.equal(cancellingHost.cancel(task.id, scope).state, 'cancelled');
  release({ id: 'vm-host-1' });
  assert.equal((await checking).state, 'cancelled');
  assert.deepEqual(runner.calls, []);
});

test('Workbench RPC persists engineering tasks on disk and restricts them to the user', async (t) => {
  const { Workbench } = require('../core');
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'wb-engineering-'));
  const folder = path.join(dir, 'plain-project');
  const oldData = path.join(folder, 'old-workbench');
  const legacy = path.join(oldData, 'workbench.json');
  const options = { dataFile: path.join(dir, 'data', 'workbench.json'), controlRoot: path.join(dir, 'control'), engineeringRunner: null, migrateFrom: [legacy] };
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(oldData, 'logs'), { recursive: true });
  fs.writeFileSync(legacy, '{"private":true}');
  fs.writeFileSync(path.join(oldData, 'logs', 'legacy.txt'), 'private records');
  const original = path.join(folder, 'page.txt');
  fs.writeFileSync(original, 'before\n');
  const hosts = [];
  t.after(async () => {
    for (const wb of hosts) await wb.shutdown();
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const wb = new Workbench(options);
  hosts.push(wb);
  const signal = [];
  wb.on('engineering-change', (event) => signal.push(event));
  assert.equal((await wb.rpc('engineering.create', { ...request, actor: 'agent' })).error.code, 'PERMISSION_DENIED');
  assert.equal((await wb.rpc('engineering.create', { ...request, folder: '' })).error.code, 'INVALID_PARAMS');
  const created = (await wb.rpc('engineering.create', { ...request, folder })).data;
  assert.equal(created.state, 'waiting_runner');
  assert.equal(created.workspace.fileCount, 1);
  assert.ok(fs.existsSync(path.join(wb.engineeringDir, `job_${created.id}.json`)));
  assert.deepEqual(signal, [{}], 'broadcast is a refresh signal without task content');
  await wb.shutdown();
  const restored = new Workbench({ ...options, dataFile: path.join(dir, 'other-data', 'workbench.json') });
  hosts.push(restored);
  assert.equal((await restored.rpc('engineering.list')).data.items[0].id, created.id);
  const id = created.id;
  assert.equal((await restored.rpc('engineering.workspace.read', { id, path: 'page.txt', actor: 'agent' })).error.code, 'PERMISSION_DENIED');
  const found = (await restored.rpc('engineering.workspace.search', { id, query: 'before' })).data;
  assert.equal(found.items[0].path, 'page.txt');
  const file = (await restored.rpc('engineering.workspace.read', { id, path: 'page.txt' })).data;
  assert.equal(file.content, 'before\n');
  const patched = (await restored.rpc('engineering.workspace.patch', {
    id, revision: file.revision, changes: [{ path: 'page.txt', expectedSha256: file.sha256, text: 'after\n' }],
  })).data;
  assert.equal(patched.revision, file.revision + 1);
  assert.equal(fs.readFileSync(original, 'utf8'), 'before\n');
  fs.writeFileSync(original, 'another edit\n');
  const diff = (await restored.rpc('engineering.workspace.diff', { id })).data;
  assert.deepEqual(diff.items.map((item) => [item.path, item.kind, item.conflict]), [['page.txt', 'modified', true]]);
  assert.equal((await restored.rpc('engineering.cancel', { id: created.id })).data.state, 'cancelled');
  const source = fs.realpathSync.native(path.join(__dirname, '..'));
  assert.equal((await restored.rpc('engineering.list')).data.defaultWorkspace, source);
  const self = await restored.rpc('engineering.create', request);
  assert.ok(self.success, self.error?.message);
  assert.equal(self.data.workspace.sourceDir, source);
  assert.equal((await restored.rpc('engineering.workspace.read', { id: self.data.id, path: 'renderer/index.html' })).success, true);
  for (const privateFile of ['key.md', 'data/workbench.json', 'workbench.path.json']) {
    assert.equal((await restored.rpc('engineering.workspace.read', { id: self.data.id, path: privateFile })).error.code, 'PERMISSION_DENIED');
  }
  assert.deepEqual((await W.RPC.handle(W.createKernel({ adapter: new W.Storage.MemoryAdapter() }), 'engineering.list')).data,
    { supported: false, items: [] });
});
