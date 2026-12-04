'use strict';

;(function (root) {
  let cloud, options, dialog, content, status;
  let view = 'home';
  let email = '';
  let recoveryToken = '';
  let source = null;
  let destination = 'cloud';
  let selectedModules = new Set();
  let includeChat = false;
  let pending = null;
  let busy = false;
  let returnFocus;
  let fromSettings = false;
  let finishStartup;

  const ui = () => root.UI;
  const esc = (value) => ui().esc(value ?? '');
  const title = () => dialog.querySelector('#cloud-account-title');
  const button = (label, action, style = 'outline') =>
    `<button class="btn btn-${style}" type="button" data-action="${action}">${label}</button>`;
  const submit = (label) => `<button class="btn btn-primary" type="submit">${label}</button>`;
  const field = (label, name, attrs) =>
    `<label class="ca-field"><span>${label}</span><input class="input" name="${name}" ${attrs}></label>`;

  function setStatus(message, kind) {
    status.textContent = message;
    status.classList.toggle('is-error', kind === 'error');
    status.classList.toggle('is-success', kind === 'success');
  }

  function show(next, message = '', kind) {
    view = next;
    render();
    setStatus(message, kind);
    title().focus();
  }

  async function switchMode(mode) {
    if (finishStartup || cloud.mode !== mode) {
      await cloud.setMode(mode);
      if (!finishStartup) await options.onSwitch?.(mode);
    }
  }

  async function enterWorkspace(mode) {
    await switchMode(mode);
    if (mode === 'local') clearRecoveryRoute();
    const complete = finishStartup;
    finishStartup = null;
    dialog.close();
    if (complete) complete(mode);
    else if (mode === 'cloud') options.onLogin?.();
  }

  function canUseLocal() {
    return options.desktop || cloud.mode === 'local' || options.localWorkspace;
  }

  function localButton() {
    if (!canUseLocal()) return '';
    return button(finishStartup ? '离线使用' : cloud.mode === 'local' ? '继续离线使用' : '切换到本地工作台', 'local');
  }

  function localRestoreButton() {
    return !finishStartup && options.restoreLocal && cloud.mode === 'local'
      ? button('从 JSON 恢复到本地', 'choose-local')
      : '';
  }

  function authForm() {
    const emailInput = field('邮箱', 'email', `type="email" autocomplete="email" required value="${esc(email)}"`);
    const newPassword = field('密码', 'password', 'type="password" autocomplete="new-password" minlength="8" required');
    const codeInput = `<p>请查收发往 <strong>${esc(email)}</strong> 的邮件。</p>` +
      field('邮箱验证码', 'token', 'type="text" inputmode="numeric" autocomplete="one-time-code" required');
    const backToLogin = button('返回登录', 'login', 'ghost');
    const pages = {
      login: ['登录云端', emailInput + field('密码', 'password', 'type="password" autocomplete="current-password" required'),
        '登录', button('注册', 'signup', 'ghost') + button('验证码登录', 'login-code', 'ghost') + button('忘记密码', 'reset', 'ghost')],
      signup: ['注册云端账号', emailInput + newPassword, '注册', backToLogin],
      'login-code': ['验证码登录', emailInput, '发送验证码', backToLogin],
      'signup-code': ['验证注册邮箱', emailInput, '发送验证码', backToLogin],
      'verify-login': ['验证码登录', codeInput, '验证并登录',
        button('重新发送', 'resend-login-code', 'ghost') + button('更换邮箱', 'login-code', 'ghost') + backToLogin],
      verify: ['验证注册邮箱', codeInput, '验证并登录',
        button('重新发送', 'resend-signup-code', 'ghost') + button('更换邮箱', 'signup-code', 'ghost') + backToLogin],
      reset: ['重置密码', emailInput, '发送重置邮件', backToLogin],
      recover: ['设置新密码', newPassword, '保存新密码', button('返回登录', 'cancel-recovery', 'ghost')],
    };
    const [heading, inputs, label, links] = pages[view];
    return { heading, markup: `
      ${finishStartup && view === 'login' ? '<p>登录或注册后同步云端数据，也可以选择离线使用。</p>' : ''}
      <form data-form="${view}">
        ${inputs}
        <div class="ca-actions">${submit(label)}${links}${localButton()}</div>
      </form>${view === 'login' && localRestoreButton() ? `<div class="ca-section ca-actions">${localRestoreButton()}</div>` : ''}` };
  }

  function unavailable() {
    return {
      heading: '云端账号',
      markup: `<p>此版本尚未配置云服务。</p>
        ${options.setCloudConnection ? `
          <form data-form="connect">
            ${field('Supabase 项目地址', 'url', 'type="url" placeholder="https://项目标识.supabase.co" required')}
            ${field('Supabase 公开密钥', 'key', 'type="password" autocomplete="off" required')}
            <div class="ca-actions">${submit('保存连接')}${localButton()}</div>
          </form>` : `<div class="ca-actions">${localButton()}</div>`}
        ${localRestoreButton() ? `<div class="ca-section ca-actions">${localRestoreButton()}</div>` : ''}`,
    };
  }

  function accountHome() {
    if (!cloud.hasSession) {
      view = 'login';
      return authForm();
    }
    return {
      heading: '云端账号',
      markup: `
        <div class="ca-summary"><span>已登录</span><b>${esc(cloud.user?.email || cloud.user?.id)}</b></div>
        <section class="ca-section">
          <h3>当前工作台</h3>
          <p>${cloud.mode === 'cloud' ? '云端模式 · 数据保存到此账号' : '本地模式 · 在当前设备上工作'}</p>
          <div class="ca-actions">
            ${cloud.mode === 'cloud' ? localButton() : button('切换到云端工作台', 'cloud', 'primary')}
            ${button('退出云端账号', 'logout')}
          </div>
        </section>
        <section class="ca-section">
          <h3>数据迁移</h3>
          <p>选择要导入的内容并预览，确认后写入此云端账号。</p>
          <div class="ca-actions">
            ${options.localBundle ? button('从此设备导入', 'read-local') : ''}
            ${button('从 JSON 导入云端', 'choose-file')}
            ${button('导出云端 JSON', 'export')}
            ${localRestoreButton()}
          </div>
        </section>`,
    };
  }

  function startupAccount() {
    return {
      heading: '选择使用方式',
      markup: `<p>已登录 <strong>${esc(cloud.user?.email || cloud.user?.id)}</strong></p>
        <div class="ca-actions">${button('继续使用云端账号', 'cloud', 'primary')}
          ${button('使用其他账号', 'login', 'ghost')}${localButton()}</div>`,
    };
  }

  function selection() {
    const modules = source.modules.map((module, index) => `
      <label class="ca-choice"><input type="checkbox" name="module" value="${index}" ${selectedModules.has(index) ? 'checked' : ''}>
        <span>${esc(module.definition?.metadata?.name || module.id)}</span>
        <span class="ca-count">${module.records.length} 条</span>
      </label>`).join('');
    return {
      heading: '选择导入内容',
      markup: `<form data-form="preview">
        <fieldset class="ca-choices"><legend>${destination === 'local' ? '恢复到本地工作台' : `导入到 ${esc(cloud.user?.email || '当前云端账号')}`}</legend>
          ${modules}
          ${source.chat?.length ? `<label class="ca-choice"><input type="checkbox" name="chat" ${includeChat ? 'checked' : ''}>
            <span>对话历史</span><span class="ca-count">${source.chat.length} 条</span></label>` : ''}
        </fieldset>
        <div class="ca-actions">${submit('预览导入')}${button('返回账号', 'home')}</div>
      </form>`,
    };
  }

  function preview() {
    const { summary } = pending;
    const conflicts = summary.conflicts || [];
    return {
      heading: '确认导入云端',
      markup: `
        <p>目标账号 <b>${esc(cloud.user?.email || '当前云端账号')}</b></p>
        <dl class="ca-preview">
          <div><dt>模块变更</dt><dd>${esc(summary.modules)}</dd></div>
          <div><dt>业务记录</dt><dd>${esc(summary.records)}</dd></div>
          <div><dt>对话消息</dt><dd>${esc(summary.chat)}</dd></div>
          <div><dt>附件</dt><dd>${esc(summary.attachments)}</dd></div>
        </dl>
        ${conflicts.length ? `<div class="ca-conflicts">
          <p>检测到 ${conflicts.length} 条冲突，请处理后重新预览。</p>
          <ul>${conflicts.slice(0, 10).map(({ moduleId, id }) => `<li>${esc(moduleId)} / ${esc(id)}</li>`).join('')}</ul>
          ${conflicts.length > 10 ? '<p>此处显示前 10 条。</p>' : ''}
        </div>` : '<p>确认后，所选数据将上传并保存到云端。</p>'}
        <div class="ca-actions">${conflicts.length ? '' : button('确认导入', 'import', 'primary')}
          ${button('返回选择', 'selection')}${button('取消导入', 'home')}</div>`,
    };
  }

  function localPreview() {
    const { bundle } = pending;
    return {
      heading: '确认恢复到本地',
      markup: `
        <p>所选内容会合并到当前设备的本地工作台，重复项和冲突项将跳过。</p>
        <ul class="ca-local-items">
          ${bundle.modules.map(({ id, definition, records }) =>
            `<li>${esc(definition?.metadata?.name || id)} · ${records.length} 条记录</li>`).join('')}
          ${bundle.chat.length ? `<li>对话历史 · ${bundle.chat.length} 条消息</li>` : ''}
        </ul>
        <div class="ca-actions">${button('确认合并到本地', 'restore-local', 'primary')}
          ${button('返回选择', 'selection')}${button('取消恢复', 'home')}</div>`,
    };
  }

  let restoreResult;
  function localResult() {
    const { modules, records, chat, attachments, conflicts } = restoreResult;
    const skipped = conflicts || [];
    return {
      heading: destination === 'local' ? '本地恢复结果' : '云端导入结果',
      markup: `
        <dl class="ca-preview">
          <div><dt>模块变更</dt><dd>${esc(modules)}</dd></div>
          <div><dt>新增业务记录</dt><dd>${esc(records)}</dd></div>
          <div><dt>新增对话消息</dt><dd>${esc(chat)}</dd></div>
          <div><dt>恢复附件</dt><dd>${esc(attachments)}</dd></div>
        </dl>
        ${skipped.length ? `<div class="ca-conflicts">
          <p>已跳过 ${skipped.length} 条冲突。</p>
          <ul>${skipped.map(({ moduleId, id, reason }) =>
            `<li>${esc(moduleId)} / ${esc(id)}${reason ? ` · ${esc(reason)}` : ''}</li>`).join('')}</ul>
        </div>` : ''}
        <div class="ca-actions">${button('返回账号', 'home')}${button('关闭', 'close')}</div>`,
    };
  }

  function render() {
    let page;
    if (view === 'selection') page = selection();
    else if (view === 'local-preview') page = localPreview();
    else if (view === 'local-result') page = localResult();
    else if (!cloud.available) page = unavailable();
    else if (['login', 'signup', 'login-code', 'signup-code', 'verify-login', 'verify', 'reset', 'recover'].includes(view)) page = authForm();
    else if (finishStartup && cloud.hasSession) page = startupAccount();
    else if (view === 'preview') page = preview();
    else if (view === 'transfer') page = { heading: '数据迁移', markup: `<div class="ca-actions">${button('选择 JSON 备份', destination === 'local' ? 'choose-local' : 'choose-file', 'primary')}</div>` };
    else page = accountHome();
    title().textContent = page.heading;
    dialog.querySelector('.ca-close').hidden = Boolean(finishStartup);
    content.innerHTML = page.markup + '<input type="file" name="bundle" accept=".json,application/json" hidden>';
  }

  function loadSource(bundle, target = 'cloud') {
    if (bundle?.format !== 'mydesk-cloud-backup' || bundle.version !== 1
      || !Array.isArray(bundle.modules)
      || bundle.modules.some((module) => !module?.id || !Array.isArray(module.records))
      || (bundle.chat !== undefined && !Array.isArray(bundle.chat))) {
      throw new Error('请选择有效的 MYDESK 云端 JSON 备份。');
    }
    if (!bundle.modules.length && !bundle.chat?.length) throw new Error('此来源没有可导入的数据。');
    source = bundle;
    destination = target;
    selectedModules.clear();
    includeChat = false;
    show('selection');
  }

  function clearRecoveryRoute() {
    recoveryToken = '';
    if (/^#\/account\/recover(?:\?|$)/.test(root.location.hash)) {
      root.history.replaceState(null, '', root.location.pathname + root.location.search);
    }
  }

  function close() {
    if (!busy && !finishStartup) dialog.close();
  }

  async function run(action) {
    if (busy) return;
    const focused = dialog.contains(document.activeElement) ? document.activeElement : null;
    busy = true;
    dialog.setAttribute('aria-busy', 'true');
    dialog.querySelectorAll('button, input').forEach((control) => { control.disabled = true; });
    setStatus('正在处理…');
    try {
      await action();
      if (status.textContent === '正在处理…') setStatus('');
    } catch (error) {
      setStatus(error?.message || '操作失败，请重试。', 'error');
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
      dialog.querySelectorAll('button, input').forEach((control) => { control.disabled = false; });
      if (dialog.open && focused?.isConnected && document.activeElement === document.body) focused.focus();
    }
  }

  async function sendCode(kind) {
    if (kind === 'signup-code') {
      await cloud.resendSignupCode(email);
      show('verify', '如果该邮箱尚待验证，验证码将发送到该地址。');
    } else {
      await cloud.requestLoginCode(email);
      show('verify-login', '验证码已发送，请查收邮件。');
    }
  }

  async function signOut() {
    if (cloud.mode === 'cloud' && canUseLocal()) await switchMode('local');
    await cloud.signOut();
  }

  async function exportCloud() {
    const bundle = await cloud.exportBundle();
    ui().download(`mydesk-cloud-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(bundle, null, 2));
  }

  const actions = {
    local() { return enterWorkspace('local'); },
    async cloud() {
      if (!cloud.hasSession) { show('login'); return; }
      if (finishStartup) {
        try { await cloud.token(); }
        catch (error) {
          if (!cloud.hasSession) { show('login', '登录已失效，请重新登录。', 'error'); return; }
          throw error;
        }
        return enterWorkspace('cloud');
      }
      await switchMode('cloud');
      show('home');
    },
    async logout() {
      await signOut();
      show('login', '已退出云端账号。');
    },
    home() { source = pending = restoreResult = null; if (fromSettings) dialog.close(); else show('home'); },
    login() { show('login'); },
    signup() { show('signup'); },
    'login-code'() { show('login-code'); },
    'signup-code'() { show('signup-code'); },
    'resend-login-code'() { return sendCode('login-code'); },
    'resend-signup-code'() { return sendCode('signup-code'); },
    reset() { show('reset'); },
    'cancel-recovery'() { clearRecoveryRoute(); show('login'); },
    async 'read-local'() { loadSource(await options.localBundle()); },
    async export() {
      await exportCloud();
      setStatus('已导出云端备份。');
    },
    selection() { pending = null; show('selection'); },
    async import() {
      if (!pending || pending.account !== cloud.user?.id || !cloud.hasSession) throw new Error('登录状态已变化，请重新预览。');
      restoreResult = await cloud.importBundle(pending.bundle);
      source = pending = null;
      show('local-result');
      await options.onRefresh?.();
    },
    async 'restore-local'() {
      if (cloud.mode !== 'local' || destination !== 'local' || !options.restoreLocal || !pending) {
        throw new Error('请切换到本地工作台后重新预览。');
      }
      restoreResult = await options.restoreLocal(pending.bundle);
      source = pending = null;
      show('local-result');
      await options.onRefresh?.();
    },
  };

  async function handleSubmit(kind, data) {
    if (data.has('email')) email = data.get('email').trim();
    const password = data.get('password');
    switch (kind) {
      case 'login': {
        try {
          await cloud.signIn(email, password);
        } catch (error) {
          if (error.code !== 'email_not_confirmed') throw error;
          show('signup-code', '请先验证注册邮箱。');
          return;
        }
        break;
      }
      case 'signup':
        await cloud.signUp(email, password);
        if (!cloud.hasSession) { show('verify', '如果该邮箱尚待验证，验证码将发送到该地址。'); return; }
        break;
      case 'login-code':
      case 'signup-code':
        await sendCode(kind);
        return;
      case 'verify-login':
      case 'verify': {
        const token = data.get('token').replace(/\s/g, '');
        if (!/^\d{6,10}$/.test(token)) throw new Error('请输入邮件中的 6 至 10 位数字验证码。');
        await cloud.verifyEmail(email, token);
        break;
      }
      case 'reset':
        await cloud.requestReset(email);
        show('login', '如果邮箱已注册，重置邮件将发送到该地址。');
        return;
      case 'recover':
        await cloud.recover(recoveryToken, password);
        clearRecoveryRoute();
        show('login', '密码已修改，请用新密码登录。', 'success');
        return;
      case 'connect':
        await options.setCloudConnection(data.get('url').trim(), data.get('key').trim());
        if (!cloud.available) throw new Error('云服务配置尚未生效。');
        show(recoveryToken ? 'recover' : 'home', '云服务已配置。');
        return;
      case 'preview': {
        selectedModules = new Set(data.getAll('module').map(Number));
        includeChat = data.has('chat');
        const bundle = {
          ...source,
          modules: source.modules.filter((_, index) => selectedModules.has(index)),
          chat: includeChat ? source.chat : [],
        };
        if (!bundle.modules.length && !bundle.chat.length) throw new Error('请至少选择一个模块或对话历史。');
        if (destination === 'local') {
          pending = { bundle };
          show('local-preview');
          return;
        }
        const account = cloud.user?.id;
        const summary = await cloud.previewImport(bundle);
        pending = { account, summary, bundle };
        show('preview');
        return;
      }
    }
    if (!cloud.hasSession) throw new Error('登录未完成，请重试。');
    await enterWorkspace('cloud');
  }

  function createDialog() {
    dialog = document.createElement('dialog');
    dialog.className = 'cloud-account';
    dialog.setAttribute('aria-labelledby', 'cloud-account-title');
    dialog.innerHTML = `
      <header class="ca-head">
        <h2 id="cloud-account-title" tabindex="-1"></h2>
        <button type="button" class="btn btn-ghost ca-close" aria-label="关闭" data-action="close">×</button>
      </header>
      <div class="ca-status" role="status" aria-live="polite"></div>
      <div class="ca-content"></div>`;
    document.body.append(dialog);
    content = dialog.querySelector('.ca-content');
    status = dialog.querySelector('.ca-status');
    dialog.addEventListener('cancel', (event) => { if (busy || finishStartup) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      if (finishStartup) { open(view); return; }
      source = pending = restoreResult = null;
      fromSettings = false;
      content.replaceChildren();
      if (returnFocus?.isConnected) returnFocus.focus();
    });
    dialog.addEventListener('click', (event) => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action === 'close') close();
      else if (action === 'choose-file' || action === 'choose-local') {
        chooseBackup(action === 'choose-local' ? 'local' : 'cloud');
      }
      else if (actions[action]) {
        const input = content.querySelector('input[name=email]');
        if (input) email = input.value.trim();
        run(actions[action]);
      }
    });
    dialog.addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      run(() => handleSubmit(event.target.dataset.form, data));
    });
    dialog.addEventListener('change', (event) => {
      if (event.target.name !== 'bundle') return;
      const file = event.target.files[0];
      if (!file) return;
      const target = event.target.dataset.target;
      event.target.value = '';
      run(async () => {
        let bundle;
        try { bundle = JSON.parse(await file.text()); }
        catch { throw new Error('无法读取此 JSON 文件。'); }
        loadSource(bundle, target);
      });
    });
  }

  function chooseBackup(target) {
    const input = content.querySelector('input[type=file]');
    input.dataset.target = target;
    input.click();
  }

  function open(next = 'home') {
    if (!cloud) return;
    if (!dialog) createDialog();
    if (dialog.open) return;
    returnFocus = document.activeElement;
    view = recoveryToken ? 'recover' : next;
    render();
    setStatus('');
    dialog.showModal();
    title().focus();
  }

  async function settingsAction(action) {
    if (action === 'login' || (!cloud.hasSession && action !== 'choose-local')) { open(); return; }
    if (action === 'local' || action === 'cloud') {
      if (action === 'local' && !canUseLocal()) return;
      await switchMode(action);
      options.onSettings?.();
    } else if (action === 'logout') {
      await signOut();
      options.onRefresh?.();
    } else if (action === 'export') {
      await exportCloud();
    } else {
      destination = action === 'choose-local' ? 'local' : 'cloud';
      open('transfer');
      fromSettings = true;
      if (action === 'read-local') await run(actions['read-local']);
      else chooseBackup(destination);
    }
  }

  function handleRecoveryRoute() {
    const match = root.location.hash.match(/^#\/account\/recover\?(.*)$/);
    if (!match) return false;
    recoveryToken = new URLSearchParams(match[1]).get('token_hash') || '';
    // Keep the one-time credential in memory so it does not stay in the address bar.
    root.history.replaceState(null, '', root.location.pathname + root.location.search);
    open();
    if (recoveryToken && cloud.available) show('recover');
    if (!recoveryToken) setStatus('重置链接缺少验证码，请重新申请。', 'error');
    return true;
  }

  root.CloudAccount = {
    async init(facade, config = {}) {
      cloud = facade;
      options = config;
      root.addEventListener('hashchange', handleRecoveryRoute);
      if (cloud.needsDesktopEntry) {
        return new Promise(resolve => {
          finishStartup = resolve;
          if (!handleRecoveryRoute()) open(cloud.hasSession ? 'home' : 'login');
        });
      }
      if (!handleRecoveryRoute() && (options.showOnStart || (cloud.mode === 'cloud' && !cloud.hasSession))) open();
    },
    open,
    settingsAction,
  };
})(window);
