'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { StoreError } = require('./store');
const { editWorkspace } = require('./engineering-edit');
const { parseAcceptance } = require('./engineering-acceptance');
const { parseStartup } = require('./engineering-startup');
const { parseWebCheck } = require('./engineering-web-checks');
const { parseResources } = require('./engineering-resources');
const { parseMigration } = require('./engineering-migration');
const { parseDocs } = require('./engineering-docs');
const { EngineeringApplications } = require('./engineering-apply');
const { isProjectTestAsset } = require('./engineering-workspaces');

const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const REMOTE_STATES = new Set(['queued', 'running', 'verifying', 'awaiting_approval', 'cancelling', ...TERMINAL]);
const RUN_LIMITS = { wallTimeMs: 30 * 60_000, network: 'none' };
const FILE_OPERATIONS = new Set(['list', 'search', 'read', 'patch', 'diff']);
const MAX_TEST_REPAIRS = 2;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function withTruncation(report, { truncationRetries, truncated, reply } = {}) {
  return { ...report, ...(truncationRetries ? { truncationRetries } : {}),
    ...(truncated ? { truncated: true, ...(report.state !== 'passed' ? { detail: reply } : {}) } : {}) };
}

function requiredText(value, limit, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit) throw new StoreError(`${label}需填写，最多 ${limit} 字`, 'INVALID_PARAMS');
  return text;
}

function requiredFolder(folder) {
  if (typeof folder !== 'string' || !folder.trim() || folder.length > 4096) {
    throw new StoreError('请选择工作区文件夹', 'INVALID_PARAMS');
  }
  return folder;
}

class EngineeringJobs {
  constructor({ adapter, runner = null, runnerError = '', emit = () => {}, workspaces = null,
    defaultWorkspace = null, localChecks = null, releaseDriver = null }) {
    this.adapter = adapter;
    this.runner = runner;
    this.runnerError = runnerError || '尚未配置隔离运行器';
    this.emit = emit;
    this.workspaces = workspaces;
    this.defaultWorkspace = workspaces ? defaultWorkspace : null;
    this.applications = typeof workspaces?.planApplication === 'function' ? new EngineeringApplications(adapter, workspaces) : null;
    this.localChecks = localChecks;
    this.releaseDriver = releaseDriver;
    this.releasing = new Map();
    this.active = new Map();
    this.editing = new Map();
    this.checking = new Map();
    this.abort = new AbortController();
    this.timer = null;
  }

  _read(key) {
    const raw = this.adapter.get(key);
    return raw === null ? null : JSON.parse(raw);
  }

  _once(key, value) { return this.adapter.create(key, JSON.stringify(value)); }

  _owned(id, scope) {
    const task = JOB_ID.test(id) ? this._read(`job_${id}`) : null;
    if (!task || task.workspaceId !== scope.workspaceId || task.userId !== scope.userId) {
      throw new StoreError('找不到此工程任务', 'NOT_FOUND');
    }
    return task;
  }

  _latest(id) {
    const prefix = `result_${id}_`;
    const revision = this.adapter.keys().reduce((latest, key) => {
      const candidate = key.startsWith(prefix) ? Number(key.slice(prefix.length)) : 0;
      return Number.isSafeInteger(candidate) && candidate > latest ? candidate : latest;
    }, 0);
    return revision ? this._read(prefix + revision) : null;
  }

  _view(task) {
    const { id } = task;
    const route = this._read(`route_${id}`);
    const cancel = this._read(`cancel_${id}`);
    const remote = this._latest(id);
    const fault = this._read(`fault_${id}`);
    const workspace = this.workspaces?.info(id) || null;
    if (task.localSkill) {
      const running = this.checking.has(id);
      return { ...task, workspace, state: remote?.state || (cancel ? 'cancelled' : running ? 'running' : 'failed'),
        detail: remote?.detail || (cancel ? '脚本已取消' : running ? 'Skill 在 Windows 隔离副本中运行' : '上次 Skill 运行中断'),
        updatedAt: remote?.at || task.createdAt };
    }
    let state = remote?.state || (route ? 'starting' : 'queued');
    let detail = remote?.detail || '';
    if (route?.cancelled) state = 'cancelled';
    if (!TERMINAL.has(state)) {
      if (cancel) state = 'cancelling';
      else if (this.workspaces && !workspace && !route) state = 'waiting_workspace';
      else if (!this.runner || fault) state = 'waiting_runner';
      detail = state === 'waiting_workspace' ? '请选择工作区文件夹' : fault?.detail || (!this.runner ? this.runnerError : detail);
    }
    return { ...task, workspace, state, detail, updatedAt: Math.max(task.createdAt, remote?.at || 0, route?.at || 0, cancel?.at || 0, fault?.at || 0) };
  }

  _publish(task) {
    const view = this._view(task);
    this.emit(view);
    return view;
  }

  _tasks() {
    return this.adapter.keys().filter((key) => key.startsWith('job_') && JOB_ID.test(key.slice(4)))
      .map((key) => this._read(key)).filter(Boolean);
  }

  list(scope) {
    const views = this._tasks().filter((task) => task.workspaceId === scope.workspaceId && task.userId === scope.userId)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).map((task) => this._view(task));
    const items = views.filter((item) => !TERMINAL.has(item.state))
      .concat(views.filter((item) => TERMINAL.has(item.state)).slice(0, 50));
    return { supported: true, defaultWorkspace: this.defaultWorkspace, runnerConfigured: !!this.runner, localChecksAvailable: !!this.localChecks,
      projectTestsAvailable: typeof this.localChecks?.runTests === 'function',
      externalAcceptanceAvailable: typeof this.localChecks?.runAcceptance === 'function',
      candidateBuildAvailable: typeof this.localChecks?.runBuild === 'function',
      candidateStartupAvailable: typeof this.localChecks?.runStartup === 'function',
      candidateHttpAvailable: typeof this.localChecks?.runHttp === 'function',
      candidateBrowserAvailable: typeof this.localChecks?.browserProbe === 'function',
      candidateConfigAvailable: typeof this.localChecks?.runConfig === 'function',
      candidateImagesAvailable: typeof this.localChecks?.imageProbe === 'function',
      candidateMigrationAvailable: typeof this.localChecks?.runMigration === 'function',
      candidateDocsAvailable: typeof this.localChecks?.runDocs === 'function',
      candidateApplyAvailable: !!this.applications,
      candidateReleaseAvailable: !!this.releaseDriver,
      notice: this.runner ? '' : this.runnerError, items };
  }

  create(input, scope, { localSkill = false } = {}) {
    const goal = requiredText(input.goal, 4000, '任务需求');
    const acceptance = requiredText(input.acceptance, 2000, '验收条件');
    const folder = this.workspaces ? requiredFolder(input.folder ?? this.defaultWorkspace) : null;
    const task = { id: randomUUID(), goal, acceptance, workspaceId: scope.workspaceId, userId: scope.userId, createdAt: Date.now() };
    if (localSkill) task.localSkill = true;
    const key = `job_${task.id}`;
    if (!this._once(key, task)) throw new StoreError('任务 ID 已存在', 'DUPLICATE');
    try { if (this.workspaces) this.workspaces.capture(task.id, folder); }
    catch (err) {
      if (!this._read(`route_${task.id}`) && !this.workspaces.info(task.id)) this.adapter.remove(key);
      throw err;
    }
    const view = localSkill ? this._view(task) : this._publish(task);
    if (this.timer && !localSkill) this._background(task);
    return view;
  }

  async runSkill(plan, scope) {
    if (!this.localChecks?.runSkill || !this.workspaces || this.abort.signal.aborted) {
      throw new StoreError('当前工作台没有可用的 Skill 隔离运行器', 'METHOD_NOT_ALLOWED');
    }
    const task = this.create({
      folder: plan.workspace, goal: 'Skill ' + plan.name + ' · ' + plan.entry,
      acceptance: '确认脚本隔离执行成功，查看候选文件差异并按工程任务流程验收。',
    }, scope, { localSkill: true });
    const id = task.id;
    const controller = new AbortController();
    this.checking.set(id, { controller, info: { state: 'running', kind: 'skill', revision: 1 } });
    this._publish(task);
    const finish = (state, detail) => {
      this._observe(id, { id, state, detail, revision: 1 });
      this.checking.delete(id);
      this._publish(task);
    };
    try {
      const base = this.workspaces.candidate(id, 1);
      const result = await this.localChecks.runSkill(base, plan, {
        sourceDir: task.workspace.sourceDir, signal: AbortSignal.any([controller.signal, this.abort.signal]),
      });
      const clean = value => String(value || '').slice(0, 4000);
      if (result.cancelled || result.timedOut || result.exitCode !== 0 || !Array.isArray(result.files)) {
        const detail = result.cancelled ? '脚本已取消' : result.timedOut ? '脚本隔离执行超时' : '脚本退出码 ' + result.exitCode;
        finish(result.cancelled ? 'cancelled' : 'failed', detail);
        return { ok: false, id, detail, stderr: clean(result.stderr) };
      }
      const original = new Map(base.files.map(file => [file.path, file]));
      const changes = [];
      for (const file of result.files) {
        const before = original.get(file.path);
        if (!before || !before.bytes.equals(file.bytes)) {
          changes.push({ path: file.path, expectedSha256: before?.sha256 ?? null, contentBase64: file.bytes.toString('base64') });
        }
        original.delete(file.path);
      }
      for (const before of original.values()) changes.push({ path: before.path, expectedSha256: before.sha256, delete: true });
      const revision = changes.length ? this.workspaces.patch(id, { revision: 1, changes }).revision : 1;
      finish('succeeded', changes.length ? '脚本已生成 ' + changes.length + ' 项候选变更' : '脚本已运行，副本中没有文件变动');
      return { ok: true, id, revision, changes: changes.length, stdout: clean(result.stdout), stderr: clean(result.stderr) };
    } catch (err) {
      const detail = err instanceof StoreError ? err.message : '隔离执行或产物校验失败';
      finish('failed', detail);
      return { ok: false, id, detail };
    }
  }

  attach(id, folder, scope) {
    const task = this._owned(id, scope);
    if (!this.workspaces || this._view(task).state !== 'waiting_workspace') {
      throw new StoreError('此任务无法补选工作区', 'METHOD_NOT_ALLOWED');
    }
    this.workspaces.capture(id, requiredFolder(folder));
    const view = this._publish(task);
    if (this.timer) this._background(task);
    return view;
  }

  files(id, operation, options, scope) {
    const task = this._owned(id, scope);
    if (!this.workspaces?.info(id) || !FILE_OPERATIONS.has(operation)) {
      throw new StoreError('任务文件操作不可用', 'METHOD_NOT_ALLOWED');
    }
    if (operation === 'patch' && this._read(`cancel_${id}`)) throw new StoreError('任务已取消', 'METHOD_NOT_ALLOWED');
    const active = this.checking.get(id)?.info;
    if (operation === 'patch' && (active?.repair || active?.kind === 'skill')) {
      throw new StoreError('当前任务正在使用候选副本', 'CONFLICT');
    }
    const result = operation === 'diff' && this.applications
      ? this.workspaces.diff(id, options, this.applications.last(id)?.revision || 1)
      : this.workspaces[operation](id, options || {});
    if (operation === 'patch') this._publish(task);
    return result;
  }

  assist(id, scope, model) {
    const task = this._owned(id, scope);
    const stopped = () => this.abort.signal.aborted || !!this._read(`cancel_${id}`);
    if (!this.workspaces?.info(id) || stopped()) throw new StoreError('任务候选副本不可编辑', 'METHOD_NOT_ALLOWED');
    const active = this.checking.get(id)?.info;
    if (active?.repair || active?.kind === 'skill') throw new StoreError('当前任务正在使用候选副本', 'CONFLICT');
    if (!this.editing.has(id)) {
      const execute = (operation, options) => this.files(id, operation, options, scope);
      this.editing.set(id, editWorkspace({ task, model, execute, stopped }).finally(() => this.editing.delete(id)));
    }
    return this.editing.get(id);
  }

  checkResult(id, scope) {
    this._owned(id, scope);
    const revision = this.workspaces?.info(id)?.revision;
    const active = this.checking.get(id);
    if (active) return { ...active.info, stale: active.info.revision !== revision };
    const prefix = `check_${id}_`;
    const last = this.adapter.keys().filter((key) => key.startsWith(prefix)).map((key) => this._read(key))
      .sort((a, b) => b.startedAt - a.startedAt || (b.checkedAt || 0) - (a.checkedAt || 0))[0];
    if (!last) return null;
    const interrupted = last.state === 'running' ? { state: 'interrupted', detail: '上次本机检查中断，可从当前候选修订重跑' } : null;
    return { ...last, ...interrupted, stale: last.revision !== revision };
  }

  applyWorkspace(id, scope, operation, { revision, confirmation } = {}) {
    const task = this._owned(id, scope);
    if (!this.applications || !this.workspaces.info(id) || this.abort.signal.aborted) {
      throw new StoreError('此任务无法应用候选变更', 'METHOD_NOT_ALLOWED');
    }
    if (operation === 'applyPreview') {
      const { plan, ...result } = this.applications.review(id, revision, this.checkResult(id, scope));
      return result;
    }
    if (operation !== 'recoverApply' && (this._read(`cancel_${id}`) || this.checking.has(id) || this.editing.has(id))) {
      throw new StoreError('请先结束当前候选编辑或验收', 'CONFLICT');
    }
    const result = operation === 'recoverApply' ? this.applications.recover(id)
      : this.applications.perform(id, revision, confirmation, this.checkResult(id, scope));
    this._publish(task);
    return result;
  }

  async releaseWorkspace(id, scope, operation, { revision, confirmation } = {}) {
    const task = this._owned(id, scope);
    const driver = this.releaseDriver;
    if (!driver || !this.workspaces?.info(id)) throw new StoreError('本机没有可用的发布工具链', 'METHOD_NOT_ALLOWED');
    const key = `release_${id}`;
    const prior = this._read(key);
    if (operation === 'releaseStatus') {
      if (!prior || this.releasing.has(id) || !['packing', 'submitting', 'queued', 'failed'].includes(prior.state)) return prior;
      if (prior.state === 'failed' && !prior.artifactId) return prior;
      const receipt = await driver.receipt(prior.id);
      const current = this._read(key);
      if (current?.id !== prior.id || this.releasing.has(id)) return current;
      if (!receipt) return ['queued', 'failed'].includes(prior.state) ? prior : { ...prior, state: 'interrupted', detail: '上次候选发布中断' };
      if (receipt.state === 'queued' && prior.state === 'queued') return prior;
      const result = { ...prior, ...receipt, id: prior.id };
      this.adapter.set(key, JSON.stringify(result));
      return result;
    }
    const cancelled = () => this.abort.signal.aborted || !!this._read(`cancel_${id}`);
    const guard = () => {
      if (cancelled() || this.editing.has(id) || this.checking.has(id) || this.releasing.has(id)) {
        throw new StoreError('当前任务不能提交发布', 'CONFLICT');
      }
    };
    guard();
    const snapshot = this.workspaces.candidate(id, revision);
    const check = this.checkResult(id, scope);
    if (check?.state !== 'passed' || check.phase !== 'finished' || check.stale || check.revision !== revision ||
        check.candidateId !== snapshot.candidateId || !check.checkedAt) {
      throw new StoreError('发布需要当前候选修订的通过验收记录', 'METHOD_NOT_ALLOWED');
    }
    const verificationId = digest(check);
    const version = driver.version(snapshot);
    const base = await driver.active();
    guard();
    if (this.workspaces.info(id)?.revision !== revision || digest(this.checkResult(id, scope)) !== verificationId) {
      throw new StoreError('候选或验收已变化，请重新取得发布预览', 'CONFLICT');
    }
    const ticket = { jobId: id, revision, candidateId: snapshot.candidateId, verificationId, checkKind: check.kind, version, base, target: driver.target };
    const auth = digest([scope.workspaceId, scope.userId, ticket, this._read(key)?.id || null]);
    if (operation === 'releasePreview') return { ...ticket, confirmation: auth };
    if (auth !== confirmation || !this._once(`release_approval_${id}_${auth}`, { at: Date.now() })) {
      throw new StoreError('发布授权已过期或已使用，请重新预览', 'CONFLICT');
    }
    let report = { ...ticket, id: randomUUID(), startedAt: Date.now(), state: 'packing' };
    const save = (update) => {
      report = { ...report, ...update };
      this.adapter.set(key, JSON.stringify(report));
      this._publish(task);
      return report;
    };
    save({});
    const pipeline = (async () => {
      try {
        const artifact = await driver.pack(snapshot, report, this.abort.signal);
        if (cancelled() || this.workspaces.info(id)?.revision !== revision || digest(this.checkResult(id, scope)) !== verificationId) {
          throw new StoreError('候选、验收或授权已变化，更新未提交', 'CONFLICT');
        }
        save({ state: 'submitting', artifactId: artifact.candidateId });
        const submitted = await driver.submit(artifact, report, this.abort.signal);
        const { handoff, ...result } = submitted;
        save(result);
        if (handoff) setTimeout(() => driver.handoff(), 250);
      } catch (err) {
        save({ state: 'failed', detail: String(err?.message || '候选发布失败').slice(0, 500) });
      }
      return report;
    })().finally(() => this.releasing.delete(id));
    this.releasing.set(id, pipeline);
    return pipeline;
  }

  check(id, revision, scope) {
    return this._startLocalCheck(id, revision, scope, 'syntax');
  }

  test(id, revision, scope, files) {
    return this._startLocalCheck(id, revision, scope, 'tests', { files });
  }

  testAndRepair(id, revision, scope, model, files) {
    return this._startLocalCheck(id, revision, scope, 'repair', { model, files });
  }

  accept(id, revision, scope, contract) {
    this._owned(id, scope);
    const acceptance = parseAcceptance(contract);
    return this._startLocalCheck(id, revision, scope, 'acceptance', { acceptance, contract: contract.trim() });
  }

  build(id, revision, scope, { script = 'build', outputDir = 'dist', installOnly = false } = {}) {
    return this._startLocalCheck(id, revision, scope, 'build', { build: { script, outputDir, installOnly } });
  }

  startup(id, revision, scope, contract) {
    this._owned(id, scope);
    const startup = parseStartup(contract);
    return this._startLocalCheck(id, revision, scope, 'startup', { startup, contract: contract.trim() });
  }

  webCheck(id, revision, scope, kind, contract, model) {
    this._owned(id, scope);
    const definition = parseWebCheck(kind, contract);
    return this._startLocalCheck(id, revision, scope, kind, { web: definition, contract: contract.trim(), model });
  }

  resourceCheck(id, revision, scope, kind, contract) {
    this._owned(id, scope);
    const resources = kind === 'migration' ? parseMigration(contract)
      : kind === 'docs' ? parseDocs(contract) : parseResources(kind, contract);
    return this._startLocalCheck(id, revision, scope, kind, { resources, contract: contract.trim() });
  }

  _startLocalCheck(id, revision, scope, kind, { model, files, acceptance, contract, build, startup, web, resources } = {}) {
    const task = this._owned(id, scope);
    const workspace = this.workspaces?.info(id);
    const projectTests = kind === 'tests' || kind === 'repair';
    if (!this.localChecks || !workspace || this._read(`cancel_${id}`) || this.abort.signal.aborted ||
        (projectTests && typeof this.localChecks.runTests !== 'function') ||
        (kind === 'acceptance' && typeof this.localChecks.runAcceptance !== 'function') ||
        (kind === 'build' && typeof this.localChecks.runBuild !== 'function') ||
        (kind === 'startup' && typeof this.localChecks.runStartup !== 'function') ||
        (kind === 'http' && typeof this.localChecks.runHttp !== 'function') ||
        (kind === 'browser' && typeof this.localChecks.browserProbe !== 'function') ||
        (kind === 'config' && typeof this.localChecks.runConfig !== 'function') ||
        (kind === 'images' && typeof this.localChecks.imageProbe !== 'function') ||
        (kind === 'docs' && typeof this.localChecks.runDocs !== 'function') ||
        (kind === 'migration' && typeof this.localChecks.runMigration !== 'function')) {
      throw new StoreError('此任务暂不能运行本机检查', 'METHOD_NOT_ALLOWED');
    }
    const active = this.checking.get(id);
    if (active) {
      if (kind !== 'syntax' || active.info.kind !== kind || active.info.revision !== revision) {
        throw new StoreError('此任务正在执行另一项检查', 'CONFLICT');
      }
      return active.result;
    }
    const repair = kind === 'repair' || (kind === 'http' && !!model);
    if (repair && this.editing.has(id)) throw new StoreError('候选副本正在编辑', 'CONFLICT');
    const candidate = projectTests ? this.workspaces.testCandidate(id, revision, files) : this.workspaces.candidate(id, revision);
    const controller = new AbortController();
    const info = { kind, revision: candidate.revision, candidateId: candidate.candidateId, startedAt: Date.now(), state: 'running', phase: 'testing' };
    if (repair) Object.assign(info, { repair: true, attempts: [] });
    if (projectTests) Object.assign(info, { testSetId: candidate.testSetId, testFiles: candidate.testFiles, attempts: [] });
    if (acceptance) Object.assign(info, { acceptanceId: acceptance.acceptanceId, entry: acceptance.request.entry, acceptanceContract: contract });
    if (startup) Object.assign(info, { startupId: startup.startupId, entry: startup.entry, startupContract: contract });
    if (web) Object.assign(info, { webCheckId: web.webCheckId, entry: web.entry, webContract: contract });
    if (resources) Object.assign(info, { resourceCheckId: resources.resourceCheckId || resources.migrationId,
      ...(resources.entry ? { entry: resources.entry } : {}), ...(kind === 'migration' ? {} : { resourceContract: contract }) });
    if (build?.installOnly) info.installOnly = true;
    else if (build) Object.assign(info, { script: typeof build.script === 'string' ? build.script.slice(0, 64) : '',
      outputDir: typeof build.outputDir === 'string' ? build.outputDir.slice(0, 200) : '' });
    const key = `check_${id}_${randomUUID()}`;
    if (!this._once(key, info)) throw new StoreError('检查记录已存在', 'DUPLICATE');
    const poll = setInterval(() => {
      try { if (this._read(`cancel_${id}`)) controller.abort(); }
      catch { controller.abort(); }
    }, 250);
    poll.unref();
    const run = { info, controller, result: null };
    this.checking.set(id, run);
    const update = (patch) => {
      run.info = { ...run.info, ...patch };
      this.adapter.set(key, JSON.stringify(run.info));
      this._publish(task);
    };
    const runnerOptions = { sourceDir: workspace.sourceDir, signal: controller.signal };
    run.result = (async () => {
      let outcome;
      try {
        if (projectTests) outcome = await this._testLoop(task, candidate, kind === 'repair' ? model : null, runnerOptions, update);
        else if (acceptance) outcome = await this.localChecks.runAcceptance(candidate, acceptance, runnerOptions);
        else if (build) outcome = await this.localChecks.runBuild(candidate, { ...runnerOptions, ...build });
        else if (startup) outcome = await this.localChecks.runStartup(candidate, startup, runnerOptions);
        else if (kind === 'http') outcome = model ? await this._httpRepair(task, candidate, web, model, runnerOptions, update)
          : await this.localChecks.runHttp(candidate, web, runnerOptions);
        else if (kind === 'browser') outcome = await this.localChecks.runBrowser(candidate, web, runnerOptions);
        else if (kind === 'config') outcome = await this.localChecks.runConfig(candidate, resources, runnerOptions);
        else if (kind === 'images') outcome = await this.localChecks.runImages(candidate, resources, runnerOptions);
        else if (kind === 'docs') outcome = await this.localChecks.runDocs(candidate, resources, runnerOptions);
        else if (kind === 'migration') outcome = await this.localChecks.runMigration(candidate, resources, runnerOptions);
        else outcome = await this.localChecks.run(candidate, runnerOptions);
      }
      catch (err) { outcome = { state: 'failed', checked: 0, issues: [], detail: String(err.message || '本机检查失败').slice(0, 400) }; }
      if (controller.signal.aborted) outcome = { state: 'cancelled', checked: 0, issues: [] };
      update({ ...outcome, phase: 'finished', checkedAt: Date.now() });
      return { ...run.info, stale: this.workspaces.info(id)?.revision !== run.info.revision };
    })().finally(() => {
      clearInterval(poll);
      this.checking.delete(id);
      this._publish(task);
    });
    this._publish(task);
    return run.result;
  }

  async _httpRepair(task, initial, definition, model, options, update) {
    const { id } = task;
    let revision = initial.revision;
    let last;
    const attempts = [];
    const current = () => this.workspaces.info(id)?.revision === revision;
    const stopped = () => options.signal.aborted || !current();
    const verify = async (candidateRevision) => {
      if (stopped() || candidateRevision !== revision) throw new StoreError('候选修订已变化，请重新运行 HTTP 验收', 'CONFLICT');
      const candidate = this.workspaces.candidate(id, revision);
      update({ phase: 'testing', revision, candidateId: candidate.candidateId });
      const observed = await this.localChecks.runHttp(candidate, definition, options);
      last = { ...observed, revision: candidate.revision, candidateId: candidate.candidateId, checkedAt: Date.now() };
      attempts.push(last);
      update({ phase: observed.state === 'failed' ? 'repairing' : 'testing', attempts: attempts.slice() });
      return last;
    };
    const failure = await verify(revision);
    if (failure.state !== 'failed' || stopped()) return failure;
    if (!model.isConfigured()) return { ...failure, detail: 'HTTP 验收有失败，请先配置模型再自动修复' };
    const execute = (operation, options = {}) => {
      if (!current()) throw new StoreError('候选修订已变化', 'CONFLICT');
      if (operation === 'patch' && options.changes?.some((change) => isProjectTestAsset(change?.path))) {
        throw new StoreError('自动修复只能修改候选实现，基线测试和夹具受保护', 'PERMISSION_DENIED');
      }
      const result = this.workspaces[operation](id, options);
      if (operation === 'patch') revision = result.revision;
      return result;
    };
    const edited = await editWorkspace({ task, model, execute, stopped, signal: options.signal, failure, verify });
    if (!stopped() && last.revision !== revision) await verify(revision);
    if (!current()) return { ...last, detail: '候选修订已变化，请重新运行 HTTP 验收' };
    return withTruncation(last, edited);
  }

  async _testLoop(task, initial, model, runnerOptions, update) {
    const { id } = task;
    const { signal } = runnerOptions;
    const attempts = [];
    let candidate = initial;
    let report;
    let diagnostics;
    for (let repair = 0; repair <= MAX_TEST_REPAIRS; repair++) {
      if (signal.aborted) break;
      update({ phase: 'testing', revision: candidate.revision, candidateId: candidate.candidateId });
      const outcome = await this.localChecks.runTests(candidate, runnerOptions);
      report = withTruncation({ ...outcome, revision: candidate.revision, candidateId: candidate.candidateId,
        testSetId: candidate.testSetId, checkedAt: Date.now() }, diagnostics);
      attempts.push(report);
      update({ attempts: attempts.slice() });
      if (!model || diagnostics?.truncated || report.state !== 'failed' || !report.repairable || repair === MAX_TEST_REPAIRS || signal.aborted) return report;

      let revision = candidate.revision;
      const current = () => this.workspaces.info(id)?.revision === revision;
      const changed = () => ({ ...report, detail: '候选修订已变化，请对当前修订重新运行测试' });
      if (!current()) return changed();
      const selected = new Set(initial.testFiles.map((name) => name.toLowerCase()));
      const execute = (operation, options = {}) => {
        if (!current()) throw new StoreError('候选修订已变化', 'CONFLICT');
        if (operation === 'patch' && options.changes?.some((change) => typeof change?.path === 'string' &&
          (isProjectTestAsset(change.path) || selected.has(change.path.toLowerCase())))) {
          throw new StoreError('自动修复只能修改候选实现，基线测试和夹具受保护', 'PERMISSION_DENIED');
        }
        const result = this.workspaces[operation](id, options);
        if (operation === 'patch') { revision = result.revision; this._publish(task); }
        return result;
      };
      update({ phase: 'repairing' });
      const edited = await editWorkspace({ task, model, execute, failure: report, signal, stopped: () => signal.aborted || !current() });
      if (signal.aborted) break;
      if (!current()) return changed();
      diagnostics = { ...edited, truncationRetries: (diagnostics?.truncationRetries || 0) + (edited.truncationRetries || 0) };
      if (!edited.patches || revision === candidate.revision) return withTruncation({ ...report, detail: '模型未生成可重跑的候选变更' }, diagnostics);
      candidate = this.workspaces.testCandidate(id, revision, initial.testFiles);
      if (candidate.testSetId !== initial.testSetId) return { ...report, detail: '固定测试集合已变化，请重新运行项目测试' };
    }
    return report;
  }

  cancelCheck(id, scope) {
    this._owned(id, scope);
    const active = this.checking.get(id);
    active?.controller.abort();
    return { requested: !!active };
  }

  cancel(id, scope) {
    const task = this._owned(id, scope);
    const view = this._view(task);
    if (TERMINAL.has(view.state)) return view;
    this._once(`cancel_${id}`, { at: Date.now() });
    this.checking.get(id)?.controller.abort();
    // 取消和首次派发竞争同一个独占记录；未派发的任务取消后不会再启动。
    this._once(`route_${id}`, { cancelled: true, at: Date.now() });
    const pending = this._publish(task);
    if (this.timer && !TERMINAL.has(pending.state)) this._background(task);
    return pending;
  }

  _observe(id, snapshot) {
    const { revision, state, detail } = snapshot || {};
    if (snapshot?.id !== id || !Number.isSafeInteger(revision) || revision < 1 || !REMOTE_STATES.has(state)) {
      throw new Error('隔离运行器返回了无效的任务状态');
    }
    const last = this._latest(id);
    if (last && (revision <= last.revision || TERMINAL.has(last.state))) return false;
    return this._once(`result_${id}_${revision}`, { revision, state, detail: typeof detail === 'string' ? detail.slice(0, 600) : '', at: Date.now() });
  }

  async _sync(task) {
    const { id } = task;
    const signal = this.abort.signal;
    const original = this._view(task);
    if (task.localSkill || !this.runner || signal.aborted || original.state === 'waiting_workspace' || TERMINAL.has(original.state)) return original;
    const routeKey = `route_${id}`;
    let changed = false;
    try {
      const { id: runnerId } = await this.runner.probe({ signal });
      if (signal.aborted) return this._view(task);
      if (typeof runnerId !== 'string' || !runnerId) throw new Error('隔离运行器标识无效');
      if (!this._read(routeKey)) changed = this._once(routeKey, { runnerId, at: Date.now() });
      const route = this._read(routeKey);
      if (route.cancelled) return this._view(task);
      if (route.runnerId !== runnerId) throw new Error('当前运行器和任务绑定的运行器不同');

      // 先查同一任务 ID。网络在启动或取消响应前断开时，恢复以运行器的实际状态为准。
      const observed = await this.runner.inspect(id, { signal });
      if (signal.aborted) return this._view(task);
      if (observed) changed = this._observe(id, observed) || changed;
      const current = this._latest(id);
      if (!TERMINAL.has(current?.state)) {
        let result;
        if (this._read(`cancel_${id}`)) {
          if (observed?.state !== 'cancelling' || observed.revision !== current?.revision) {
            result = await this.runner.cancel(id, { signal });
          }
        } else if (!observed && !current) {
          if (this.workspaces && !original.workspace) throw new Error('旧任务缺少已授权的工作区快照');
          const job = { ...task, limits: RUN_LIMITS };
          if (this.workspaces) job.workspace = this.workspaces.bundle(id);
          result = await this.runner.start(job, { signal });
        } else if (!observed) {
          throw new Error('运行器暂时找不到已启动的任务');
        }
        if (signal.aborted) return this._view(task);
        if (result) changed = this._observe(id, result) || changed;
      }
      if (this._read(`fault_${id}`)) { this.adapter.remove(`fault_${id}`); changed = true; }
    } catch (err) {
      if (signal.aborted) return this._view(task);
      const detail = String(err?.message || '隔离运行器暂不可用').slice(0, 300);
      const key = `fault_${id}`;
      if (this._read(key)?.detail !== detail) {
        this.adapter.set(key, JSON.stringify({ detail, at: Date.now() }));
        changed = true;
      }
    }
    return changed ? this._publish(task) : this._view(task);
  }

  reconcile(id, scope) {
    const task = this._owned(id, scope);
    if (!this.active.has(id)) {
      this.active.set(id, this._sync(task).finally(() => this.active.delete(id)));
    }
    return this.active.get(id);
  }

  _background(task) { this.reconcile(task.id, task).catch(() => {}); }

  start() {
    if (this.timer || !this.runner) return;
    let next = 0;
    const poll = () => {
      try {
        const pending = this._tasks().filter((item) => {
          if (this.active.has(item.id)) return false;
          const { state } = this._view(item);
          return state !== 'waiting_workspace' && !TERMINAL.has(state);
        });
        if (pending.length) {
          next %= pending.length;
          this._background(pending[next++]);
        }
      } catch (err) { console.warn('[engineering] 无法读取任务状态', err.code || err.name); }
    };
    this.timer = setInterval(poll, 1500);
    this.timer.unref();
    poll();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
    for (const run of this.checking.values()) run.controller.abort();
    await Promise.allSettled([...this.active.values(), ...[...this.checking.values()].map((run) => run.result)]);
    await Promise.allSettled(this.releasing.values());
  }
}

module.exports = { EngineeringJobs };
