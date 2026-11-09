'use strict';
/* ============================================================
 * 个人 Agent 主控 · 默认首页
 * 只保留对话与输入框；写操作变更预览仍在这里显示。
 * 模型配置 / 数据备份 / 偏好统一移到「设置」页。
 * ============================================================ */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const chatState = { messages: null, lastUserText: '', identity: { name: '小秘', avatar: '秘', avatarColor: 'c1' } };
  // 流式输出：同一时刻只允许一轮；turnId 用来把 SSE 增量事件对上正确的气泡，避免串台
  let activeTurnId = null;
  let unbindStream = null;

  /** 复制文本：优先 Clipboard API，file:// / 非安全上下文下降级到 execCommand */
  async function copyText(text) {
    const s = String(text || '');
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(s);
        return true;
      }
    } catch { /* 继续走降级路径 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }

  const PROVIDER_SHORT = {
    openai: 'OpenAI', claude: 'Claude', ollama: 'Ollama',
    lmstudio: 'LM Studio', llamacpp: 'llama.cpp', offline: '离线',
  };
  function shortProvider(p) { return PROVIDER_SHORT[p] || (p ? String(p) : '模型'); }

  /**
   * 输入框左侧的大脑下拉：直接读取「已保存的配置」列表与当前启用的 active，
   * 而不是用 brain.model 造一个假选项——否则设置页与输入框会显示两套东西。
   */
  function profileOptions(profiles, brain) {
    const list = (profiles && profiles.list) || [];
    const activeHit = list.find((x) => x.id === (profiles && profiles.active));
    const options = [];
    if (!activeHit && brain.configured) options.push({ value: '__current__', label: `${brain.model} · 当前` });
    for (const x of list) {
      options.push({
        value: x.id, label: `${x.name} · ${shortProvider(x.provider)}`,
        hint: x.endpoint && x.endpoint !== '离线指令模式' ? x.endpoint : '',
      });
    }
    options.push({ value: '__offline__', label: '离线指令模式' });
    options.push({ value: '__settings__', label: '管理模型…' });
    const value = activeHit ? activeHit.id : (brain.configured ? '__current__' : '__offline__');
    return { options, value };
  }

  function formatMetrics(m, mode) {
    if (!m || mode !== 'model' || !(m.tokensPerSecond > 0)) return null;
    const secs = (U.num(m.generationMs, 0) / 1000).toFixed(1);
    return {
      text: `${m.tokensPerSecond} tok/s · ${U.num(m.totalTokens, 0)} tokens · ${secs}s`,
      title: `${m.model || '模型'} · ${U.num(m.calls, 1)} 次调用 / ${U.num(m.rounds, 1)} 轮 · 输入 ${U.num(m.promptTokens, 0)} · 输出 ${U.num(m.completionTokens, 0)} · 生成 ${U.num(m.generationMs, 0)}ms · 端到端 ${U.num(m.durationMs, 0)}ms`,
    };
  }

  function previewField(c, i) {
    const label = `<label>${UI.esc(c.label)}${c.required ? ' *' : ''}</label>`;
    const v = c.value === undefined || c.value === null ? '' : c.value;
    if (c.readonly) return `<div>${label}<div class="input" style="background:var(--surface-sunk);color:var(--text-3);overflow:hidden;text-overflow:ellipsis">${UI.esc(v)}</div></div>`;
    if (c.type === 'enum') {
      const opts = (c.options || []).map((o) => {
        const val = typeof o === 'string' ? o : o.value, lab = typeof o === 'string' ? o : (o.label || o.value);
        return `<option value="${UI.esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${UI.esc(lab)}</option>`;
      }).join('');
      return `<div>${label}<select class="select" data-pf="${i}">${opts}</select></div>`;
    }
    if (c.type === 'datetime' || c.type === 'date') return `<div>${label}<input class="input" type="datetime-local" data-pf="${i}" value="${UI.esc(UI.toInput(v))}"></div>`;
    if (c.type === 'textarea') return `<div>${label}<textarea class="textarea" data-pf="${i}" style="min-height:52px">${UI.esc(v)}</textarea></div>`;
    const type = c.type === 'number' ? 'number' : c.type === 'url' ? 'url' : 'text';
    const shown = Array.isArray(v) ? v.join(', ') : v;
    return `<div>${label}<input class="input" type="${type}" ${type === 'number' ? 'step="any"' : ''} data-pf="${i}" value="${UI.esc(shown)}"></div>`;
  }

  function messageHtml(msg, idx) {
    const isUser = msg.role === 'user';
    const cite = (msg.citations || []).length
      ? `<div class="chat-cite">${msg.citations.map((c) => `<span class="tag is-info">来源 · ${UI.esc(c.moduleName)} ${c.count} 条</span>`).join('')}</div>` : '';
    const trace = (msg.toolTrace || []).length
      ? `<div class="chat-cite tool-trace">${msg.toolTrace.map((t) => `<span class="tag ${t.ok ? 'is-ok' : 'is-err'}">工具 · ${UI.esc(t.name)}${t.moduleId ? ' / ' + UI.esc(t.moduleId) : ''}</span>`).join('')}</div>` : '';
    const warning = msg.toolWarning
      ? `<div class="chat-alert">${UI.icon('alert', 13)} <span>${UI.esc(msg.toolWarning)}</span></div>` : '';
    let extra = '';
    if (msg.preview) {
      const p = msg.preview;
      extra = `<div class="preview-card" data-preview="${idx}">
        <h4>${UI.icon('shield', 13)} 变更预览 · 需你确认</h4>
        <p>${UI.esc(p.summary)}${p.explain ? ` ｜ ${UI.esc(p.explain)}` : ''}</p>
        ${(p.warnings || []).length ? `<div class="preview-warn">${p.warnings.map((w) => UI.esc(w)).join('<br>')}</div>` : ''}
        ${p.batches && p.batches.length > 1
          ? p.batches.map((b, bi) => `<div class="preview-batch"><div class="preview-batch-title">${UI.esc(b.title)}</div><div class="preview-fields">${(b.changes || []).map((c, i) => previewField(c, `${bi}-${i}`)).join('')}</div></div>`).join('')
          : `<div class="preview-fields">${(p.changes || []).map((c, i) => previewField(c, i)).join('')}</div>`}
        <div class="preview-actions">
          <button class="btn btn-primary" data-confirm="${idx}">确认执行</button>
          <button class="btn btn-outline" data-cancel="${idx}">取消</button>
        </div>
      </div>`;
    } else if (msg.confirmed) {
      extra = `<div class="chat-cite"><span class="tag is-ok">${UI.esc(msg.confirmed)}</span></div>`;
    }
    if (msg.suggestCreate) extra += `<div class="chat-cite"><button class="btn btn-outline" data-create-module="1" style="margin-top:6px">${UI.icon('plus', 13)} 创建新模块</button></div>`;
    const id = chatState.identity || {};
    const color = /^c[1-6]$/.test(id.avatarColor || '') ? id.avatarColor : 'c1';
    const avatarInner = isUser ? '我'
      : id.avatarData ? `<img src="${UI.esc(id.avatarData)}" alt="">` : UI.esc(id.avatar || 'AI');
    const autoTag = (!isUser && msg.autoApplied)
      ? `<div class="chat-cite"><span class="tag is-ok">已自动写入 · 未审批</span></div>` : '';
    const imgs = (msg.images || []).length
      ? `<div class="chat-images">${msg.images.map((src) => `<img class="chat-image" src="${UI.esc(src)}" alt="粘贴的图片">`).join('')}</div>` : '';
    // 正文单独包一层 span：流式期间只改它的 textContent，不整页重绘；
    // 再给助手回复配一个复制按钮，即使某些环境下拖选仍受限也能一键复制。
    const copyBtn = (!isUser && !msg.streaming)
      ? `<button class="chat-copy-btn" data-copy="${idx}" title="复制这条回复" aria-label="复制这条回复">${UI.icon('copy', 13)}</button>` : '';
    return `<div class="chat-msg ${isUser ? 'is-user' : ''}">
      <div class="chat-avatar ${isUser ? '' : 'avatar-' + color}" title="${UI.esc(isUser ? '我' : (id.name || '助理'))}">${avatarInner}</div>
      <div class="chat-bubble${msg.streaming ? ' is-streaming' : ''}">${warning}<span class="chat-stream-text">${UI.esc(msg.content)}</span>${copyBtn}${imgs}${autoTag}${cite}${trace}${extra}</div>
    </div>`;
  }

  async function openCreateModule(ctx, defaultText) {
    const text = await new Promise((resolve) => {
      // 关闭弹窗会触发 onClose，必须先定住结果，否则 resolve 会被吞掉
      let done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); };
      const m = UI.modal({
        eyebrow: '模块扩展', title: '用一句话创建新模块',
        subtitle: '描述你想记录什么，助理会解析字段、生成 schema 与统一接口，并自动出现在侧边栏。',
        body: `<div class="field"><label class="field-label" for="newModText">模块描述</label>
          <input class="input" id="newModText" value="${UI.esc(defaultText || '')}" placeholder="例如：我想记录待办事项">
          <div class="hint">也可以写清楚字段，例如「新建一个读书记录模块，包含书名、作者、评分」。</div></div>`,
        footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>解析并预览</button></div>`,
        onClose: () => finish(null),
      });
      m.foot.querySelector('[data-no]').addEventListener('click', () => { finish(null); UI.closeModal(); });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        const v = m.body.querySelector('#newModText').value.trim();
        finish(v || null);
        UI.closeModal();
      });
      setTimeout(() => m.body.querySelector('#newModText').focus(), 30);
    });
    if (!text) return;
    try {
      const pv = await ctx.rpc('module.previewGenerate', { text });
      const fieldList = (pv.fields || []).map((f) => `<span class="tag">${UI.esc(f.label)} · ${UI.esc(f.type)}</span>`).join(' ');
      const yes = await UI.confirm(`确认创建「${UI.esc(pv.name)}」？`,
        `<div style="line-height:1.8">${UI.esc(pv.explanation)}</div><div class="tag-row" style="margin-top:10px">${fieldList}</div>`,
        { yes: '创建并注册', eyebrow: '变更预览', subtitle: '确认后才会写入注册中心，侧边栏会立即出现入口。' });
      if (!yes) return;
      const r = await ctx.rpc('module.generate', { text });
      UI.toast('模块已创建', `${r.definition.metadata.name} 已具备查询与操作能力`);
      await root.WorkbenchShell.loadRegistry();
      ctx.refresh();
    } catch (err) { UI.toast('创建失败', err.message, 'error'); }
  }

  async function openModelConfig(ctx, current) {
    const cfg = current || await ctx.rpc('agent.config');
    const c = cfg.config;
    const isNew = !!(current && current.isNew);
    const isEdit = !!(current && current.isEdit);
    const providers = (cfg.providers || []).map((p) => `<option value="${UI.esc(p.value)}" ${p.value === c.provider ? 'selected' : ''}>${UI.esc(p.label)}</option>`).join('');
    const toolList = (cfg.tools || []).map((t) => `<span class="tag is-info">${UI.esc(t.name)}</span>`).join(' ');
    return new Promise((resolve) => {
      // 关键：UI.closeModal() 会同步触发 onClose；若不先定住结果，
      // Promise 会先被 resolve(null)，「保存配置」返回的 config 被忽略，表现为点击没反应。
      let done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); };
      const m = UI.modal({
        eyebrow: 'Agent 大脑', title: isEdit ? '编辑模型配置' : isNew ? '新增模型配置' : '接入 AI 模型', wide: true,
        subtitle: isEdit
          ? '只更新这一份配置，不会新增配置；卡片名称会跟着模型名一起更新。点「测试连接」只做连通性探测，不会保存或新增。'
          : isNew
            ? '这是一份全新的空白配置，保存后会作为新配置加入列表；修改已有配置请用列表里的编辑按钮。'
            : '模型就是工作台的大脑：它自己决定调用哪些工具、查哪个模块、怎么回复。换任何模型只改这里，工作台代码与工具不用动。未配置时才是离线指令模式。',
        body: `<div class="model-config">
          <div class="field"><label class="field-label">接入方式</label><select class="select" id="cfg_provider">${providers}</select>
            <div class="hint">选择外部 API 或本地部署的模型；选「未配置」即为离线指令模式，不会接入 AI。</div></div>
          <div class="field-row">
            <div class="field" data-for="cloud"><label class="field-label">接口地址（baseUrl）</label><input class="input" id="cfg_baseUrl" value="${UI.esc(c.baseUrl)}" placeholder="https://api.openai.com/v1">
              <div class="hint">外部 API 的服务地址，OpenAI 兼容 / Claude 填这里。</div></div>
            <div class="field" data-for="local"><label class="field-label">本地服务地址</label><input class="input" id="cfg_serviceUrl" value="${UI.esc(c.serviceUrl)}" placeholder="http://127.0.0.1:8080">
              <div class="hint" id="cfgServiceHint">本地模型服务的地址。</div></div>
          </div>
          <div class="field-row">
            <div class="field" data-for="cloud"><label class="field-label">API 密钥</label><input class="input" type="password" id="cfg_apiKey" value="${UI.esc(c.apiKey)}" placeholder="本地模型可留空">
              <div class="hint">云端模型必填；本地模型可留空，密钥由主进程保管。</div></div>
            <div class="field" data-for="all"><label class="field-label">模型名</label><input class="input" id="cfg_model" value="${UI.esc(c.model)}" placeholder="可留空，用本地已加载的模型">
              <div class="hint" id="cfgModelHint">例如 gpt-4o-mini、claude-3-5-sonnet、qwen2.5。</div></div>
          </div>
          <div class="field" data-for="path"><label class="field-label">本地模型路径（可选）</label><input class="input" id="cfg_localModelPath" value="${UI.esc(c.localModelPath)}" placeholder="D:\\models\\qwen2.5.gguf">
            <div class="hint">Ollama / llama.cpp / LM Studio 通常只需填上面的服务地址，这里可留空。</div></div>
          <div class="inspect-note cfg-endpoint" id="cfgEndpoint"></div>
          <div class="field-row">
            <div class="field"><label class="field-label">生成随机性</label><input class="input" type="number" step="0.1" min="0" max="2" id="cfg_temperature" value="${UI.esc(c.temperature)}">
              <div class="hint">temperature：0 更稳定，数值越大越灵活；日常助理建议 0.3。</div></div>
            <div class="field"><label class="field-label">单次最大输出 token</label><input class="input" type="number" min="1" id="cfg_maxTokens" value="${UI.esc(c.maxTokens)}">
              <div class="hint">maxTokens：限制模型一次回复的长度，一般 1024 够用。</div></div>
          </div>
          <div class="field"><label class="field-label">单次对话最多工具轮数</label><input class="input" type="number" min="1" max="12" id="cfg_maxToolRounds" value="${UI.esc(c.maxToolRounds || 6)}">
            <div class="hint">模型可以连续「查模块 → 再查 → 组织回复」，这里限制最大轮数防止死循环。</div></div>
          <div class="section-title"><h2>模型可调用的工作台工具</h2><span class="hint">由注册中心实时生成，新增模块后自动扩展</span></div>
          <div class="mgr-caps">${toolList}</div>
          <div class="inspect-note" style="margin-top:16px;margin-bottom:0">${UI.icon('info', 15)} <span>桌面版由主进程发起请求，密钥不进入页面；浏览器直连可能受 CORS 限制。写操作永远先给变更预览、由你确认。</span></div>
        </div>`,
        footer: `<span class="hint" id="cfgTest" style="margin:0">当前：${UI.esc(cfg.describe.providerLabel)}</span><div class="foot-right"><button class="btn btn-outline" data-test>测试连接</button><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>${isEdit ? '保存修改' : '保存配置'}</button></div>`,
        onClose: () => finish(null),
      });
      const collect = () => {
        const val = (id) => m.body.querySelector('#' + id).value;
        return {
          provider: val('cfg_provider'), baseUrl: val('cfg_baseUrl'), serviceUrl: val('cfg_serviceUrl'),
          apiKey: val('cfg_apiKey'), model: val('cfg_model'), localModelPath: val('cfg_localModelPath'),
          temperature: Number(val('cfg_temperature')), maxTokens: Number(val('cfg_maxTokens')),
          maxToolRounds: Number(val('cfg_maxToolRounds')),
        };
      };
      // 按接入方式只显示用得上的字段，并实时预览「实际请求地址」，
      // 避免把本地服务地址填进 baseUrl 却不知道请求发去了哪里。
      const resolveUrl = (d) => {
        const R = root.WBCore && root.WBCore.LLM && root.WBCore.LLM.resolveEndpoint;
        return R ? R(d.provider, d.baseUrl, d.serviceUrl) : '';
      };
      function updateEndpoint() {
        const box = m.body.querySelector('#cfgEndpoint');
        if (!box) return;
        const d = collect(), url = resolveUrl(d);
        if (d.provider === 'offline') {
          box.innerHTML = '当前是离线指令模式，不会向任何模型发起请求。';
          return;
        }
        const DEF = (root.WBCore.LLM && root.WBCore.LLM.DEFAULT) || {};
        const local = d.provider === 'llamacpp' || d.provider === 'lmstudio';
        if (local && (!d.serviceUrl || d.serviceUrl === DEF.serviceUrl) && (!d.baseUrl || d.baseUrl === DEF.baseUrl)) {
          box.innerHTML = `${UI.icon('info', 13)} <span>请先在「本地服务地址」填写 llama.cpp / LM Studio 的地址，例如 http://127.0.0.1:8080</span>`;
          return;
        }
        box.innerHTML = `${UI.icon('link', 13)} <span>实际请求地址：<code>${UI.esc(url)}</code></span>`;
      }
      function applyProviderFields() {
        const p = m.body.querySelector('#cfg_provider').value;
        const cloud = p === 'openai' || p === 'claude';
        const local = p === 'ollama' || p === 'lmstudio' || p === 'llamacpp';
        const needPath = p === 'llamacpp' || p === 'lmstudio';
        m.body.querySelectorAll('[data-for]').forEach((el) => {
          const f = el.dataset.for;
          const show = p !== 'offline' && (f === 'all' || (f === 'cloud' && cloud) || (f === 'local' && local) || (f === 'path' && needPath));
          el.style.display = show ? '' : 'none';
        });
        m.body.querySelectorAll('.field-row').forEach((row) => {
          const visible = [...row.children].filter((x) => x.style.display !== 'none');
          row.style.display = visible.length ? '' : 'none';
          row.classList.toggle('single', visible.length === 1);
        });
        const sh = m.body.querySelector('#cfgServiceHint');
        if (sh) sh.textContent = p === 'ollama'
          ? 'Ollama 走 /api/chat 端点，默认 http://127.0.0.1:11434。'
          : 'llama.cpp / LM Studio 走 OpenAI 兼容端点，工作台会自动补 /v1/chat/completions。';
        const mh = m.body.querySelector('#cfgModelHint');
        if (mh) mh.textContent = needPath
          ? '可留空：本地服务会使用启动时已加载的模型；也可填 /v1/models 返回的模型 id。'
          : '例如 gpt-4o-mini、claude-3-5-sonnet、qwen2.5。';
        // 本地服务用的是自己加载的模型，别把云端默认模型名显示成「当前大脑」
        const DEF = (root.WBCore.LLM && root.WBCore.LLM.DEFAULT) || {};
        const modelInput = m.body.querySelector('#cfg_model');
        if (needPath && modelInput && DEF.model && modelInput.value === DEF.model) modelInput.value = '';
        updateEndpoint();
      }
      m.body.querySelector('#cfg_provider').addEventListener('change', applyProviderFields);
      ['cfg_baseUrl', 'cfg_serviceUrl'].forEach((id) => {
        const el = m.body.querySelector('#' + id);
        if (el) el.addEventListener('input', updateEndpoint);
      });
      applyProviderFields();
      m.foot.querySelector('[data-no]').addEventListener('click', () => { finish(null); UI.closeModal(); });
      m.foot.querySelector('[data-test]').addEventListener('click', async () => {
        const label = m.foot.querySelector('#cfgTest');
        const draft = collect();
        if (draft.provider === 'offline') {
          label.textContent = '请先在「接入方式」里选择外部 API 或本地模型';
          return;
        }
        label.textContent = '正在连接…';
        try {
          // 只测试草稿，不写入当前大脑、也不往配置列表里追加任何东西
          const r = await ctx.rpc('agent.testConfig', { config: draft });
          const cap = r.toolSupport === 'supported' ? '支持工具' : r.toolSupport === 'none' ? '不支持工具调用' : '';
          label.textContent = r.ok
            ? `连接成功 · ${r.latencyMs}ms${cap ? ' · ' + cap : ''} · ${r.reply || ''}`.slice(0, 80)
            : `连接失败：${r.error}`;
          label.title = r.endpoint ? `请求地址：${r.endpoint}` : '';
        } catch (err) { label.textContent = `测试失败：${err.message}`; }
      });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        finish(collect());
        UI.closeModal();
      });
    });
  }

  root.ModuleViews.agent = {
    async render(container, ctx) {
      let hist, brain, profiles, identity, writeMode;
      try {
        [hist, brain, profiles, identity, writeMode] = await Promise.all([
          ctx.rpc('agent.history', { limit: 60 }),
          ctx.rpc('agent.brain', {}),
          ctx.rpc('agent.profiles', {}),
          ctx.rpc('agent.identity', {}),
          ctx.rpc('agent.writeMode', {}),
        ]);
      } catch (err) { container.innerHTML = UI.empty('助理没能启动', err.message); return; }
      if (ctx.isStale()) return;
      chatState.identity = identity || chatState.identity;
      const wm = (writeMode && writeMode.mode) || 'confirm';
      if (!chatState.messages) chatState.messages = (hist.items || []).map((m) => ({ role: m.role, content: m.content }));
      if (!chatState.messages.length) {
        chatState.messages.push({ role: 'assistant', content: '在呢，有什么想问的？' });
      }

      container.innerHTML = `
        <div class="chat-wrap">
          <div class="chat-scroll" id="chatScroll"></div>
          <div class="chat-compose">
            <textarea id="chatInput" rows="1" placeholder="像平时说话一样问，也可以直接 Ctrl+V 粘贴图片" aria-label="对话输入"></textarea>
            <div class="chat-image-strip" id="chatImages"></div>
            <input type="file" id="chatImageFile" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
            <div class="compose-bar">
              <div class="compose-left">
                <div class="brain-pick">
                  <span class="brain-dot ${brain.configured ? '' : 'is-off'}" id="brainDot" title="检测中…"></span>
                  <div id="brainSelectHost"></div>
                </div>
                <span class="compose-meta" title="模型可调用的工作台工具数">${U.num(brain.toolCount, 0)} 个工具</span>
                <span class="compose-status" id="brainStatus" hidden></span>
                <div id="writeModeHost"></div>
              </div>
              <div class="compose-right">
                <span class="compose-metrics" id="chatMetrics" hidden></span>
                <button class="btn btn-outline chat-image-btn" id="chatImageBtn" title="粘贴或选择图片（接入支持图片分析的模型后生效）" aria-label="添加图片">${UI.icon('image', 14)}</button>
                <button class="btn btn-primary chat-send" id="chatSend">${UI.icon('send', 15)} 发送</button>
              </div>
            </div>
          </div>
        </div>`;

      const scroll = container.querySelector('#chatScroll');
      const input = container.querySelector('#chatInput');
      const metricsEl = container.querySelector('#chatMetrics');
      UI.closeSelectMenus();

      // ---------- 流式输出：只改最后一条气泡的文本节点，绝不整页重绘 ----------
      function atBottom() {
        return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
      }
      function appendDelta(turnId, phase, text) {
        if (!turnId || turnId !== activeTurnId || ctx.isStale()) return;
        const i = chatState.messages.findIndex((m) => m.turnId === turnId);
        if (i < 0) return;
        const msg = chatState.messages[i];
        const node = scroll.querySelector('.chat-bubble.is-streaming .chat-stream-text');
        if (!node) return;
        const stick = atBottom();
        if (phase === 'reset') {
          // 本轮转成工具调用：模型先吐的半句解释作废，换成进度提示
          msg.content = '正在查询工作台…';
          node.textContent = msg.content;
        } else if (phase === 'reasoning') {
          // Qwen3 / DeepSeek 等推理模型先吐思考链：不混进正文，只提示「正在思考」
          if (msg.content === '…') {
            msg.content = '正在思考…';
            node.textContent = msg.content;
          }
        } else if (phase === 'delta') {
          if (/^(…|正在查询工作台…|正在思考…)$/.test(msg.content)) {
            msg.content = '';
            node.textContent = '';
          }
          msg.content += String(text || '');
          node.textContent += String(text || ''); // textContent 天然免 XSS
        }
        if (stick) scroll.scrollTop = scroll.scrollHeight;
      }
      function finishTurn(turnId, finalMsg) {
        if (activeTurnId === turnId) activeTurnId = null;
        const i = chatState.messages.findIndex((m) => m.turnId === turnId);
        if (i >= 0) chatState.messages[i] = finalMsg;
        else chatState.messages.push(finalMsg);
      }
      // 每次渲染只保留一个订阅：chat-stream 走独立通道，不会触发 shell 的整页刷新
      if (typeof unbindStream === 'function') unbindStream();
      unbindStream = root.WB && typeof root.WB.on === 'function'
        ? root.WB.on((evt) => {
          if (!evt || evt.type !== 'chat-stream') return;
          const d = evt.payload || {};
          appendDelta(d.turnId, d.phase, d.text);
        }) : null;

      // ---------- 粘贴 / 拖拽图片：压缩成 dataURL，只随本轮请求发给模型 ----------
      let pendingImages = [];
      function paintImages() {
        const box = container.querySelector('#chatImages');
        if (!box) return;
        box.innerHTML = pendingImages.map((src, i) =>
          `<div class="chat-image-item"><img src="${UI.esc(src)}" alt="待发送图片 ${i + 1}"><button type="button" data-rm-img="${i}" title="移除">×</button></div>`).join('');
        box.querySelectorAll('[data-rm-img]').forEach((b) => b.addEventListener('click', () => {
          pendingImages.splice(Number(b.dataset.rmImg), 1);
          paintImages();
        }));
      }
      function compressImage(file, done) {
        if (!file || !/^image\//.test(file.type)) return;
        if (file.size > 12 * 1024 * 1024) { UI.toast('图片太大', '请选择 12MB 以内的图片', 'error'); return; }
        const reader = new FileReader();
        reader.onerror = () => UI.toast('读取失败', '无法读取这张图片', 'error');
        reader.onload = () => {
          const img = new Image();
          img.onerror = () => UI.toast('读取失败', '这张图片无法解析', 'error');
          img.onload = () => {
            const scale = Math.min(1, 1024 / Math.max(img.width, img.height));
            const cv = document.createElement('canvas');
            cv.width = Math.max(1, Math.round(img.width * scale));
            cv.height = Math.max(1, Math.round(img.height * scale));
            const ctx2 = cv.getContext('2d');
            ctx2.fillStyle = '#ffffff';
            ctx2.fillRect(0, 0, cv.width, cv.height);
            ctx2.drawImage(img, 0, 0, cv.width, cv.height);
            done(cv.toDataURL('image/jpeg', 0.82));
          };
          img.src = String(reader.result);
        };
        reader.readAsDataURL(file);
      }
      function pushImage(file) {
        if (pendingImages.length >= 4) { UI.toast('最多 4 张', '一次最多发送 4 张图片'); return; }
        compressImage(file, (data) => { pendingImages.push(data); paintImages(); input.focus(); });
      }
      const imageBtn = container.querySelector('#chatImageBtn');
      const imageFile = container.querySelector('#chatImageFile');
      imageBtn.addEventListener('click', () => imageFile.click());
      imageFile.addEventListener('change', () => {
        const files = Array.from(imageFile.files || []);
        files.slice(0, Math.max(0, 4 - pendingImages.length)).forEach(pushImage);
        imageFile.value = '';
      });
      input.addEventListener('paste', (e) => {
        const items = e.clipboardData && e.clipboardData.items;
        if (!items) return;
        const files = [];
        for (const it of items) {
          if (it.kind === 'file' && /^image\//.test(it.type)) { const f = it.getAsFile(); if (f) files.push(f); }
        }
        if (!files.length) return;
        e.preventDefault();
        files.slice(0, Math.max(0, 4 - pendingImages.length)).forEach(pushImage);
      });
      input.addEventListener('dragover', (e) => {
        if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
      });
      input.addEventListener('drop', (e) => {
        const files = e.dataTransfer ? Array.from(e.dataTransfer.files || []).filter((f) => /^image\//.test(f.type)) : [];
        if (!files.length) return;
        e.preventDefault();
        files.slice(0, Math.max(0, 4 - pendingImages.length)).forEach(pushImage);
      });

      // 状态点与文字读取「真实连接结果」，与设置页共用内核 30 秒缓存
      let configuredNow = !!brain.configured;
      function paintBrainStatus(r) {
        const dot = container.querySelector('#brainDot');
        const box = container.querySelector('#brainStatus');
        if (!dot || !box) return;
        if (!configuredNow) {
          dot.className = 'brain-dot is-off'; dot.title = '离线指令模式'; box.hidden = true; return;
        }
        if (r && r.ok === true) {
          dot.className = 'brain-dot is-ok';
          box.hidden = true;
          dot.title = `连接正常 · ${r.endpoint || ''} · ${r.toolSupport === 'none' ? '不支持工具调用' : '支持工具调用'}`;
        } else {
          const reason = (r && r.error) ? `连接失败：${r.error}` : '连接失败';
          dot.className = 'brain-dot is-err';
          dot.title = reason;
          box.className = 'compose-status is-err';
          box.textContent = '连接失败';
          box.title = reason;
          box.hidden = false;
        }
      }
      async function refreshBrainStatus() {
        if (!configuredNow) { paintBrainStatus(null); return; }
        try {
          const r = await ctx.rpc('agent.brainStatus');
          if (!ctx.isStale()) paintBrainStatus(r);
        } catch { /* 检测失败不打扰输入 */ }
      }

      const brainMenu = profileOptions(profiles, brain);
      let lastBrainValue = brainMenu.value;
      const brainSelect = UI.selectMenu(container.querySelector('#brainSelectHost'), {
        id: 'brainSelect', className: 'is-inline', ariaLabel: '选择模型', title: '切换 AI 大脑',
        placement: 'top', align: 'left', options: brainMenu.options, value: brainMenu.value,
        onSelect: (v) => onBrainChoose(v),
      });
      async function onBrainChoose(v) {
        const prev = lastBrainValue;
        if (v === '__settings__') {
          brainSelect.setValue(prev);
          root.WorkbenchShell.go('settings');
          return;
        }
        if (v === '__current__' || v === prev) return;
        try {
          await ctx.rpc('agent.profile.select', { id: v });
          lastBrainValue = v;
          configuredNow = v !== '__offline__';
          brainSelect.setValue(v);
          UI.toast('大脑已切换', v === '__offline__' ? '离线指令模式' : brainSelect.label());
          paintMetrics(null, configuredNow ? 'model' : 'offline');
          refreshBrainStatus();
        } catch (err) {
          brainSelect.setValue(prev);
          UI.toast('切换失败', err.message, 'error');
        }
      }
      setTimeout(() => refreshBrainStatus(), 0);
      function paintMetrics(m, mode) {
        const v = formatMetrics(m, mode);
        metricsEl.hidden = !v;
        metricsEl.textContent = v ? v.text : '';
        metricsEl.title = v ? v.title : '';
      }
      function paint() {
        if (ctx.isStale()) return;
        scroll.innerHTML = chatState.messages.map((m, i) => messageHtml(m, i)).join('');
        scroll.scrollTop = scroll.scrollHeight;
        scroll.querySelectorAll('[data-confirm]').forEach((b) => b.addEventListener('click', () => doConfirm(Number(b.dataset.confirm))));
        scroll.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => doCancel(Number(b.dataset.cancel))));
        scroll.querySelectorAll('[data-create-module]').forEach((b) => b.addEventListener('click', () => openCreateModule(ctx, chatState.lastUserText)));
        scroll.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
          const m = chatState.messages[Number(b.dataset.copy)];
          if (!m) return;
          const ok = await copyText(m.content || '');
          UI.toast(ok ? '已复制' : '复制失败',
            ok ? '这条回复已复制到剪贴板' : '请手动选中文字后按 Ctrl+C',
            ok ? 'ok' : 'error');
        }));
      }
      async function doConfirm(idx) {
        const msg = chatState.messages[idx];
        if (!msg || !msg.preview) return;
        const p = msg.preview;
        const card = scroll.querySelector(`[data-preview="${idx}"]`);
        const read = (changes, prefix) => {
          const obj = {};
          (changes || []).forEach((c, i) => {
            if (c.readonly) return;
            const key = prefix ? `${prefix}-${i}` : `${i}`;
            const el = card && card.querySelector(`[data-pf="${key}"]`);
            if (!el) return;
            // 时间没改就保留原始值，空值继续留空；别用 Date.now() 把截止时间偷换成现在
            if (c.type === 'datetime' || c.type === 'date') obj[c.key] = el.value ? new Date(el.value).getTime() : (c.value || '');
            else if (c.type === 'tags') obj[c.key] = U.splitTags(el.value);
            else obj[c.key] = el.value;
          });
          return obj;
        };
        const payload = read(p.changes, '');
        const payloads = (p.batches && p.batches.length > 1)
          ? p.batches.map((b, bi) => read(b.changes, String(bi))) : null;
        try {
          const r = await ctx.rpc('agent.confirm', {
            token: p.token, payload: p.kind === 'mutate' ? payload : undefined, payloads,
          });
          msg.preview = null;
          msg.confirmed = r.ok ? r.reply : r.reply;
          chatState.messages.push({ role: 'assistant', content: r.reply });
          paint();
          UI.toast(r.ok ? '已执行' : '没能执行', r.reply, r.ok ? 'ok' : 'error');
          if (r.ok) {
            await root.WorkbenchShell.loadRegistry();
            ctx.refresh();
          }
        } catch (err) { UI.toast('执行失败', err.message, 'error'); }
      }
      async function doCancel(idx) {
        const msg = chatState.messages[idx];
        if (!msg || !msg.preview) return;
        try { await ctx.rpc('agent.cancel', { token: msg.preview.token }); } catch { /* noop */ }
        msg.preview = null;
        msg.confirmed = '已取消，未对数据做任何改动';
        paint();
      }
      async function send(text) {
        const value = (text || '').trim();
        const images = pendingImages.slice();
        if ((!value && !images.length) || ctx.isStale() || activeTurnId) return;
        chatState.lastUserText = value;
        const turnId = 't' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        chatState.messages.push({ role: 'user', content: value || '[图片]', images });
        // 先放一个带光标的占位气泡；SSE 增量直接写进它，结束后用最终 reply 整体替换
        chatState.messages.push({ role: 'assistant', content: '…', streaming: true, turnId });
        activeTurnId = turnId;
        input.value = '';
        pendingImages = [];
        paintImages();
        paint();
        ctx.setBusy(true);
        try {
          const r = await ctx.rpc('agent.chat', {
            message: value, images, stream: true, turnId,
            // 历史只带文本且排除占位气泡，避免把大 base64 反复塞进每一轮请求
            history: chatState.messages.filter((m) => !m.streaming).slice(-10)
              .map((m) => ({ role: m.role, content: m.content })),
          });
          finishTurn(turnId, {
            role: 'assistant', content: r.reply, citations: r.citations,
            preview: r.preview, suggestCreate: r.suggestCreate,
            toolTrace: r.toolTrace, mode: r.mode, toolWarning: r.toolWarning,
            autoApplied: r.autoApplied,
          });
          if (r.identityUpdated) {
            chatState.identity = r.identityUpdated;
            if (root.WorkbenchShell && root.WorkbenchShell.setIdentity) root.WorkbenchShell.setIdentity(r.identityUpdated);
            UI.toast('助理已改名', `以后叫「${r.identityUpdated.name}」`);
          }
          paintMetrics(r.metrics, r.mode);
        } catch (err) {
          finishTurn(turnId, { role: 'assistant', content: `刚才没接上：${err.message}。可以再说一次。` });
          paintMetrics(null, 'offline');
        }
        ctx.setBusy(false);
        paint();
      }
      UI.selectMenu(container.querySelector('#writeModeHost'), {
        id: 'writeModeSelect', className: 'is-pill', ariaLabel: '写入权限', title: '写入权限',
        placement: 'top', align: 'right',
        options: [
          { value: 'confirm', label: '写入需我确认' },
          { value: 'auto', label: 'Agent 自动写入' },
        ],
        value: wm,
        onSelect: async (v, _item, api) => {
          try {
            await ctx.rpc('agent.writeMode.set', { mode: v });
            UI.toast('写入权限已更新', v === 'auto'
              ? '模型写入不再需要你确认，请留意数据变化' : '写操作会先展示变更预览');
          } catch (err) { UI.toast('设置失败', err.message, 'error'); api.setValue(wm); }
        },
      });
      container.querySelector('#chatSend').addEventListener('click', () => send(input.value));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
      });
      paint();
    },
  };

  // 供「设置」页复用：模型配置弹窗，以及清空对话后重置内存会话
  root.openModelConfig = openModelConfig;
  root.resetAgentChat = () => { chatState.messages = null; activeTurnId = null; };
})(typeof globalThis !== 'undefined' ? globalThis : this);
