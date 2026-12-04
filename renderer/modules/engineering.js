'use strict';

;(function (root) {
  const states = {
    queued: '待执行', waiting_runner: '等待运行器', starting: '正在提交', running: '执行中',
    verifying: '校验中', awaiting_approval: '等待授权', cancelling: '正在取消',
    succeeded: '运行器报告完成', failed: '失败', cancelled: '已取消', waiting_workspace: '待选择文件夹',
  };
  const terminal = new Set(['succeeded', 'failed', 'cancelled']);
  const changes = { added: '新增', modified: '修改', deleted: '删除' };
  const checkNames = { config: '配置验收', images: '图片与图标验收', migration: '迁移演练',
    docs: '文档验收', http: 'HTTP 验收', browser: '浏览器验收', startup: '候选启动验收', build: '候选构建',
    acceptance: '进程外验收', tests: '项目测试', repair: '测试与修复', syntax: '语法检查' };
  let unsubscribe;

  function showWorkspace(ctx, UI, id, editable, capabilities, initial = 'list') {
    const { localChecksAvailable: localChecks, projectTestsAvailable: projectTests,
      externalAcceptanceAvailable: externalAcceptance, candidateBuildAvailable: candidateBuild,
      candidateStartupAvailable: candidateStartup, candidateHttpAvailable: candidateHttp,
      candidateBrowserAvailable: candidateBrowser, candidateConfigAvailable: candidateConfig,
      candidateImagesAvailable: candidateImages, candidateMigrationAvailable: candidateMigration,
      candidateDocsAvailable: candidateDocs, candidateApplyAvailable: candidateApply, candidateReleaseAvailable: candidateRelease } = capabilities;
    let stopCheckUpdates;
    const modal = UI.modal({
      title: '候选工作区', wide: true,
      body: `<div class="engineering-actions">
        <button class="btn btn-outline" data-files>文件列表</button>
        <button class="btn btn-outline" data-diff>差异预览</button>
        ${editable ? '<button class="btn btn-primary" data-assist>用当前模型修改副本</button>' : ''}
        ${editable && localChecks ? '<button class="btn btn-outline" data-check disabled>运行语法检查</button><button class="btn btn-outline" data-cancel-check hidden>取消检查</button>' : ''}
        ${editable && projectTests ? '<button class="btn btn-outline" data-project-test disabled>运行项目测试</button><button class="btn btn-outline" data-test-repair disabled>测试并自动修复</button>' : ''}
      </div>
      ${editable && projectTests ? '<label class="engineering-file-search">测试文件（可选）<input class="input" data-test-files maxlength="4096" placeholder="相对路径，用逗号分隔。留空时自动查找"></label>' : ''}
      ${editable && externalAcceptance ? `<details class="engineering-acceptance">
        <summary>进程外验收</summary>
        <label>验收 JSON<textarea class="input" data-acceptance-contract rows="5" maxlength="36000"
          placeholder='{"entry":"calc.cjs","exportName":"sum","cases":[{"args":[2,3],"expected":5}]}'></textarea></label>
        <button class="btn btn-outline" data-accept disabled>运行进程外验收</button>
      </details>` : ''}
      ${editable && candidateBuild ? `<details class="engineering-acceptance">
        <summary>候选构建</summary>
        <label>npm 脚本名<input class="input" data-build-script value="build" maxlength="64"></label>
        <label>产物目录<input class="input" data-build-output value="dist" maxlength="200"></label>
        <div class="engineering-actions">
          <button class="btn btn-outline" data-install disabled>仅验证依赖安装</button>
          <button class="btn btn-outline" data-build disabled>离线安装并构建</button>
        </div>
      </details>` : ''}
      ${editable && candidateStartup ? `<details class="engineering-acceptance">
        <summary>候选启动验收</summary>
        <label>启动验收 JSON<textarea class="input" data-startup-contract rows="5" maxlength="36000"
          placeholder='{"entry":"service.cjs","cases":[{"request":{"amount":5},"expected":{"total":5}}]}'></textarea></label>
        <p class="engineering-notice">先输出 {"type":"ready"}，再逐条回复 {"type":"response","id":"请求 ID","value":结果}。诊断写到标准错误，标准输入结束后正常退出。</p>
        <button class="btn btn-outline" data-startup disabled>启动并验证行为</button>
      </details>` : ''}
      ${editable && candidateHttp ? `<details class="engineering-acceptance">
        <summary>HTTP 验收</summary>
        <label>请求与期望值 JSON<textarea class="input" data-http-contract rows="5" maxlength="36000"
          placeholder='{"entry":"server.cjs","cases":[{"method":"GET","path":"/health","expected":{"status":200,"body":"ok"}}]}'></textarea></label>
        <p class="engineering-notice">入口导出 Node.js 请求处理函数 (req, res)，可用 exportName 指定命名导出。</p>
        <div class="engineering-actions">
          <button class="btn btn-outline" data-http disabled>运行 HTTP 验收</button>
          <button class="btn btn-outline" data-http-repair disabled>HTTP 验收并修复</button>
        </div>
      </details>` : ''}
      ${editable && candidateBrowser ? `<details class="engineering-acceptance">
        <summary>浏览器页面验收</summary>
        <label>页面操作与期望值 JSON<textarea class="input" data-browser-contract rows="5" maxlength="36000"
          placeholder='{"entry":"index.html","steps":[{"action":"text","selector":"h1","expected":"首页"}]}'></textarea></label>
        <p class="engineering-notice">支持 text、click、fill 和 value。页面脚本关闭，可检查静态内容和原生表单交互。</p>
        <button class="btn btn-outline" data-browser disabled>运行浏览器验收</button>
      </details>` : ''}
      ${editable && candidateConfig ? `<details class="engineering-acceptance">
        <summary>JSON 配置验收</summary>
        <label>配置验收 JSON<textarea class="input" data-config-contract rows="5" maxlength="36000"
          placeholder='{"files":[{"path":"settings.json","checks":[{"pointer":"/port","type":"integer","expected":4173}]}]}'></textarea></label>
        <button class="btn btn-outline" data-config disabled>运行配置验收</button>
      </details>` : ''}
      ${editable && candidateImages ? `<details class="engineering-acceptance">
        <summary>图片与图标验收</summary>
        <label>图片验收 JSON<textarea class="input" data-images-contract rows="5" maxlength="36000"
          placeholder='{"files":[{"path":"build/icon.ico"},{"path":"logo.png","width":128,"height":128}]}'></textarea></label>
        <button class="btn btn-outline" data-images disabled>解码并验证尺寸</button>
      </details>` : ''}
      ${editable && candidateMigration ? `<details class="engineering-acceptance">
        <summary>旧数据迁移演练</summary>
        <label>迁移演练 JSON<textarea class="input" data-migration-contract rows="5" maxlength="36000"
          placeholder='{"entry":"migrate.cjs","legacyEntry":"legacy.cjs","legacy":{"version":1},"expected":{"version":2}}'></textarea></label>
        <p class="engineering-notice">只填脱敏样本。候选必须把迁移或恢复的数据写到临时目录的 migration-data.json。</p>
        <button class="btn btn-outline" data-migration disabled>运行迁移与恢复演练</button>
      </details>` : ''}
      ${editable && candidateDocs ? `<details class="engineering-acceptance">
        <summary>文档验收</summary>
        <label>文档验收 JSON<textarea class="input" data-docs-contract rows="5" maxlength="36000"
          placeholder='{"files":["README.md"],"examples":[{"path":"README.md","line":12,"stdout":"42\\n"}]}'></textarea></label>
        <p class="engineering-notice">填候选相对路径。可用 examples 指定 JavaScript 代码块的围栏起始行及期望输出。</p>
        <button class="btn btn-outline" data-docs disabled>检查引用和示例</button>
      </details>` : ''}
      ${candidateApply ? `<details class="engineering-acceptance">
        <summary>应用到原工作区</summary>
        <button type="button" class="btn btn-outline" data-review-apply disabled>预览应用</button>
        <div data-apply-report role="status"></div>
        <div class="engineering-actions">
          ${editable ? '<button type="button" class="btn btn-primary" data-confirm-apply hidden>确认写入原工作区</button>' : ''}
          <button type="button" class="btn btn-outline" data-recover-apply hidden>恢复中断的应用</button>
        </div>
      </details>` : ''}
      ${candidateRelease ? `<details class="engineering-acceptance">
        <summary>发布 Windows 候选</summary>
        <div class="engineering-actions">
          ${editable ? '<button type="button" class="btn btn-outline" data-release-preview disabled>预览发布</button>' : ''}
          <button type="button" class="btn btn-outline" data-release-status>查看发布结果</button>
        </div>
        <div data-release-report role="status"></div>
        ${editable ? '<button type="button" class="btn btn-primary" data-release-submit hidden>授权自动打包和更新</button>' : ''}
      </details>` : ''}
      <form class="engineering-file-search">
        <input class="input" name="query" required maxlength="200" placeholder="搜索文件内容" aria-label="搜索文件内容">
        <button class="btn btn-outline" type="submit">搜索</button>
      </form>
      <p class="engineering-notice" role="status" data-file-notice></p>
      <div data-check-result aria-live="polite"></div>
      <div data-file-output></div>`,
      footer: '<button class="btn btn-outline" data-close>关闭</button>',
      onClose: () => stopCheckUpdates?.(),
    });
    const output = modal.body.querySelector('[data-file-output]');
    const notice = modal.body.querySelector('[data-file-notice]');
    const checkOutput = modal.body.querySelector('[data-check-result]');
    const previewApply = modal.body.querySelector('[data-review-apply]');
    const confirmApply = modal.body.querySelector('[data-confirm-apply]');
    const recoverApply = modal.body.querySelector('[data-recover-apply]');
    const applyOutput = modal.body.querySelector('[data-apply-report]');
    const releasePreview = modal.body.querySelector('[data-release-preview]');
    const releaseSubmit = modal.body.querySelector('[data-release-submit]');
    const releaseStatus = modal.body.querySelector('[data-release-status]');
    const releaseOutput = modal.body.querySelector('[data-release-report]');
    const check = modal.body.querySelector('[data-check]');
    const projectTest = modal.body.querySelector('[data-project-test]');
    const testRepair = modal.body.querySelector('[data-test-repair]');
    const accept = modal.body.querySelector('[data-accept]');
    const acceptanceInput = modal.body.querySelector('[data-acceptance-contract]');
    const build = modal.body.querySelector('[data-build]');
    const install = modal.body.querySelector('[data-install]');
    const buildScript = modal.body.querySelector('[data-build-script]');
    const buildOutput = modal.body.querySelector('[data-build-output]');
    const startup = modal.body.querySelector('[data-startup]');
    const startupInput = modal.body.querySelector('[data-startup-contract]');
    const http = modal.body.querySelector('[data-http]');
    const httpRepair = modal.body.querySelector('[data-http-repair]');
    const browser = modal.body.querySelector('[data-browser]');
    const resourceKinds = ['config', 'images', 'migration', 'docs'];
    const resourceButtons = resourceKinds.map((kind) => modal.body.querySelector(`[data-${kind}]`));
    const contractInputs = {
      acceptance: acceptanceInput, startup: startupInput,
      http: modal.body.querySelector('[data-http-contract]'), browser: modal.body.querySelector('[data-browser-contract]'),
      ...Object.fromEntries(resourceKinds.map((kind) => [kind, modal.body.querySelector(`[data-${kind}-contract]`)])),
    };
    const checkButtons = [check, projectTest, testRepair, accept, build, install, startup, http, httpRepair, browser, ...resourceButtons].filter(Boolean);
    const cancelCheck = modal.body.querySelector('[data-cancel-check]');
    const fileButton = (path, line, label = path) => `<button type="button" class="btn btn-outline" data-file="${UI.esc(path)}" data-line="${line}">${UI.esc(label)}</button>`;
    let generation = 0;
    let nextPage = null;
    let revision;
    let checking = false;
    let checkGeneration = 0;
    let lastCheck;
    let reviewedApplication;
    let applying = false;
    let releaseApproval;
    let releasing = false;

    function paintRelease(result) {
      if (!releaseOutput) return;
      if (releasePreview) releasePreview.disabled = releasing || !revision;
      if (releaseSubmit) releaseSubmit.hidden = releasing || !releaseApproval || releaseApproval.revision !== revision;
      const labels = { ready: '请核对目标和修订后授权', packing: '正在构建 Windows 候选包', submitting: '正在提交独立启动器',
        queued: '已交给独立启动器', activated: '候选已通过试运行并启用', rolled_back: '候选未通过，原版本仍可启动',
        failed: '候选发布失败', interrupted: '候选发布中断' };
      releaseOutput.innerHTML = result ? `<p><strong>${UI.esc(labels[result.state] || '')}</strong>${result.revision ? ` · 修订 ${result.revision}` : ''}</p>
        ${result.target ? `<p>${UI.esc(result.target)}</p>` : ''}
        ${result.version ? `<p>候选 ${UI.esc(result.version)}${result.base ? ` · 当前版本 ${UI.esc(result.base.version)}` : ''}</p>` : ''}
        ${result.active?.version ? `<p>启用版本 ${UI.esc(result.active.version)}</p>` : ''}
        ${result.checkKind ? `<p>验收 ${UI.esc(checkNames[result.checkKind] || result.checkKind)} · <code>${UI.esc(result.verificationId?.slice(0, 12) || '')}</code></p>` : ''}
        ${result.artifactId ? `<p>包摘要 <code>${UI.esc(result.artifactId)}</code></p>` : ''}
        ${result.detail ? `<p>${UI.esc(result.detail)}</p>` : ''}` : '<p>暂无发布记录</p>';
    }

    function paintApplication(result) {
      reviewedApplication = result;
      if (previewApply) previewApply.disabled = applying || !revision;
      if (confirmApply) confirmApply.hidden = applying || result?.state !== 'ready' || result.revision !== revision;
      if (recoverApply) recoverApply.hidden = applying || result?.state !== 'interrupted';
      if (!applyOutput) return;
      const labels = { ready: '请核对差异后确认写入', empty: '当前修订没有要应用的变更', applied: '已应用到原工作区',
        busy: '另一个应用操作尚未结束', conflict: '原工作区有冲突', unverified: '当前修订需要通过验收',
        interrupted: '上次应用中断，恢复后可重试', rolled_back: '写入已回退，可重新预览', failed: '当前无法应用变更' };
      const counts = result?.counts;
      applyOutput.innerHTML = applying ? '<p>正在处理原工作区…</p>' : !result ? '' : `
        <p><strong>${UI.esc(labels[result.state] || '应用状态未知')}</strong>${result.revision ? ` · 修订 ${result.revision}` : ''}</p>
        ${result.sourceDir ? `<p>${UI.esc(result.sourceDir)}</p>` : ''}
        ${counts ? `<p>新增 ${counts.added} · 修改 ${counts.modified} · 删除 ${counts.deleted}</p>` : ''}
        ${result.checkKind ? `<p>${UI.esc(checkNames[result.checkKind] || '本机验收')} · ${UI.esc(new Date(result.checkedAt).toLocaleString())}</p>` : ''}
        ${result.conflicts?.length ? `<ul>${result.conflicts.map((item) => `<li>${UI.esc(item.path)} · ${UI.esc(item.message)}</li>`).join('')}</ul>` : ''}
        ${result.conflictCount > result.conflicts?.length ? `<p>共 ${result.conflictCount} 处冲突。</p>` : ''}
        ${result.detail ? `<p>${UI.esc(result.detail)}</p>` : ''}
        ${result.lastAttempt && result.lastAttempt.revision === result.revision && result.state !== 'applied'
          ? `<p>上次应用已回退 · ${UI.esc(result.lastAttempt.detail)}</p>` : ''}`;
    }

    function paintCheck(result) {
      lastCheck = result;
      for (const button of checkButtons) button.disabled = checking || result?.state === 'running' || !revision;
      if (cancelCheck) cancelCheck.hidden = !checking && result?.state !== 'running';
      if (!result) { checkOutput.textContent = ''; return; }
      const testRun = result.kind === 'tests' || result.kind === 'repair';
      const acceptance = result.kind === 'acceptance';
      const building = result.kind === 'build';
      const startupRun = result.kind === 'startup';
      const web = result.kind === 'http' || result.kind === 'browser';
      const resource = resourceKinds.includes(result.kind);
      const checkName = result.installOnly ? '依赖安装验收'
        : result.kind === 'http' && result.repair ? 'HTTP 验收与修复' : checkNames[result.kind] || '本机检查';
      const states = {
        running: result.phase === 'repairing' ? 'Agent 正在修复候选' : `正在运行${checkName}`,
        passed: `${checkName}通过`, failed: `${checkName}失败`,
        skipped: '未验证', cancelled: '已取消检查', interrupted: '检查中断',
      };
      const contractInput = contractInputs[result.kind];
      const savedContract = resource ? result.resourceContract : web ? result.webContract : startupRun ? result.startupContract : result.acceptanceContract;
      if (contractInput && !contractInput.dataset.edited && !contractInput.value && savedContract) contractInput.value = savedContract;
      const contractChanged = contractInput && savedContract && contractInput.value.trim() !== savedContract;
      const title = `候选修订 ${result.revision} · ${states[result.state] || '未知状态'}${result.stale ? ' · 当前修订需重查' : ''}${contractChanged ? ' · 验收定义已编辑' : ''}`;
      const attempts = result.attempts || [];
      const unit = ['browser', 'migration'].includes(result.kind) ? '步骤' : acceptance || startupRun || web ? '用例' : testRun ? '测试' : '文件';
      checkOutput.innerHTML = `<p><strong>${UI.esc(title)}</strong>${result.checked ? ` · ${result.checked} 个${unit}` : ''}</p>
        ${result.detail ? `<p>${UI.esc(result.detail)}</p>` : ''}
        ${result.truncationRetries && (!result.truncated || result.state === 'passed') ? `<p>模型输出截断重试 ${result.truncationRetries} 次。</p>` : ''}
        ${result.kind === 'images' && result.resources?.length ? `<ul>${result.resources.map((file) =>
          `<li>${UI.esc(file.path)}${file.width ? ` · ${file.width} × ${file.height}` : ''}</li>`).join('')}</ul>` : ''}
        ${result.migrationChecks?.length ? `<ol>${result.migrationChecks.map((step) =>
          `<li>${UI.esc(step.label)} · ${step.state === 'passed' ? '通过' : step.state === 'failed' ? '失败' : '未验证'}</li>`).join('')}</ol>` : ''}
        ${Number.isInteger(result.linkCount) ? `<p>本地引用 ${result.linkCount} 条 · 跳过外部链接 ${result.externalLinkCount} 条</p>` : ''}
        ${result.docExamples?.length ? `<ol>${result.docExamples.map((example) =>
          `<li>${UI.esc(example.path)} 第 ${example.line} 行 · ${example.state === 'passed' ? '通过' : example.state === 'failed' ? '失败' : '未验证'}${Number.isInteger(example.exitCode) ? ` · 退出码 ${example.exitCode}` : ''}${example.detail ? ` · ${UI.esc(example.detail)}` : ''}</li>`).join('')}</ol>` : ''}
        ${startupRun && Number.isInteger(result.exitCode) ? `<p>候选退出码 ${result.exitCode}</p>` : ''}
        ${result.installOnly && Number.isInteger(result.installExitCode) ? `<p>安装退出码 ${result.installExitCode}</p>` : ''}
        ${building && result.script ? `<p>npm ${UI.esc(result.script)} · ${UI.esc(result.outputDir)}${Number.isInteger(result.installExitCode) ? ` · 安装退出码 ${result.installExitCode}` : ''}${Number.isInteger(result.buildExitCode) ? ` · 构建退出码 ${result.buildExitCode}` : ''}</p>` : ''}
        ${building && result.artifactCount ? `<details><summary>产物摘要 · ${result.artifactCount} 个文件</summary><ul>${(result.artifacts || []).map((file) => `<li>${UI.esc(file.path)} · ${file.bytes} B · <code>${UI.esc(file.sha256)}</code></li>`).join('')}</ul></details>` : ''}
        ${building ? (result.logs || []).map((log) => `<details ${result.state === 'failed' ? 'open' : ''}><summary>${log.phase === 'install' ? '安装日志' : '构建日志'}</summary><pre class="engineering-file-content">${UI.esc(log.text)}</pre></details>`).join('') : ''}
        ${attempts.length ? `<ol>${attempts.map((attempt) => `<li>候选修订 ${attempt.revision} · ${attempt.state === 'passed' ? '通过' : attempt.state === 'failed' ? '失败' : '未验证'}${Number.isInteger(attempt.exitCode) ? ` · 退出码 ${attempt.exitCode}` : ''}${attempt.state === 'failed' && attempt.issues?.[0] ? ` · ${UI.esc(attempt.issues[0].path)} · ${UI.esc(attempt.issues[0].message.split(/\r?\n/)[0])}` : ''}</li>`).join('')}</ol>` : ''}
        ${(result.issueCount ?? result.failed) > (result.issues || []).length ? `<p>以下显示部分诊断。</p>` : ''}
        ${(result.issues || []).map((issue) => `<p>${UI.esc(issue.path)}</p><pre class="engineering-file-content">${UI.esc(issue.message)}</pre>`).join('')}`;
    }

    async function refreshCheck() {
      if (!localChecks && !candidateBrowser) return;
      const request = ++checkGeneration;
      try {
        const result = await ctx.rpc('engineering.workspace.checkResult', { id });
        if (request === checkGeneration && checkOutput.isConnected && result) paintCheck(result);
        else if (request === checkGeneration && checkOutput.isConnected && !checking) paintCheck(null);
      } catch (err) { if (request === checkGeneration && checkOutput.isConnected) checkOutput.textContent = err.message; }
    }

    async function show(operation, options = {}) {
      const request = ++generation;
      try {
        const result = await ctx.rpc(`engineering.workspace.${operation}`, { id, ...options });
        if (request !== generation || !output.isConnected) return;
        if (revision !== result.revision) {
          revision = result.revision;
          paintApplication(null);
          releaseApproval = null;
          if (releasePreview) releasePreview.disabled = releasing || !revision;
          if (releaseSubmit) releaseSubmit.hidden = true;
        }
        refreshCheck();
        nextPage = Number.isSafeInteger(result.nextOffset) ? { operation, options: { ...options, offset: result.nextOffset } } : null;
        if (operation === 'read') {
          const { path, startLine, endLine, totalLines } = result;
          output.innerHTML = `<p>${UI.esc(path)} · 第 ${startLine}–${endLine} 行</p>
            <pre class="engineering-file-content">${UI.esc(result.content)}</pre>
            <div class="engineering-actions">
              ${startLine > 1 ? fileButton(path, Math.max(1, startLine - 80), '上一段') : ''}
              ${endLine < totalLines ? fileButton(path, endLine + 1, '下一段') : ''}
            </div>`;
        } else {
          const items = result.items || [];
          output.innerHTML = `<ul class="engineering-file-results">${items.map((item) => {
            if (operation === 'diff') {
              const kind = changes[item.kind] || '变更';
              return `<li><strong>${UI.esc(item.path)} · ${kind}${item.conflict ? ' · 原文件已变化' : ''}</strong>
                ${typeof item.before === 'string' ? `<p>快照</p><pre class="engineering-file-content">${UI.esc(item.before)}</pre>` : ''}
                ${typeof item.after === 'string' ? `<p>候选</p><pre class="engineering-file-content">${UI.esc(item.after)}</pre>` : ''}</li>`;
            }
            return `<li>${fileButton(item.path, item.line || 1, item.line ? `${item.path}:${item.line}` : item.path)}
              ${item.text ? `<pre class="engineering-file-content">${UI.esc(item.text)}</pre>` : ''}</li>`;
          }).join('')}</ul>${items.length ? '' : `<p>${operation === 'diff' ? '候选副本暂无差异' : '没有匹配的文件'}</p>`}${nextPage ? '<button type="button" class="btn btn-outline" data-next-page>下一页</button>' : ''}`;
        }
      } catch (err) {
        if (request === generation && output.isConnected) output.textContent = err.message;
      }
    }

    modal.body.querySelector('[data-files]').addEventListener('click', () => show('list'));
    modal.body.querySelector('[data-diff]').addEventListener('click', () => show('diff'));
    async function runApplication(action) {
      if (applying || !revision) return;
      const confirmation = reviewedApplication?.confirmation;
      const approvedRevision = reviewedApplication?.revision;
      applying = true;
      paintApplication(null);
      let result;
      try {
        result = await ctx.rpc(`engineering.workspace.${action}`, { id,
          revision: action === 'apply' ? approvedRevision : revision, confirmation });
        if (['ready', 'applied', 'conflict', 'rolled_back'].includes(result.state)) await show('diff');
      } catch (err) { result = { state: 'failed', detail: err.message }; }
      finally { applying = false; paintApplication(result); }
    }
    previewApply?.addEventListener('click', () => runApplication('applyPreview'));
    confirmApply?.addEventListener('click', () => runApplication('apply'));
    recoverApply?.addEventListener('click', () => runApplication('recoverApply'));
    async function readRelease(quiet = false) {
      if (!releaseStatus || (quiet && (releaseApproval || !releaseOutput.isConnected))) return;
      try { paintRelease(await ctx.rpc('engineering.workspace.releaseStatus', { id })); }
      catch (err) { if (!quiet) paintRelease({ state: 'failed', detail: err.message }); }
    }
    releasePreview?.addEventListener('click', async () => {
      releaseApproval = null;
      releasePreview.disabled = true;
      try {
        releaseApproval = await ctx.rpc('engineering.workspace.releasePreview', { id, revision });
        paintRelease({ ...releaseApproval, state: 'ready' });
      } catch (err) { paintRelease({ state: 'failed', detail: err.message }); }
    });
    releaseSubmit?.addEventListener('click', async () => {
      if (!releaseApproval || releasing || releaseApproval.revision !== revision) return;
      const approved = releaseApproval;
      releaseApproval = null;
      releasing = true;
      paintRelease({ ...approved, state: 'packing' });
      let result;
      try { result = await ctx.rpc('engineering.workspace.release', { id, revision, confirmation: approved.confirmation }); }
      catch (err) { result = { state: 'failed', detail: err.message }; }
      finally { releasing = false; paintRelease(result); }
    });
    releaseStatus?.addEventListener('click', () => { releaseApproval = null; readRelease(); });
    modal.body.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      show('search', { query: event.currentTarget.elements.query.value });
    });
    output.addEventListener('click', (event) => {
      const button = event.target.closest('[data-file]');
      if (button) show('read', { path: button.dataset.file, startLine: Number(button.dataset.line), lineCount: 80 });
      if (event.target.closest('[data-next-page]') && nextPage) show(nextPage.operation, nextPage.options);
    });
    const assist = modal.body.querySelector('[data-assist]');
    assist?.addEventListener('click', async () => {
      assist.disabled = true;
      notice.textContent = '模型正在处理候选副本…';
      try {
        const result = await ctx.rpc('engineering.workspace.assist', { id });
        const written = result.patches ? `已写入 ${result.patches} 批候选变更。` : '本轮没有写入候选变更。';
        const retry = result.truncationRetries && !result.truncated ? `模型输出截断重试 ${result.truncationRetries} 次。` : '';
        notice.textContent = [written, retry, result.reply].filter(Boolean).join(' ');
        await show('diff');
      } catch (err) { notice.textContent = err.message; }
      finally { assist.disabled = false; }
    });
    async function runCheck(action, kind, { installOnly = false } = {}) {
      if (checking || !revision) return;
      const contractInput = contractInputs[kind];
      const contract = contractInput?.value.trim();
      if (contractInput && !contract) {
        contractInput.focus();
        checkOutput.textContent = '请先填写验收 JSON。';
        return;
      }
      checking = true;
      checkGeneration++;
      paintCheck({ revision, kind, state: 'running', installOnly });
      const files = modal.body.querySelector('[data-test-files]')?.value.split(/[\r\n,，]/).map((name) => name.trim()).filter(Boolean);
      const options = { id, revision };
      if (contractInput) options.contract = contract;
      else if (kind === 'build') Object.assign(options, installOnly ? { installOnly } : { script: buildScript.value.trim(), outputDir: buildOutput.value.trim() });
      else if (kind !== 'syntax' && files?.length) options.files = files;
      try {
        const result = await ctx.rpc(`engineering.workspace.${action}`, options);
        checkGeneration++;
        checking = false;
        paintCheck(result);
        if (kind === 'repair') await show('diff');
      } catch (err) {
        checkGeneration++;
        checking = false;
        paintCheck(null);
        checkOutput.textContent = err.message;
      }
    }
    check?.addEventListener('click', () => runCheck('check', 'syntax'));
    projectTest?.addEventListener('click', () => runCheck('test', 'tests'));
    testRepair?.addEventListener('click', () => runCheck('testAndRepair', 'repair'));
    accept?.addEventListener('click', () => runCheck('accept', 'acceptance'));
    build?.addEventListener('click', () => runCheck('build', 'build'));
    install?.addEventListener('click', () => runCheck('build', 'build', { installOnly: true }));
    startup?.addEventListener('click', () => runCheck('startup', 'startup'));
    http?.addEventListener('click', () => runCheck('http', 'http'));
    httpRepair?.addEventListener('click', () => runCheck('httpAndRepair', 'http'));
    browser?.addEventListener('click', () => runCheck('browser', 'browser'));
    resourceButtons.forEach((button, index) => button?.addEventListener('click', () => runCheck(resourceKinds[index], resourceKinds[index])));
    for (const [kind, input] of Object.entries(contractInputs)) {
      input?.addEventListener('input', () => {
        input.dataset.edited = 'true';
        if (lastCheck?.kind === kind) paintCheck(lastCheck);
      });
    }
    cancelCheck?.addEventListener('click', async () => {
      try { await ctx.rpc('engineering.workspace.cancelCheck', { id }); await refreshCheck(); }
      catch (err) { UI.toast('取消检查失败', err.message, 'error'); }
    });
    if (localChecks || candidateBrowser || candidateRelease) stopCheckUpdates = root.WB?.on?.((event) => {
      if (event?.type === 'engineering-change' && !ctx.isStale()) {
        refreshCheck();
        readRelease(true);
      }
    });
    show(initial);
    readRelease(true);
  }

  root.openSkillCandidate = async (ctx, id) => {
    try {
      const capabilities = await ctx.rpc('engineering.list');
      if (!ctx.isStale()) showWorkspace(ctx, root.UI, id, true, capabilities, 'diff');
    } catch (err) { root.UI.toast('无法打开候选差异', err.message, 'error'); }
  };

  root.mountEngineeringJobs = function mountEngineeringJobs(host, ctx) {
    unsubscribe?.();
    const UI = root.UI;
    if (!host || !UI) return;
    host.innerHTML = `
      <details class="engineering-jobs">
        <summary>工程任务 <span data-task-count></span></summary>
        <p class="engineering-notice" data-task-notice role="status"></p>
        <form class="engineering-form">
          <label>工作区文件夹<input class="input" name="folder" required maxlength="4096" placeholder="选择项目源码目录"></label>
          ${root.WB?.capabilities?.nativePicker ? '<button class="btn btn-outline" type="button" data-folder-pick>浏览</button>' : ''}
          <label>任务需求<textarea name="goal" required maxlength="4000" rows="2" placeholder="例如给记账页添加分类筛选"></textarea></label>
          <label>验收条件<textarea name="acceptance" required maxlength="2000" rows="2" placeholder="例如按分类筛选后，旧记录仍能正常查询"></textarea></label>
          <button class="btn btn-primary" type="submit">创建工程任务</button>
        </form>
        <ul class="engineering-list" data-task-list aria-label="工程任务状态"></ul>
      </details>`;
    const notice = host.querySelector('[data-task-notice]');
    const list = host.querySelector('[data-task-list]');
    const form = host.querySelector('form');
    const folderInput = form.elements.folder;
    let folderEdited = false;
    folderInput.addEventListener('input', () => { folderEdited = true; });
    form.querySelector('[data-folder-pick]')?.addEventListener('click', async () => {
      try {
        const folders = await root.WB.invoke('folder.pick', { multiple: false, defaultPath: folderInput.value });
        if (folders?.[0]) {
          folderEdited = true;
          folderInput.value = folders[0];
        }
      } catch (err) { UI.toast('无法选择工作区', err.message, 'error'); }
    });
    const busy = new Set();
    let capabilities = {};
    let refreshId = 0;

    async function refresh() {
      const id = ++refreshId;
      try {
        const result = await ctx.rpc('engineering.list', {});
        if (ctx.isStale() || id !== refreshId) return;
        if (!result.supported) return;
        capabilities = result;
        host.hidden = false;
        if (!folderEdited && !folderInput.value && result.defaultWorkspace) folderInput.value = result.defaultWorkspace;
        const modeNotice = !result.runnerConfigured && result.notice === '尚未配置隔离运行器'
          ? '可在本机用当前模型修改候选副本。' : result.notice || '';
        notice.textContent = [modeNotice, !result.defaultWorkspace && '请选择项目源码所在的文件夹。'].filter(Boolean).join(' ');
        const items = Array.isArray(result.items) ? result.items : [];
        const count = items.filter((item) => !terminal.has(item.state)).length;
        host.querySelector('[data-task-count]').textContent = count ? `${count} 项未结束` : '';
        if (count && host.dataset.opened !== 'true') host.querySelector('details').open = true;
        host.dataset.opened = 'true';
        list.innerHTML = items.map((item) => {
          const localCandidate = !result.runnerConfigured && item.state === 'waiting_runner' && !!item.workspace;
          const status = localCandidate || (item.localSkill && item.state === 'succeeded') ? '本机候选' : Object.hasOwn(states, item.state) ? states[item.state] : '状态未知';
          const disabled = busy.has(item.id) ? 'disabled' : '';
          const id = UI.esc(item.id);
          const actions = terminal.has(item.state) ? '' : `
            <button type="button" class="btn btn-outline" data-task-action="${item.state === 'waiting_workspace' ? 'attach' : 'resume'}" data-task-id="${id}" ${disabled}>${item.state === 'waiting_workspace' ? '使用上方文件夹' : '重新检查'}</button>
            ${item.state === 'cancelling' ? '' : `<button type="button" class="btn btn-outline" data-task-action="cancel" data-task-id="${id}" ${disabled}>取消</button>`}`;
          const controls = actions + (item.workspace ? `<button type="button" class="btn btn-outline" data-task-action="files" data-task-id="${id}" data-editable="${item.state !== 'cancelled' && item.state !== 'cancelling'}">查看工作区</button>` : '');
          return `<li>
            <div class="engineering-task-heading"><strong>${UI.esc(item.goal)}</strong><span>${status}</span></div>
            <p>${UI.esc(item.acceptance)}</p>
            ${item.workspace ? `<p>${UI.esc(item.workspace.sourceDir)} · ${item.workspace.fileCount} 个文件</p>` : ''}
            ${item.detail && item.detail !== result.notice ? `<p class="engineering-notice">${UI.esc(item.detail)}</p>` : ''}
            ${controls ? `<div class="engineering-actions">${controls}</div>` : ''}
          </li>`;
        }).join('');
      } catch (err) {
        if (ctx.isStale() || id !== refreshId) return;
        host.hidden = false;
        notice.textContent = err.message;
      }
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = form.querySelector('button[type="submit"]');
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        await ctx.rpc('engineering.create', { folder: folderInput.value, goal: form.elements.goal.value, acceptance: form.elements.acceptance.value });
        form.elements.goal.value = '';
        form.elements.acceptance.value = '';
        await refresh();
      } catch (err) { UI.toast('工程任务创建失败', err.message, 'error'); }
      finally { submit.disabled = false; }
    });

    list.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-task-action]');
      if (!button) return;
      const { taskId: id, taskAction: action } = button.dataset;
      if (action === 'files') { showWorkspace(ctx, UI, id, button.dataset.editable === 'true', capabilities); return; }
      if (busy.has(id) || !['cancel', 'resume', 'attach'].includes(action)) return;
      const folder = form.elements.folder.value;
      if (action === 'attach' && !folder.trim()) {
        form.elements.folder.focus();
        UI.toast('请选择工作区文件夹');
        return;
      }
      busy.add(id);
      button.disabled = true;
      try { await ctx.rpc(`engineering.${action}`, action === 'attach' ? { id, folder } : { id }); }
      catch (err) { UI.toast('工程任务操作失败', err.message, 'error'); }
      finally { busy.delete(id); await refresh(); }
    });

    unsubscribe = root.WB?.on?.((event) => {
      if (event?.type === 'engineering-change' && !ctx.isStale()) refresh();
    });
    refresh();
  };
})(globalThis);
