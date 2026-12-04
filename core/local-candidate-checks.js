'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeTempDir } = require('./native-path');
const { StoreError } = require('./store');
const { compareObservations } = require('./engineering-acceptance');
const { buildInputs, buildOutputPath, seedNpm, collectArtifacts } = require('./npm-build');
const { startupInputs, assessStartup } = require('./engineering-startup');
const { httpStartup, compareBrowser } = require('./engineering-web-checks');
const { checkConfigs, checkImages } = require('./engineering-resources');
const { runMigration } = require('./engineering-migration');
const { checkDocs } = require('./engineering-docs');
const { readPlainTree } = require('./engineering-workspaces');

const ASSETS = ['windows-sandbox.ps1', 'WindowsSandbox.cs'];
const TIMEOUT = 30000;
const ACCEPTANCE_CASE_TIMEOUT = 5000;
const BUILD_TIMEOUT = 65000;
const STARTUP_TIMEOUT = 8000;
const BACKEND = 'windows-appcontainer';
const MAX_OUTPUT = 256 * 1024;

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function trustedNode(env) {
  const choices = env.WORKBENCH_LOCAL_NODE ? [env.WORKBENCH_LOCAL_NODE]
    : !process.versions.electron ? [process.execPath]
      : (env.PATH || env.Path || '').split(path.delimiter)
        .map((dir) => dir.trim().replace(/^"|"$/g, '')).filter((dir) => /^[A-Za-z]:[\\/]/.test(dir))
        .map((dir) => path.join(dir, 'node.exe'));
  for (const file of choices) {
    if (!/^[A-Za-z]:[\\/]/.test(file)) continue;
    try {
      const resolved = fs.realpathSync.native(file);
      if (path.basename(resolved).toLowerCase() === 'node.exe' && fs.statSync(resolved).isFile()) return resolved;
    } catch (err) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(err.code)) throw err; }
  }
  return null;
}

function trustedPython(env) {
  const candidates = env.WORKBENCH_LOCAL_PYTHON ? [env.WORKBENCH_LOCAL_PYTHON] : (env.PATH || env.Path || '')
    .split(path.delimiter).map(dir => dir.trim().replace(/^"|"$/g, '')).filter(dir => /^[A-Za-z]:[\\/]/.test(dir))
    .map(dir => path.join(dir, 'python.exe'));
  for (const file of candidates) {
    if (!/^[A-Za-z]:[\\/]/.test(file)) continue;
    try {
      const executable = fs.realpathSync.native(file);
      const dir = path.dirname(executable);
      if (path.basename(executable).toLowerCase() !== 'python.exe' || !fs.statSync(executable).isFile()) continue;
      const names = fs.readdirSync(dir);
      if (names.some(name => /^python3\d+\.dll$/i.test(name)) &&
        (names.some(name => /^python3\d+\.zip$/i.test(name)) || fs.existsSync(path.join(dir, 'Lib', 'os.py')))) return executable;
    } catch (err) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err; }
  }
  return null;
}

function stagePython(executable, runtime) {
  const root = path.dirname(executable);
  let entries = 0, size = 0;
  function copy(source, target) {
    const entry = fs.lstatSync(source);
    if (++entries > 8000 || entry.isSymbolicLink()) throw new StoreError('Python 运行时目录无效或过大', 'METHOD_NOT_ALLOWED');
    if (entry.isDirectory()) {
      fs.mkdirSync(target);
      for (const name of fs.readdirSync(source)) {
        if (!['site-packages', '__pycache__', 'test', 'tests', 'idlelib', 'ensurepip'].includes(name.toLowerCase())) {
          copy(path.join(source, name), path.join(target, name));
        }
      }
      return;
    }
    if (!entry.isFile() || (size += entry.size) > 96 * 1024 * 1024) {
      throw new StoreError('Python 运行时文件无效或过大', 'METHOD_NOT_ALLOWED');
    }
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  }
  for (const name of fs.readdirSync(root)) {
    if (/^(?:python\.exe|python3\d*\.(?:zip|dll)|vcruntime\d+(?:_\d+)?\.dll|[^\\/]+\.pyd|Lib|DLLs)$/i.test(name)) {
      copy(path.join(root, name), path.join(runtime, name));
    }
  }
}

function launchWindows(request, helper, env, signal) {
  const system = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  if (!/^[A-Za-z]:[\\/]/.test(system)) throw new StoreError('Windows 系统目录无效', 'METHOD_NOT_ALLOWED');
  const hostDir = path.dirname(helper);
  // Add-Type uses the legacy Windows compiler's temporary-file APIs. Its temporary
  // path must be independent of the potentially deep workspace control directory.
  const compilerTemp = os.tmpdir();
  const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper], {
      cwd: hostDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: system, WINDIR: system, PATH: path.join(system, 'System32'), TEMP: compilerTemp, TMP: compilerTemp },
    });
    const output = [];
    const diagnostics = [];
    let size = 0;
    let overflow = false;
    let timeout;
    const watchdog = setTimeout(() => child.kill(), request.timeoutMs + 15000);
    function cancel() {
      try { fs.writeFileSync(request.cancelFile, 'cancel', { flag: 'wx' }); } catch { /* Already cancelled or the watchdog will stop it. */ }
      timeout ||= setTimeout(() => child.kill(), 5000);
    }
    const finish = () => {
      clearTimeout(watchdog);
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const collect = (target) => (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) { overflow = true; child.kill(); }
      else target.push(chunk);
    };
    child.stdout.on('data', collect(output));
    child.stderr.on('data', collect(diagnostics));
    child.stdin.on('error', () => {});
    child.on('error', (err) => { finish(); reject(new StoreError(`本机隔离启动失败 (${err.code || err.name})`, 'METHOD_NOT_ALLOWED')); });
    child.on('close', (code) => {
      finish();
      if (signal?.aborted) { resolve({ backend: BACKEND, cancelled: true }); return; }
      if (overflow) { reject(new StoreError('本机隔离检查输出超过上限', 'STORAGE_ERROR')); return; }
      if (code !== 0) {
        const detail = Buffer.concat(diagnostics).toString('utf8').trim().split(/\r?\n/).find(Boolean)?.slice(0, 240);
        reject(new StoreError(`本机隔离运行器退出 (${code ?? 'timeout'})${detail ? `：${detail}` : ''}`, 'METHOD_NOT_ALLOWED'));
        return;
      }
      try { resolve(JSON.parse(Buffer.concat(output).toString('utf8').trim())); }
      catch { reject(new StoreError('本机隔离运行器返回格式无效', 'STORAGE_ERROR')); }
    });
    child.stdin.end(JSON.stringify(request), 'utf8');
  });
}

class LocalCandidateChecks {
  constructor({ root, env = process.env, browserProbe = null, imageProbe = null }) {
    this.root = root;
    this.env = env;
    this.browserProbe = browserProbe;
    this.imageProbe = imageProbe;
  }

  skillRuntimes(sourceDir) {
    const external = file => Boolean(file && (!sourceDir || !inside(sourceDir, file)));
    return { javascript: external(trustedNode(this.env)), python: external(trustedPython(this.env)) };
  }

  async runSkill(candidate, skill, { sourceDir, signal } = {}) {
    if (process.platform !== 'win32') throw new StoreError('Skill 脚本需要 Windows AppContainer', 'METHOD_NOT_ALLOWED');
    const executable = skill.runtime === 'python' ? trustedPython(this.env) : this.#nodeFor(sourceDir);
    if (!executable || inside(sourceDir, executable)) {
      throw new StoreError('需要工作区以外的 Windows Python，可通过 WORKBENCH_LOCAL_PYTHON 指定 python.exe。', 'METHOD_NOT_ALLOWED');
    }
    const { result } = await this.#execute(candidate, executable, 'skill', skill, signal);
    if (result?.backend !== BACKEND) throw new StoreError('无法确认 Skill 脚本的 AppContainer 隔离', 'STORAGE_ERROR');
    return result;
  }

  async run(candidate, { sourceDir, signal } = {}) {
    if (process.platform !== 'win32') throw new StoreError('本机隔离检查需要 Windows', 'METHOD_NOT_ALLOWED');
    const files = candidate.files.filter((file) => /\.(?:js|cjs|mjs)$/i.test(file.path));
    if (!files.length) return { backend: BACKEND, state: 'skipped', checked: 0, issues: [], detail: '候选副本没有 JavaScript 文件可供语法检查' };
    const executable = this.#nodeFor(sourceDir);
    if (signal?.aborted) return { backend: BACKEND, state: 'cancelled', checked: 0, issues: [] };
    const { result, stage } = await this.#execute(candidate, executable, 'check', files.map((file) => file.path), signal);
    if (result?.backend !== BACKEND) throw new StoreError('本机运行器未确认 Windows 隔离', 'STORAGE_ERROR');
    if (result.cancelled) return { backend: BACKEND, state: 'cancelled', checked: 0, issues: [] };
    if (result.timedOut) return { backend: BACKEND, state: 'failed', checked: 0, issues: [], detail: '本机隔离检查超时' };
    let report;
    try { report = JSON.parse(result.stdout); } catch {
      const detail = String(result.stderr || '').replaceAll(stage, '<检查目录>').trim().slice(0, 260);
      throw new StoreError(`候选语法检查没有返回有效结果${detail ? `：${detail}` : ''}`, 'STORAGE_ERROR');
    }
    if (report?.checked !== files.length || !Number.isInteger(report.failed) || report.failed < 0 || report.failed > report.checked ||
        !Array.isArray(report.issues) || result.exitCode !== (report.failed ? 1 : 0)) {
      throw new StoreError('候选语法检查返回不完整', 'STORAGE_ERROR');
    }
    return { backend: BACKEND, state: report.failed ? 'failed' : 'passed', checked: report.checked, failed: report.failed, issues: report.issues };
  }

  async runTests(candidate, { sourceDir, signal } = {}) {
    const incomplete = (detail, state = 'failed') => ({ backend: BACKEND, state, checked: 0, failed: 0, issues: [], detail, repairable: false });
    if (signal?.aborted) return incomplete('本机项目测试已取消', 'cancelled');
    const files = candidate.testFiles;
    if (!Array.isArray(files)) return incomplete('缺少固定测试文件清单');
    if (!files.length) return incomplete('没有已固定的 JavaScript 测试文件', 'skipped');
    if (process.platform !== 'win32') return incomplete('本机项目测试需要 Windows AppContainer');
    const staged = new Set(candidate.files.map((file) => file.path));
    if (new Set(files).size !== files.length || files.some((file) => typeof file !== 'string' ||
        !/\.(?:js|cjs|mjs)$/i.test(file) || !staged.has(file))) {
      return incomplete('固定测试文件清单与候选副本不匹配');
    }

    let result;
    try {
      ({ result } = await this.#execute(candidate, this.#nodeFor(sourceDir), 'test', files, signal));
    } catch (err) {
      if (signal?.aborted) return incomplete('本机项目测试已取消', 'cancelled');
      return incomplete(err instanceof StoreError ? err.message : '无法准备本机项目测试的隔离副本');
    }
    if (result?.backend !== BACKEND) return incomplete('本机运行器未确认 Windows 隔离');
    if (result.cancelled || signal?.aborted) return incomplete('本机项目测试已取消', 'cancelled');
    if (result.timedOut) return incomplete('本机项目测试超时');
    let report;
    try { report = JSON.parse(result.stdout); } catch {
      return { ...incomplete('本机项目测试没有返回完整的结构化结果'), exitCode: result.exitCode };
    }
    const pass = report?.state === 'passed';
    if ((!pass && report?.state !== 'failed') || result.exitCode !== (pass ? 0 : 1) ||
        !Number.isSafeInteger(report.checked) || report.checked < 0 || !Number.isSafeInteger(report.failed) ||
        report.failed < 0 || report.failed > report.checked || !Number.isSafeInteger(report.completedFiles) ||
        report.completedFiles < 0 || report.completedFiles > files.length || report.completedFiles > report.checked ||
        typeof report.repairable !== 'boolean' || (pass && (report.failed !== 0 || report.repairable || report.completedFiles !== files.length)) ||
        (report.repairable && (report.failed === 0 || report.completedFiles !== files.length)) ||
        (report.detail !== undefined && (typeof report.detail !== 'string' || report.detail.length > 240)) ||
        !Array.isArray(report.issues) || report.issues.length > 32 || report.issues.some((issue) =>
          !issue || !files.includes(issue.path) || typeof issue.message !== 'string' || issue.message.length > 440)) {
      return { ...incomplete('本机项目测试返回的计数、执行状态或退出码无效'), exitCode: result.exitCode };
    }
    const { state, checked, failed, issues, detail, repairable } = report;
    return { backend: BACKEND, state, exitCode: result.exitCode, checked, failed, issues, ...(detail ? { detail } : {}), repairable };
  }

  async runAcceptance(candidate, acceptance, { sourceDir, signal } = {}) {
    const incomplete = (detail, state = 'skipped') => ({ backend: BACKEND, state, checked: 0, failed: 0, issues: [], detail });
    if (signal?.aborted) return incomplete('进程外验收已取消', 'cancelled');
    if (process.platform !== 'win32') return incomplete('进程外验收需要 Windows AppContainer');
    if (!candidate.files.some((file) => file.path === acceptance.request.entry)) {
      return incomplete('候选修订中找不到指定的验收入口');
    }
    const { entry, exportName, inputs } = acceptance.request;
    const observations = [];
    const exitCodes = [];
    for (const args of inputs) {
      let result;
      try {
        // Each process sees only its own input. The host holds the expected values and owns the verdict.
        ({ result } = await this.#execute(candidate, this.#nodeFor(sourceDir), 'accept', { entry, exportName, inputs: [args] }, signal));
      } catch (err) {
        if (signal?.aborted) return incomplete('进程外验收已取消', 'cancelled');
        return incomplete(err instanceof StoreError ? err.message : '无法启动候选验收进程');
      }
      if (result?.backend !== BACKEND) return incomplete('本机运行器未确认 Windows 隔离');
      if (result.cancelled || signal?.aborted) return incomplete('进程外验收已取消', 'cancelled');
      if (result.timedOut) return incomplete('进程外验收超时');
      if (typeof result.stdout !== 'string' || Buffer.byteLength(result.stdout) >= 24000) return incomplete('候选观测输出无效或超出上限');
      let packet;
      try { packet = JSON.parse(result.stdout); }
      catch { return incomplete('候选进程未返回完整的观测结果'); }
      if (!packet || Object.keys(packet).length !== 1 || !Array.isArray(packet.observations) || packet.observations.length !== 1 ||
          result.exitCode !== (packet.observations[0]?.returned === true ? 0 : 1)) {
        return incomplete('候选观测与进程退出状态不一致');
      }
      observations.push(packet.observations[0]);
      exitCodes.push(result.exitCode);
    }
    return { ...compareObservations(acceptance, observations), backend: BACKEND, exitCodes };
  }

  async runBuild(candidate, { sourceDir, signal, outputDir = 'dist', script = 'build', installOnly = false } = {}) {
    const incomplete = (detail, state = 'skipped') => ({ backend: BACKEND, state, detail, issues: [], logs: [], ...(installOnly ? { installOnly } : {}) });
    if (signal?.aborted) return incomplete('候选构建已取消', 'cancelled');
    if (process.platform !== 'win32') return incomplete('候选构建需要 Windows AppContainer');
    const files = installOnly ? candidate.files.filter(({ path }) => path === 'package.json' || path === 'package-lock.json') : candidate.files;
    const output = installOnly ? null : buildOutputPath(outputDir, files);
    const input = buildInputs(candidate, script, { installOnly });
    let execution;
    try {
      ({ result: execution } = await this.#execute({ ...candidate, files }, this.#nodeFor(sourceDir), 'build', {
        files: files.map((file) => file.path), script: installOnly ? null : input.script, installOnly,
      }, signal, { build: { input, output, sourceDir } }));
    } catch (err) {
      if (signal?.aborted) return incomplete('候选构建已取消', 'cancelled');
      return incomplete(err instanceof StoreError ? err.message : '无法准备或完成本机隔离构建');
    }
    if (execution?.backend !== BACKEND) return incomplete('本机运行器未确认 Windows 隔离');
    if (execution.cancelled || signal?.aborted) return incomplete('候选构建已取消', 'cancelled');
    if (execution.timedOut) return incomplete('本机隔离构建超时', 'failed');
    let report;
    try {
      if (typeof execution.stdout !== 'string' || Buffer.byteLength(execution.stdout) >= 24000) throw new Error();
      report = JSON.parse(execution.stdout);
    } catch { return incomplete('构建进程未返回完整的执行日志'); }
    const code = (value) => value === null || Number.isSafeInteger(value);
    const passed = report?.installExitCode === 0 && report?.buildExitCode === (installOnly ? null : 0);
    if (!report || !code(report.installExitCode) || !code(report.buildExitCode) || execution.exitCode !== (passed ? 0 : 1) ||
        (report.buildExitCode !== null && (installOnly || report.installExitCode !== 0)) || !Array.isArray(report.logs) || report.logs.length > 2 ||
        report.logs.some((log) => !log || !['install', 'build'].includes(log.phase) || typeof log.text !== 'string' || Buffer.byteLength(log.text) > 10000)) {
      return incomplete('构建日志与进程退出状态不一致');
    }
    const { installExitCode, buildExitCode, logs, detail } = report;
    const result = { backend: BACKEND, state: passed ? 'passed' : 'failed', ...(installOnly ? { installOnly } : { script, outputDir: output }),
      installExitCode, buildExitCode, logs, issues: [] };
    if (typeof detail === 'string') result.detail = detail.slice(0, 240);
    if (passed && !installOnly) {
      if (execution.artifactError) return { ...result, state: 'skipped', detail: execution.artifactError };
      Object.assign(result, execution.artifactEvidence);
      if (!result.artifactCount) return { ...result, state: 'skipped', detail: `构建脚本退出 0，但 ${output} 没有可校验的产物` };
    }
    return result;
  }

  async runStartup(candidate, definition, { sourceDir, signal } = {}) {
    return this.#runDialogue(candidate, definition, 'startup', { sourceDir, signal });
  }

  async runHttp(candidate, definition, options = {}) {
    return this.#runDialogue(candidate, httpStartup(definition), 'http', options, definition.exportName || 'default');
  }

  async runBrowser(candidate, definition, { signal } = {}) {
    const incomplete = (detail, state = 'skipped') => ({ state, checked: 0, failed: 0, issues: [], detail });
    if (signal?.aborted) return incomplete('浏览器验收已取消', 'cancelled');
    if (!this.browserProbe) return incomplete('浏览器验收需要 Electron 桌面宿主');
    if (!candidate.files.some((file) => file.path === definition.entry)) return incomplete('候选修订中找不到指定的 HTML');
    try {
      const steps = definition.steps.map(({ expected, ...step }) => step);
      const response = await this.browserProbe(candidate, { entry: definition.entry, steps }, { signal });
      if (signal?.aborted) return incomplete('浏览器验收已取消', 'cancelled');
      return compareBrowser(definition, response);
    } catch (err) {
      if (signal?.aborted) return incomplete('浏览器验收已取消', 'cancelled');
      return incomplete(err instanceof StoreError ? err.message : '浏览器无法完成验收或已超时', 'failed');
    }
  }

  runConfig(candidate, definition) {
    return checkConfigs(candidate, definition);
  }

  runDocs(candidate, definition, { sourceDir, signal } = {}) {
    const runExample = process.platform === 'win32' ? async (example) => {
      const executable = this.#nodeFor(sourceDir);
      const { result } = await this.#execute(candidate, executable, 'example', example, signal);
      return result;
    } : undefined;
    return checkDocs(candidate, definition, runExample, { signal });
  }

  async runImages(candidate, definition, { signal } = {}) {
    const incomplete = (detail, state = 'skipped') => ({ state, checked: 0, failed: 0, issues: [], detail });
    if (signal?.aborted) return incomplete('图片验收已取消', 'cancelled');
    if (!this.imageProbe) return incomplete('图片验收需要 Electron 桌面宿主');
    try {
      const response = await this.imageProbe(candidate, definition.files.map(({ path }) => path), { signal });
      if (signal?.aborted) return incomplete('图片验收已取消', 'cancelled');
      return checkImages(definition, response);
    } catch {
      return signal?.aborted ? incomplete('图片验收已取消', 'cancelled') : incomplete('无法完成候选图片解码', 'failed');
    }
  }

  runMigration(candidate, definition, options = {}) {
    return runMigration(definition, (step, capture) => this.#runDialogue(candidate, step, 'startup', {
      ...options, captureMigrationData: capture?.captureMigrationData === true,
    }), options);
  }

  async #runDialogue(candidate, definition, kind, { sourceDir, signal, captureMigrationData }, exportName) {
    const incomplete = (detail, state = 'skipped') => ({ backend: BACKEND, state, checked: 0, failed: 0, issues: [], detail });
    if (signal?.aborted) return incomplete('候选启动验收已取消', 'cancelled');
    if (process.platform !== 'win32') return incomplete('候选启动验收需要 Windows AppContainer');
    if (!candidate.files.some((file) => file.path === definition.entry)) return incomplete('候选修订中找不到指定的启动入口');
    const inputs = startupInputs(definition);
    let result;
    try {
      ({ result } = await this.#execute(candidate, this.#nodeFor(sourceDir), kind, { entry: definition.entry, inputs, exportName }, signal, { captureMigrationData }));
    } catch (err) {
      if (signal?.aborted) return incomplete('候选启动验收已取消', 'cancelled');
      return incomplete(err instanceof StoreError ? err.message : '无法启动候选验收进程');
    }
    if (result?.backend !== BACKEND) return incomplete('本机运行器未确认 Windows 隔离');
    if (result.cancelled || signal?.aborted) return incomplete('候选启动验收已取消', 'cancelled');
    const report = assessStartup(definition, inputs, result, kind === 'http' ? ({ method, path }) => `${method} ${path}` : undefined);
    return { ...report, backend: BACKEND, ...(Object.hasOwn(result, 'migrationData') ? { migrationData: result.migrationData } : {}) };
  }

  #nodeFor(sourceDir) {
    const executable = trustedNode(this.env);
    if (!executable || (sourceDir && inside(sourceDir, executable))) {
      throw new StoreError('未找到工作区以外的 Node.js。可通过 WORKBENCH_LOCAL_NODE 指定本机 node.exe。', 'METHOD_NOT_ALLOWED');
    }
    return executable;
  }

  async #execute(candidate, executable, kind, files, signal, { build, captureMigrationData } = {}) {
    // npm and its generated Windows shims add multiple levels to the run path.
    // Keep the disposable build shorter than the persisted task storage path.
    const stageRoot = build ? fs.realpathSync.native(os.tmpdir()) : this.root;
    if (build?.sourceDir && inside(build.sourceDir, stageRoot)) {
      throw new StoreError('本机构建的临时目录必须位于原工作区之外', 'METHOD_NOT_ALLOWED');
    }
    fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    const root = fs.realpathSync.native(stageRoot);
    const stage = makeTempDir(path.join(root, build ? 'my-ip-build-run-' : '.check-'));
    try {
      const [workDir, runtimeDir, scratchDir, hostDir] = ['candidate', 'runtime', 'scratch', 'host'].map((name) => {
        const dir = path.join(stage, name);
        fs.mkdirSync(dir, { mode: 0o700 });
        return dir;
      });
      for (const file of candidate.files) {
        const destination = path.resolve(workDir, file.path);
        if (destination === workDir || !inside(workDir, destination)) throw new StoreError('候选文件路径越界', 'PATH_ESCAPE_DENIED');
        fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        fs.writeFileSync(destination, file.bytes, { flag: 'wx', mode: 0o600 });
      }
      const isSkill = kind === 'skill';
      const isPython = isSkill && files.runtime === 'python';
      const stagedExecutable = path.join(runtimeDir, isPython ? 'python.exe' : 'node.exe');
      if (isPython) stagePython(executable, runtimeDir);
      else fs.copyFileSync(executable, stagedExecutable, fs.constants.COPYFILE_EXCL);
      let args;
      if (isSkill) {
        const skillDir = path.join(runtimeDir, 'skill');
        for (const file of files.files) {
          const destination = path.resolve(skillDir, file.path);
          if (destination === skillDir || !inside(skillDir, destination)) throw new StoreError('Skill 文件路径越界', 'PATH_ESCAPE_DENIED');
          fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
          fs.writeFileSync(destination, file.bytes, { flag: 'wx', mode: 0o600 });
        }
        const entry = path.join(skillDir, files.entry);
        args = (isPython ? ['-E', '-s', '-S', '-B', '-X', 'utf8'] : ['--no-addons', '--no-global-search-paths'])
          .concat(entry, files.args);
      } else if (kind === 'startup') args = ['--no-addons', '--no-global-search-paths', path.join(workDir, files.entry)];
      else if (kind === 'example') {
        const entry = path.join(workDir, path.dirname(files.path), `.doc-example-${randomUUID()}.${files.extension}`);
        fs.writeFileSync(entry, files.code, { flag: 'wx', mode: 0o600 });
        args = ['--no-addons', '--no-global-search-paths', entry];
      }
      else {
        const driverName = `${kind}-js.cjs`;
        const driver = path.join(runtimeDir, driverName);
        fs.writeFileSync(driver, fs.readFileSync(path.join(__dirname, 'native', driverName)), { flag: 'wx' });
        const manifest = kind === 'http' ? { entry: files.entry, exportName: files.exportName } : files;
        fs.writeFileSync(path.join(runtimeDir, `${kind}-files.json`), JSON.stringify(manifest), { flag: 'wx' });
        args = kind === 'accept' || kind === 'http' ? ['--no-addons', '--no-global-search-paths', driver] : [driver];
      }
      for (const asset of ASSETS) fs.writeFileSync(path.join(hostDir, asset), fs.readFileSync(path.join(__dirname, 'native', asset)), { flag: 'wx' });
      if (build) seedNpm(runtimeDir, executable, this.env, build.input, build.sourceDir);
      const interactive = kind === 'startup' || kind === 'http';
      const timeoutMs = interactive ? STARTUP_TIMEOUT : ['accept', 'example'].includes(kind) ? ACCEPTANCE_CASE_TIMEOUT : build ? BUILD_TIMEOUT : TIMEOUT;
      const result = await launchWindows({
        executable: stagedExecutable, args, workDir, runtimeDir, scratchDir,
        cancelFile: path.join(hostDir, 'cancel'), timeoutMs,
        ...(interactive ? { startupInputs: files.inputs } : {}),
        ...(isSkill ? { skill: true } : {}),
      }, path.join(hostDir, 'windows-sandbox.ps1'), this.env, signal);
      if (isSkill && result?.backend === BACKEND && result.exitCode === 0 && !result.cancelled && !result.timedOut && !signal?.aborted) {
        result.files = readPlainTree(workDir, { maxFiles: 4000, maxBytes: 32 * 1024 * 1024, maxFileBytes: 8 * 1024 * 1024 });
      }
      if (build?.output && result?.backend === BACKEND && result.exitCode === 0 && !result.cancelled && !signal?.aborted) {
        try { result.artifactEvidence = collectArtifacts(path.join(scratchDir, 'project'), build.output); }
        catch (err) { result.artifactError = err instanceof StoreError ? err.message : '无法安全读取构建产物'; }
      }
      if (captureMigrationData && result?.backend === BACKEND && result.startupExchanged === true &&
          result.exitCode === 0 && !result.cancelled && !result.timedOut && !signal?.aborted) {
        try { result.migrationData = readMigrationData(scratchDir); }
        catch { /* Missing or unsafe output is a failed migration assertion. */ }
      }
      return { result, stage };
    } finally {
      const entry = fs.lstatSync(stage, { throwIfNoEntry: false });
      if (entry?.isDirectory() && !entry.isSymbolicLink() && fs.realpathSync.native(stage) === stage && path.dirname(stage) === root) {
        fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }
}

function readMigrationData(scratch) {
  if (path.relative(scratch, fs.realpathSync.native(scratch)) || fs.lstatSync(scratch).isSymbolicLink()) throw new Error();
  const file = path.join(scratch, 'migration-data.json');
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size > 3072n || path.relative(file, fs.realpathSync.native(file))) throw new Error();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino || before.nlink !== 1n || before.size !== entry.size) throw new Error();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw new Error();
      offset += read;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { fs.closeSync(fd); }
}

module.exports = { LocalCandidateChecks, trustedNode };
