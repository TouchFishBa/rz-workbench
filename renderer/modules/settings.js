'use strict';
/* ============================================================
 * 工作台设置页
 * 模型接入 / 数据备份 / 示例数据 / 对话历史 / 外观 统一收在这里，
 * 首页与各模块界面不再堆配置按钮和提示横幅。
 * ============================================================ */
;(function (root) {
  const UI = root.UI;

  /** 把用户选的图片裁成正方形并压缩成 128×128 的 dataURL，避免大图塞进数据文件 */
  function readAvatar(file, done) {
    if (!file || !/^image\//.test(file.type)) { UI.toast('格式不支持', '请选择 PNG / JPG / WebP / GIF 图片', 'error'); return; }
    if (file.size > 8 * 1024 * 1024) { UI.toast('图片太大', '请选择 8MB 以内的图片', 'error'); return; }
    const reader = new FileReader();
    reader.onerror = () => UI.toast('读取失败', '无法读取这个文件', 'error');
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => UI.toast('读取失败', '这张图片无法解析', 'error');
      img.onload = () => {
        const size = 128, cv = document.createElement('canvas');
        cv.width = size; cv.height = size;
        const c = cv.getContext('2d');
        const s = Math.min(img.width, img.height);
        c.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
        done(cv.toDataURL('image/jpeg', 0.86));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  }

  /** 选择数据目录：Electron 可调用原生选择器，Web 模式直接填绝对路径 */
  function promptDataDir(current) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); };
      const m = UI.modal({
        eyebrow: '数据', title: '选择数据目录',
        subtitle: '项目数据与模块数据都放在这里；切换时只复制，不删除原数据。',
        body: `<div class="field"><label class="field-label">目录绝对路径</label>
          <div class="dir-pick-row">
            <input class="input" id="dataDirPath" value="${UI.esc(current || '')}" placeholder="D:\\MyDeskData">
            <button class="btn btn-outline" id="dataDirBrowse">浏览…</button>
          </div>
          <div class="hint">保存后会把现有数据复制到新目录，重启应用后生效；旧目录保留为备份。</div></div>`,
        footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>保存</button></div>`,
        onClose: () => finish(null),
      });
      m.body.querySelector('#dataDirBrowse').addEventListener('click', async () => {
        try {
          const picked = await root.WB.invoke('folder.pick', { multiple: false });
          const dir = Array.isArray(picked) ? picked[0] : picked;
          if (dir) m.body.querySelector('#dataDirPath').value = dir;
          else UI.toast('未选择目录', 'Web 模式请直接填写绝对路径');
        } catch { UI.toast('无法打开目录选择器', '请直接填写绝对路径'); }
      });
      m.foot.querySelector('[data-no]').addEventListener('click', () => { finish(null); UI.closeModal(); });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        const v = m.body.querySelector('#dataDirPath').value.trim();
        if (!v) { UI.toast('请填写目录', '不能为空', 'error'); return; }
        finish(v); UI.closeModal();
      });
    });
  }

  root.ModuleViews.settings = {
    async render(container, ctx) {
      const cloud = ctx.cloud;
      const account = root.WB.cloud;
      const desktop = root.WB.mode === 'electron';
      const canAccount = desktop || account?.hosted;
      const signedIn = canAccount && account.hasSession;
      const offlineLabel = cloud ? '停用云端模型' : '离线指令模式';
      let brain, cfg, reg, tools, profiles, identity, dataDir, conn;
      try {
        [brain, cfg, reg, tools, profiles, identity, dataDir, conn] = await Promise.all([
          ctx.rpc('agent.brain'),
          ctx.rpc('agent.config'),
          ctx.rpc('registry.list'),
          ctx.rpc('agent.tools'),
          ctx.rpc('agent.profiles'),
          ctx.rpc('agent.identity'),
          ctx.rpc('system.dataDir').catch(() => ({ supported: false })),
          // 连通性状态与输入框共用内核 30 秒缓存；显式「测试连接」会写入同一份缓存，
          // 所以重渲染后读到的必然是刚测出来的结果，不会再出现「点了没反应」。
          ctx.rpc('agent.brainStatus').catch(() => ({ ok: false, error: '状态检测失败' })),
        ]);
      } catch (err) { container.innerHTML = UI.empty('设置加载失败', err.message); return; }
      if (ctx.isStale()) return;

      const devRes = cloud ? null : await ctx.rpc('settings.get', { key: 'agent.devMode' }).catch(() => null);
      if (ctx.isStale()) return;
      const devOn = !!(devRes && devRes.value === true);
      const seedOn = !!(reg.settings && reg.settings.seedSamples);
      const toolNames = (tools.tools || []).map((t) => t.name).join('、');
      const id = identity || { name: '小秘', avatar: '秘', avatarColor: 'c1' };
      const curColor = /^c[1-6]$/.test(id.avatarColor || '') ? id.avatarColor : 'c1';
      const avatarOptions = UI.avatarPresets().map((p) =>
        `<button type="button" class="avatar-option avatar-${p.id} ${p.id === curColor ? 'is-on' : ''}" data-avatar="${p.id}" data-text="${UI.esc(p.text)}" title="${UI.esc(p.label)}">${UI.esc(p.text)}</button>`).join('');
      const avatarPreview = id.avatarData
        ? `<img src="${UI.esc(id.avatarData)}" alt="助理头像">` : UI.esc(id.avatar || '秘');
      const dirLine = !dataDir.supported
        ? '演示模式使用浏览器本地存储，无需设置数据目录'
        : `当前：${UI.esc(dataDir.currentDir)}${dataDir.locked ? '（环境变量锁定）' : ''}${dataDir.pending ? ` ｜ 重启后切换到 ${UI.esc(dataDir.configuredDir)}` : ''}`;
      // 状态直接随本次渲染写入 DOM，不再依赖渲染层自己的缓存 + setTimeout，
      // 避免「测试连接」写入内核缓存后重渲染又命中旧的渲染层缓存。
      const connOk = conn && conn.ok === true;
      const untested = cloud && conn?.ok == null;
      const activeState = !profiles.active ? offlineLabel : untested ? '连接尚未测试'
        : connOk ? '连接正常' : `连接失败：${UI.esc(String((conn && conn.error) || '').slice(0, 24))}`;
      const activeStateClass = !profiles.active || untested ? '' : (connOk ? ' is-ok' : ' is-err');
      const activeDot = activeStateClass || ' is-off';
      const profileCards = (profiles.list || []).map((p) => `
        <div class="profile-card ${p.id === profiles.active ? 'is-active' : ''}">
          <span class="profile-dot${p.id === profiles.active ? activeDot : ''}"></span>
          <div class="profile-info"><b>${UI.esc(p.name)}</b><div class="hint">${UI.esc(p.endpoint || '')}</div>
            <div class="profile-state${p.id === profiles.active ? activeStateClass : ''}" data-state>${p.id === profiles.active ? activeState : '未启用'}</div></div>
          <label class="profile-switch" title="切换使用这套配置"><input type="radio" name="activeProfile" value="${UI.esc(p.id)}" ${p.id === profiles.active ? 'checked' : ''} aria-label="使用 ${UI.esc(p.name)}"></label>
          <button class="mini-btn" data-profile-edit="${UI.esc(p.id)}" title="编辑这份配置" aria-label="编辑配置">${UI.icon('edit', 13)}</button>
          <button class="mini-btn" data-profile-del="${UI.esc(p.id)}" title="删除这份配置" aria-label="删除配置">${UI.icon('trash', 13)}</button>
        </div>`).join('');
      const toolSupportText = brain.toolSupport === 'supported' ? '支持工具调用'
        : brain.toolSupport === 'none' ? '不支持工具调用' : '工具能力未检测';
      const toolWarn = brain.configured && brain.toolSupport === 'none'
        ? `<div class="inspect-note" style="color:var(--err);background:var(--err-soft);margin-bottom:0">${UI.icon('alert', 14)}
            <span>这个模型能对话，但会忽略工作台提供的 tools 字段，因此<b>无法查询或记录真实数据</b>，回答里的金额和记录可能是编造的。请换用支持 function calling 的指令模型（如 Qwen2.5-Instruct / Qwen3 / Llama-3.1-Instruct），并确认 llama.cpp 的 chat_format 不是 Content-only。</span></div>` : '';
      container.innerHTML = `
        <div class="settings-grid">
          <section class="panel">
            <div class="panel-head"><h2>AI 大脑</h2><span class="hint">${cloud ? '云端模型' : '本机与外部模型'}</span></div>
            <div class="panel-body">
              <div class="setting-row">
                <div>
                  <b>${UI.esc(brain.configured ? brain.model : '未接入模型')}</b>
                  <div class="hint">${UI.esc(brain.providerLabel)} · ${brain.configured ? `可调用 ${brain.toolCount} 个工具 · ${toolSupportText}` : cloud ? '添加模型后即可使用 Agent' : '离线指令模式（只能理解固定说法）'}</div>
                </div>
                <div class="setting-actions">
                  <button class="btn btn-primary" id="setModel">配置模型</button>
                  <button class="btn btn-outline" id="setTest" ${cloud && !brain.configured ? 'disabled' : ''}>测试连接</button>
                </div>
              </div>
              <div class="setting-row identity-row">
                <div><b>助理名称与头像</b><div class="hint">${cloud ? '在此设备上使用。选色块或点击头像上传图片。' : '名字也可在对话里改；点右侧头像可上传自己的图片，点左侧色块可换回文字头像'}</div></div>
                <div class="identity-edit">
                  <div class="avatar-options">${avatarOptions}</div>
                  <input class="input" id="setAgentName" maxlength="12" value="${UI.esc(id.name)}" placeholder="助理名称" aria-label="助理名称">
                  <button type="button" class="avatar-preview avatar-${curColor}" id="setAvatarPreview" title="点击上传图片作为头像" aria-label="上传头像">${avatarPreview}</button>
                  <input type="file" id="setAvatarFile" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
                  <button class="btn btn-outline" id="setAgentSave">保存</button>
                </div>
              </div>
              <div class="setting-row">
                <div><b>模型配置</b><div class="hint">「配置模型」新建一份；点圆点切换，编辑按钮修改对应配置；输入框左下角也能切换</div></div>
                <div></div>
              </div>
              <div class="profile-list">
                ${profileCards || '<div class="hint">还没有保存的配置。点「配置模型」填好并保存后，会自动出现在这里。</div>'}
                ${(profiles.list || []).length ? `
                  <div class="profile-card ${!profiles.active ? 'is-active' : ''}">
                    <span class="profile-dot is-off"></span>
                    <div class="profile-info"><b>${offlineLabel}</b>${cloud ? '' : '<div class="hint">不接入模型，只能理解固定说法</div>'}</div>
                    <label class="profile-switch" title="${offlineLabel}"><input type="radio" name="activeProfile" value="__offline__" ${!profiles.active ? 'checked' : ''} aria-label="${offlineLabel}"></label>
                    <span></span><span></span>
                  </div>` : ''}
              </div>
              ${toolWarn}
              ${cloud ? `<div class="setting-row"><div><b>本机模型</b><div class="hint">在 Windows 本地工作台连接 Ollama、LM Studio、llama.cpp 或自定义 OpenAI 兼容地址。</div></div>
                ${desktop ? '<button class="btn btn-outline" data-account-action="local">配置本机模型</button>' : ''}</div>` : ''}
              <div class="hint setting-note">${cloud ? '可用业务工具' : '测试连接会检测本地模型的工具能力。可用工具'} ${UI.esc(toolNames)}</div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head"><h2>${canAccount ? '数据与账号' : '数据'}</h2><span class="hint">${cloud ? 'Supabase 云端' : '本地工作台'}</span></div>
            <div class="panel-body">
              ${canAccount ? `<div class="setting-row">
                <div><b>云端账号</b><div class="hint">${signedIn ? UI.esc(account.user.email || account.user.id) : '登录后可以使用云端工作台'}</div></div>
                <div class="setting-actions">
                  ${signedIn ? `${desktop ? `<button class="btn btn-outline" data-account-action="${cloud ? 'local' : 'cloud'}">${cloud ? '切换到本地工作台' : '切换到云端工作台'}</button>` : ''}
                    <button class="btn btn-outline" data-account-action="logout">退出云端账号</button>`
                  : '<button class="btn btn-outline" data-account-action="login">登录云端</button>'}
                </div>
              </div>` : ''}
              ${signedIn ? `<div class="setting-row">
                <div><b>云端数据迁移</b><div class="hint">选择内容并预览，确认后导入当前账号。</div></div>
                <div class="setting-actions">
                  ${desktop ? '<button class="btn btn-outline" data-account-action="read-local">从此设备导入</button>' : ''}
                  <button class="btn btn-outline" data-account-action="choose-file">从 JSON 导入云端</button>
                  <button class="btn btn-outline" data-account-action="export">导出云端 JSON</button>
                </div>
              </div>` : ''}
              ${cloud ? '' : `
              <div class="setting-row">
                <div><b>备份与恢复</b><div class="hint">导出全部模块的 JSON 快照，或从备份恢复</div></div>
                <div class="setting-actions">
                  <button class="btn btn-outline" id="setExport">导出 JSON</button>
                  <button class="btn btn-outline" id="setImport">导入恢复</button>
                  ${desktop ? '<button class="btn btn-outline" data-account-action="choose-local">恢复云端备份</button>' : ''}
                </div>
              </div>
              <div class="setting-row">
                <div><b>示例数据</b><div class="hint">新模块自动加载示例记录（默认关闭）</div></div>
                <div><label class="setting-switch"><input type="checkbox" id="setSeed" ${seedOn ? 'checked' : ''}> 自动加载</label></div>
              </div>
              <div class="setting-row">
                <div><b>加载示例</b><div class="hint">为所有模块追加示例记录，可随时清空</div></div>
                <div><button class="btn btn-outline" id="setSeedAll">为所有模块加载</button></div>
              </div>
              <div class="setting-row">
                <div><b>开发者模式</b><div class="hint">向 Agent 开放源码文件的读取、局部修改、写入和删除工具</div></div>
                <div><label class="setting-switch"><input type="checkbox" id="setDevMode" ${devOn ? 'checked' : ''}> 允许改代码</label></div>
              </div>`}
              <div class="setting-row">
                <div><b>对话历史</b><div class="hint">只清空 Agent 对话，不影响模块数据</div></div>
                <div><button class="btn btn-outline" id="setClear">清空对话</button></div>
              </div>
            </div>
          </section>

          <section id="skillsSettings" class="panel settings-wide" hidden>
            <div class="panel-head"><h2>Skill</h2><span class="hint" data-skill-count></span></div>
            <div class="panel-body">
              <div class="setting-row">
                <div class="skill-info"><b>脚本工作区</b><div class="hint" data-skill-workspace></div><div class="hint" data-skill-runtimes></div></div>
                <button class="btn btn-outline" data-action="workspace">选择文件夹</button>
              </div>
              <div class="engineering-actions">
                <button class="btn btn-outline" data-action="github">从 GitHub 安装</button>
                <button class="btn btn-outline" data-action="folder">从文件夹安装</button>
                <button class="btn btn-outline" data-action="zip">从 ZIP 安装</button>
                <span class="hint" data-skill-status role="status"></span>
              </div>
              <div data-skill-list></div>
              <div class="engineering-actions" data-skill-pages hidden>
                <button class="btn btn-outline" data-action="previous">上一页</button><span data-page-label></span>
                <button class="btn btn-outline" data-action="next">下一页</button>
              </div>
            </div>
          </section>
          <section class="panel settings-wide">
            <div class="panel-head"><h2>外观与运行</h2></div>
            <div class="panel-body">
              <div class="setting-row">
                <div><b>主题</b><div class="hint">四套皮肤，切换后即时生效</div></div>
                <div id="themeSelectHost"></div>
              </div>
              <div class="theme-strip">
                <div class="theme-strip-art" aria-hidden="true">
                  <svg data-skin="light" viewBox="0 0 76 76"><rect x="8" y="8" width="60" height="60" rx="8" fill="#FFF3DF" stroke="#2A231E" stroke-opacity=".18"/><rect x="20" y="20" width="36" height="36" rx="6" fill="#F2683C"/><path d="M30 50V27h10a7 7 0 0 1 0 14H30m10 0 8 9" stroke="#FFF3DF" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
                  <svg data-skin="dark" viewBox="0 0 76 76"><rect x="8" y="8" width="60" height="60" rx="8" fill="#252A32"/><path d="M44 20a20 20 0 1 0 12 34 22 22 0 0 1-12-34z" fill="#E8E2D6"/><circle cx="24" cy="24" r="2" fill="#8BA0B8"/><circle cx="54" cy="50" r="2" fill="#8BA0B8"/><circle cx="20" cy="52" r="1.5" fill="#8BA0B8"/></svg>
                  <svg data-skin="kawaii" viewBox="0 0 76 76"><circle cx="20" cy="26" r="11" fill="#F6A8C8"/><circle cx="56" cy="26" r="11" fill="#F6A8C8"/><path d="M12 62c-8 0-10-11-2-14 1-9 12-11 16-4 5-9 18-8 21 1 8-3 13 4 10 10 5 5 1 9-6 9H16z" fill="#FFF8F2" opacity=".9"/><ellipse cx="38" cy="42" rx="27" ry="24" fill="#FFE7C2"/><circle cx="21" cy="50" r="5" fill="#F6A8C8" opacity=".8"/><circle cx="55" cy="50" r="5" fill="#F6A8C8" opacity=".8"/><path d="m29 40 2 4 4 2-4 2-2 4-2-4-4-2 4-2z" fill="#8E2E55"/><path d="m47 40 2 4 4 2-4 2-2 4-2-4-4-2 4-2z" fill="#8E2E55"/><path d="M34 51q4 5 8 0" stroke="#8E2E55" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
                  <svg data-skin="wild" viewBox="0 0 76 76"><rect x="4" y="4" width="68" height="68" fill="#0F1610"/><circle cx="56" cy="20" r="9" fill="#D7BA7D"/><path d="M4 52 22 34 34 46 48 30 72 52Z" fill="#3E4938"/><path d="M4 62 20 48 34 60 50 44 72 58v18H4Z" fill="#1F2A20"/><path d="M20 50c0-4 3-7 9-7h12c5 0 8 3 8 6v3h-3l-1 9h-3l-1-8H30l-1 8h-3l-1-9h-5z" fill="#EEEBE4"/><path d="M46 46 50 34l4-1 1 4-4 10z" fill="#EEEBE4"/><path d="M51 33c-2-5-1-9 1-12M51 28c-3-3-4-6-3-9M53 27c3-3 5-6 5-9" stroke="#EEEBE4" stroke-width="1.6" stroke-linecap="round"/></svg>
                </div>
                <div class="theme-strip-copy">
                  <b class="theme-strip-text">
                    <span data-skin="light">纸墨 · 浅色</span><span data-skin="dark">墨夜 · 深色</span>
                    <span data-skin="kawaii">糖霜午睡 · Candy Nap</span><span data-skin="wild">雾林标本 · Field Notes</span>
                  </b>
                  <div class="hint theme-strip-text">
                    <span data-skin="light">暖纸色工业工作台，信息密度优先。</span>
                    <span data-skin="dark">冷墨控制台，更亮的分层表面而非反色。</span>
                    <span data-skin="kawaii">奶油小兽、棉花糖云与糖霜渐变，圆润柔和的治愈感。</span>
                    <span data-skin="wild">侧身鹿、层叠山脊与蕨叶线稿，克制的自然史图鉴。</span>
                  </div>
                </div>
                <div class="theme-strip-swatches" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></div>
              </div>
              <div class="setting-row">
                <div><b>运行状态</b></div>
                <div><span class="tag">${cloud ? '云端工作台' : desktop ? 'Windows 本地工作台' : UI.esc(root.WB.mode)}</span> <span class="tag">${reg.enabled} 个模块</span></div>
              </div>
              ${cloud ? '' : `<div class="setting-row data-dir-row">
                <div><b>数据目录</b><div class="hint">${dirLine}</div></div>
                <div><button class="btn btn-outline" id="setDataDir" ${dataDir.supported && !dataDir.locked ? '' : 'disabled'}>更改…</button></div>
              </div>`}
            </div>
          </section>
        </div>`;

      const on = (id, fn) => { const el = container.querySelector(id); if (el) el.addEventListener('click', fn); };
      container.querySelectorAll('[data-account-action]').forEach(button => button.addEventListener('click', async () => {
        button.disabled = true;
        try { await root.CloudAccount.settingsAction(button.dataset.accountAction); }
        catch (err) { UI.toast('操作失败', err.message, 'error'); }
        finally { button.disabled = false; }
      }));

      // 助理名称与头像：右侧大框就是头像预览，点击可上传图片
      let pickedColor = curColor;
      let pickedAvatar = id.avatar || '秘';
      let pendingAvatarData = id.avatarData || '';
      const previewBtn = container.querySelector('#setAvatarPreview');
      const fileInput = container.querySelector('#setAvatarFile');
      function paintPreview() {
        previewBtn.className = 'avatar-preview avatar-' + pickedColor;
        previewBtn.innerHTML = pendingAvatarData
          ? `<img src="${UI.esc(pendingAvatarData)}" alt="助理头像">` : UI.esc(pickedAvatar);
      }
      container.querySelectorAll('.avatar-option').forEach((b) => {
        b.addEventListener('click', () => {
          container.querySelectorAll('.avatar-option').forEach((x) => x.classList.remove('is-on'));
          b.classList.add('is-on');
          pickedColor = b.dataset.avatar;
          pickedAvatar = b.dataset.text;
          pendingAvatarData = '';   // 选文字头像即清除已上传图片
          paintPreview();
        });
      });
      previewBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        readAvatar(file, (data) => { pendingAvatarData = data; paintPreview(); UI.toast('图片已就绪', '点「保存」后生效'); });
        fileInput.value = '';
      });
      on('#setAgentSave', async () => {
        const name = container.querySelector('#setAgentName').value.trim();
        try {
          const v = await ctx.rpc('agent.identity.set', {
            identity: { name, avatar: pickedAvatar, avatarColor: pickedColor, avatarData: pendingAvatarData },
          });
          if (root.WorkbenchShell && root.WorkbenchShell.setIdentity) root.WorkbenchShell.setIdentity(v);
          UI.toast('助理已更新', `名称「${v.name}」${v.avatarData ? ' · 已使用自定义头像' : ''}`, 'ok');
          ctx.refresh();   // 回读并刷新预览，避免看起来「点了没反应」
        } catch (err) { UI.toast('保存失败', err.message, 'error'); }
      });

      // 多套模型配置：开关切换 / 另存 / 删除
      container.querySelectorAll('input[name="activeProfile"]').forEach((r) => {
        r.addEventListener('change', async () => {
          if (!r.checked) return;
          const label = r.value === '__offline__' ? offlineLabel : r.closest('.profile-card').querySelector('b').textContent;
          try {
            await ctx.rpc('agent.profile.select', { id: r.value });
            UI.toast('已切换模型', label);
            ctx.refresh();
          } catch (err) { UI.toast('切换失败', err.message, 'error'); ctx.refresh(); }
        });
      });
      // 「测试连接」拿到结果后立刻就地更新状态圆点，再走统一刷新（重渲染会读到同一份内核缓存）
      const paintStatus = (ok, text) => {
        const card = container.querySelector('.profile-card.is-active');
        if (!card) return;
        const dot = card.querySelector('.profile-dot');
        const state = card.querySelector('[data-state]');
        if (dot) dot.className = 'profile-dot' + (ok === true ? ' is-ok' : ok === false ? ' is-err' : '');
        if (state) {
          state.className = 'profile-state' + (ok === true ? ' is-ok' : ok === false ? ' is-err' : '');
          state.textContent = text;
        }
      };
      container.querySelectorAll('[data-profile-del]').forEach((b) => {
        b.addEventListener('click', async () => {
          const label = b.closest('.profile-card').querySelector('b').textContent;
          const yes = await UI.confirm('删除这份模型配置？', `将移除「${label}」，不影响其它配置和模块数据。`, { danger: true, yes: '删除' });
          if (!yes) return;
          try {
            await ctx.rpc('agent.profile.remove', { id: b.dataset.profileDel });
            UI.toast('配置已删除');
            ctx.refresh();
          } catch (err) { UI.toast('删除失败', err.message, 'error'); }
        });
      });

      // 编辑某份配置：复用模型配置弹窗，保存后写回该预设（不新建）
      container.querySelectorAll('[data-profile-edit]').forEach((b) => {
        b.addEventListener('click', async () => {
          try {
            const target = await ctx.rpc('agent.profile.get', { id: b.dataset.profileEdit });
            const config = await root.openModelConfig(ctx, Object.assign({}, target, { isEdit: true }));
            if (!config) return;
            await ctx.rpc('agent.profile.update', { id: b.dataset.profileEdit, config });
            UI.toast('配置已更新', '只修改了这一份，列表不会新增配置');
            ctx.refresh();
          } catch (err) { UI.toast('编辑失败', err.message, 'error'); }
        });
      });
      on('#setDataDir', async () => {
        const dir = await promptDataDir(dataDir.currentDir);
        if (!dir) return;
        try {
          const r = await ctx.rpc('system.dataDir.set', { dir });
          UI.toast('数据目录已设置', `已复制 ${r.copied} 个文件；重启应用后生效`, 'ok');
          ctx.refresh();
        } catch (err) { UI.toast('设置失败', err.message, 'error'); }
      });

      on('#setModel', async () => {
        try {
          // 全新默认模板：不预填当前配置，保存后作为一份新配置加入列表
          const DEF = (root.WBCore && root.WBCore.LLM && root.WBCore.LLM.DEFAULT) || {};
          const provider = cloud ? cfg.providers[0] : null;
          if (cloud && !provider) throw new Error('云端模型服务暂不可用，请稍后重试。');
          const fresh = {
            isNew: true,
            config: Object.assign({}, DEF, { provider: provider?.value || 'openai', baseUrl: provider?.baseUrl || DEF.baseUrl,
              apiKey: '', model: provider?.defaultModel || '', ...(cloud ? { maxTokens: 3000, maxToolRounds: 5 } : {}) }),
            describe: { provider: 'openai', providerLabel: '新配置', configured: false, model: '', toolCalling: true, maxToolRounds: 6 },
            providers: cfg.providers, tools: cfg.tools, balanceKeyAvailable: cfg.balanceKeyAvailable,
          };
          const config = await root.openModelConfig(ctx, fresh);
          if (!config) return;
          if (config.provider === 'offline') { UI.toast('未选择接入方式', '请选外部 API 或本地模型', 'error'); return; }
          await ctx.rpc('agent.profile.save', { name: config.model || '新模型配置', config });
          UI.toast('新配置已保存', `${config.model || '本地模型'} 已加入列表`, 'ok');
          ctx.refresh();
        } catch (err) { UI.toast('保存失败', err.message, 'error'); }
      });
      on('#setTest', async () => {
        const btn = container.querySelector('#setTest');
        if (btn && btn.disabled) return;         // 请求期间禁止连点，避免失败提示刷屏
        if (btn) { btn.disabled = true; btn.textContent = '检测中…'; }
        try {
          const r = await ctx.rpc('agent.testBrain');
          const cap = r.toolSupport === 'supported' ? '支持工具调用' : r.toolSupport === 'none' ? '不支持工具调用' : '工具能力未检测';
          paintStatus(!!r.ok, r.ok ? '连接正常' : `连接失败：${String(r.error || '').slice(0, 24)}`);
          UI.toast(r.ok ? '连接成功' : '连接失败', r.ok ? `${r.latencyMs}ms · ${r.model} · ${cap}` : r.error, r.ok ? 'ok' : 'error');
          ctx.refresh();
        } catch (err) { UI.toast('测试失败', err.message, 'error'); }
        finally { if (btn) { btn.disabled = false; btn.textContent = '测试连接'; } }
      });
      on('#setExport', () => root.WorkbenchShell.exportAll());
      on('#setImport', () => root.WorkbenchShell.importAll());

      // 主题下拉：四套皮肤即时切换；菜单本身也跟随当前皮肤变形（见 theme-skins.css）
      UI.closeSelectMenus();
      UI.selectMenu(container.querySelector('#themeSelectHost'), {
        id: 'themeSelect', className: 'is-pill theme-pick',
        ariaLabel: '选择界面主题', align: 'right',
        options: [
          { value: 'light', label: '纸墨 · 浅色', hint: '暖纸色工业工作台' },
          { value: 'dark', label: '墨夜 · 深色', hint: '冷墨控制台' },
          { value: 'kawaii', label: '糖霜午睡 · 可爱', hint: '粉彩渐变与圆润小兽' },
          { value: 'wild', label: '雾林标本 · 自然图鉴', hint: '雾林山脊与复古动物图鉴' },
        ],
        value: (root.WorkbenchShell.state && root.WorkbenchShell.state.theme) || 'light',
        onSelect: (v) => root.WorkbenchShell.setTheme(v),
      });

      const seed = container.querySelector('#setSeed');
      seed?.addEventListener('change', async () => {
        try {
          await ctx.rpc('registry.seedSamples', { enabled: seed.checked });
          UI.toast('设置已保存', seed.checked ? '新模块会自动加载示例数据' : '工作台保持空白');
        } catch (err) { seed.checked = !seed.checked; UI.toast('保存失败', err.message, 'error'); }
      });
      const dev = container.querySelector('#setDevMode');
      dev?.addEventListener('change', async () => {
        try {
          await ctx.rpc('settings.set', { key: 'agent.devMode', value: dev.checked });
          UI.toast('设置已保存', dev.checked ? 'Agent 现在可以读写工作区代码文件' : '代码文件工具已重新隐藏');
        } catch (err) { dev.checked = !dev.checked; UI.toast('保存失败', err.message, 'error'); }
      });
      on('#setSeedAll', async () => {
        const yes = await UI.confirm('加载示例数据？', '会为每个模块追加几条带「示例」标记的记录，之后可随时清空；你自己录入的数据不会被覆盖。', { yes: '加载' });
        if (!yes) return;
        let n = 0;
        for (const m of reg.modules) {
          if (m.external) continue;
          try { const r = await ctx.rpc('module.seedSamples', { moduleId: m.metadata.id, force: true }); if (r && r.seeded) n += r.seeded; } catch { /* 单个失败不中断 */ }
        }
        UI.toast('已加载', `共追加 ${n} 条示例记录`);
        await root.WorkbenchShell.loadRegistry();
        ctx.refresh();
      });
      void root.mountSkills?.(container.querySelector('#skillsSettings'), ctx);
      on('#setClear', async () => {
        const yes = await UI.confirm('清空对话历史？', '将删除 Agent 的所有对话记录，各模块数据不受影响。', { danger: true, yes: '清空' });
        if (!yes) return;
        try {
          await ctx.rpc('agent.history.clear');
          root.resetAgentChat();
          UI.toast('对话已清空');
        } catch (err) { UI.toast('清空失败', err.message, 'error'); }
      });
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
