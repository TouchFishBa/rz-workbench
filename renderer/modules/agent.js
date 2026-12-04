'use strict';
/* ============================================================
 * 个人 Agent 主控 · 默认首页
 * 只保留对话与输入框；写操作变更预览仍在这里显示。
 * 模型配置 / 数据备份 / 偏好统一移到「设置」页。
 * ============================================================ */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const chatState = { messages: null, nextBefore: null, historyGeneration: 0, draft: '', lastUserText: '', rewindDraft: null, ckpts: {}, identity: { name: '小秘', avatar: '秘', avatarColor: 'c1' } };
  const recordedMetrics = new Map();
  // 流式输出：同一时刻只允许一轮；turnId 用来把 SSE 增量事件对上正确的气泡，避免串台
  let activeTurnId = null;
  let rollbackPending = false;
  let unbindStream = null;
  // 回合进行中若 shell 因 change 事件重挂载本页，旧 send() 闭包会画到已 detached 的容器上，
  // 导致「模型已收尾但界面卡在占位气泡」。完成回调统一走最近一次挂载注册的 liveApi。
  let liveApi = null;

  const PROVIDER_SHORT = {
    openai: 'OpenAI', deepseek: 'DeepSeek', openrouter: 'OpenRouter', claude: 'Claude', ollama: 'Ollama',
    lmstudio: 'LM Studio', llamacpp: 'llama.cpp', offline: '离线',
  };
  function shortProvider(p) { return PROVIDER_SHORT[p] || (p ? String(p) : '模型'); }

  /**
   * 输入框左侧的大脑下拉：直接读取「已保存的配置」列表与当前启用的 active，
   * 而不是用 brain.model 造一个假选项——否则设置页与输入框会显示两套东西。
   */
  function profileOptions(profiles, brain, cloud) {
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
    options.push({ value: '__offline__', label: cloud ? '停用云端模型' : '离线指令模式' });
    options.push({ value: '__settings__', label: '管理模型…' });
    const value = activeHit ? activeHit.id : (brain.configured ? '__current__' : '__offline__');
    return { options, value };
  }

  function formatBalance(value) {
    const B = root.WBCore.ProviderBalance;
    if (!value) return '此接口未提供余额查询';
    const name = B.labels[value.provider] || 'API';
    const kind = value.kind === 'key-limit' ? 'Key 额度' : '账户余额';
    const money = (n, currency) => new Intl.NumberFormat('zh-CN', { style: 'currency', currency,
      currencyDisplay: 'code', maximumFractionDigits: 6 }).format(n);
    let text = `${name} ${kind}`;
    if (value.state === 'error') return text + '查询失败';
    if (value.kind === 'key-limit') text = value.limit === null ? name + ' 未设 Key 限额'
      : name + ' Key 剩余额度 ' + money(value.remaining, value.currency) + ' / ' + money(value.limit, value.currency);
    else text += ' ' + value.amounts.map(item => money(item.value, item.currency)).join(' · ');
    if (value.updatedAt) text += ' · ' + new Date(value.updatedAt).toLocaleTimeString('zh-CN', { hour12: false });
    if (value.state === 'stale') text += ' · 刷新失败';
    return text;
  }

  function previewAttachment(file, trigger) {
    const source = URL.createObjectURL(file);
    const dialog = document.createElement('dialog');
    dialog.className = 'modal chat-image-preview';
    dialog.setAttribute('aria-label', '图片预览');
    dialog.innerHTML = `<div class="modal-head">
        <h2>图片预览</h2>
        <button type="button" class="modal-close" aria-label="关闭图片预览">×</button>
      </div>
      <div class="chat-image-viewport" tabindex="0" aria-label="用滚轮缩放，放大后可拖动图片">
        <div class="chat-image-stage"><img alt="待发送的图片" draggable="false"></div>
      </div>
      <div class="modal-foot chat-image-controls">
        <button type="button" class="btn btn-outline" data-zoom-out aria-label="缩小" disabled>−</button>
        <output aria-label="缩放比例"></output>
        <button type="button" class="btn btn-outline" data-zoom-in aria-label="放大" disabled>+</button>
        <button type="button" class="btn btn-outline" data-zoom-fit disabled>适应窗口</button>
      </div>`;
    const viewport = dialog.querySelector('.chat-image-viewport');
    const image = viewport.querySelector('img');
    const zoomOut = dialog.querySelector('[data-zoom-out]');
    const zoomIn = dialog.querySelector('[data-zoom-in]');
    const zoomFit = dialog.querySelector('[data-zoom-fit]');
    const output = dialog.querySelector('output');
    const maxZoom = 4;
    let zoom, fit = true, drag;
    const fitScale = () => Math.min(1, viewport.offsetWidth / image.naturalWidth, viewport.offsetHeight / image.naturalHeight);

    function paintZoom(value, point) {
      const floor = Math.min(.1, fitScale());
      zoom = Math.max(floor, Math.min(maxZoom, value));
      const area = viewport.getBoundingClientRect();
      const before = image.getBoundingClientRect();
      const x = point?.clientX ?? (area.left + area.width / 2);
      const y = point?.clientY ?? (area.top + area.height / 2);
      const relative = (position, start, length) => Math.max(0, Math.min(1, (position - start) / Math.max(1, length)));
      image.style.width = `${Math.max(1, Math.floor(image.naturalWidth * zoom))}px`;
      image.style.height = `${Math.max(1, Math.floor(image.naturalHeight * zoom))}px`;
      if (fit) {
        viewport.scrollTo(0, 0);
      } else {
        const after = image.getBoundingClientRect();
        viewport.scrollLeft += after.left + relative(x, before.left, before.width) * after.width - x;
        viewport.scrollTop += after.top + relative(y, before.top, before.height) * after.height - y;
      }
      viewport.classList.toggle('is-pannable', viewport.scrollWidth > viewport.clientWidth || viewport.scrollHeight > viewport.clientHeight);
      output.value = `${Math.round(zoom * 100)}%`;
      zoomOut.disabled = zoom <= floor;
      zoomIn.disabled = zoom >= maxZoom;
    }
    function fitImage() {
      if (!image.naturalWidth || !viewport.offsetWidth || !viewport.offsetHeight) return;
      fit = true;
      paintZoom(fitScale());
    }
    function resizeImage(factor, point) {
      if (zoom === undefined) return;
      fit = false;
      paintZoom(zoom * factor, point);
    }
    const observer = new ResizeObserver(() => { if (fit) fitImage(); });
    image.addEventListener('load', () => {
      if (!dialog.open) return;
      fitImage();
      zoomFit.disabled = false;
      observer.observe(viewport);
    }, { once: true });
    image.addEventListener('error', () => {
      image.closest('.chat-image-stage').textContent = '无法打开这张图片';
    }, { once: true });
    zoomIn.addEventListener('click', () => resizeImage(1.25));
    zoomOut.addEventListener('click', () => resizeImage(.8));
    zoomFit.addEventListener('click', fitImage);
    viewport.addEventListener('wheel', (event) => {
      if (!event.deltaY) return;
      event.preventDefault();
      resizeImage(event.deltaY < 0 ? 1.25 : .8, event);
    }, { passive: false });
    viewport.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target !== image || !viewport.classList.contains('is-pannable')) return;
      event.preventDefault();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('is-panning');
    });
    viewport.addEventListener('pointermove', (event) => {
      if (drag?.id === event.pointerId) viewport.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY);
    });
    viewport.addEventListener('lostpointercapture', (event) => {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      viewport.classList.remove('is-panning');
    });
    dialog.querySelector('.modal-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => {
      observer.disconnect();
      URL.revokeObjectURL(source);
      dialog.remove();
      if (trigger.isConnected) trigger.focus();
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    viewport.focus();
    image.src = source;
  }

  function previewField(c, i) {
    const label = `<label>${UI.esc(c.label)}${c.required ? ' *' : ''}</label>`;
    const v = c.value === undefined || c.value === null ? '' : c.value;
    const fmt = (x) => {
      if (x === undefined || x === null || x === '') return '（空）';
      if (Array.isArray(x)) return x.join(', ');
      if ((c.type === 'datetime' || c.type === 'date') && U.num(x, 0) > 0) return UI.fmtDate(x);
      if (c.type === 'image') return '（照片）';
      return String(x);
    };
    if (c.readonly && c.type === 'textarea') {
      return `<div>${label}<pre class="input" style="max-height:12rem;overflow:auto;white-space:pre;tab-size:4"><code>${UI.esc(fmt(v))}</code></pre></div>`;
    }
    if (c.readonly) return `<div>${label}<div class="input" style="background:var(--surface-sunk);color:var(--text-3);overflow:hidden;text-overflow:ellipsis">${UI.esc(fmt(v))}</div></div>`;
    let control;
    if (c.type === 'enum') {
      const opts = (c.options || []).map((o) => {
        const val = typeof o === 'string' ? o : o.value, lab = typeof o === 'string' ? o : (o.label || o.value);
        return `<option value="${UI.esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${UI.esc(lab)}</option>`;
      }).join('');
      control = `<select class="select" data-pf="${i}">${opts}</select>`;
    } else if (c.type === 'datetime' || c.type === 'date') {
      control = `<input class="input" type="datetime-local" data-pf="${i}" value="${UI.esc(UI.toInput(v))}">`;
    } else if (c.type === 'textarea') {
      control = `<textarea class="textarea" data-pf="${i}" style="min-height:52px">${UI.esc(v)}</textarea>`;
    } else if (c.type === 'image') {
      control = `<input type="hidden" data-pf="${i}" value="${UI.esc(v)}">${v ? `<img class="cell-thumb" src="${UI.esc(v)}" alt="照片">` : '<span class="hint">（空）</span>'}`;
    } else {
      const type = c.type === 'number' ? 'number' : c.type === 'url' ? 'url' : 'text';
      const shown = Array.isArray(v) ? v.join(', ') : v;
      control = `<input class="input" type="${type}" ${type === 'number' ? 'step="any"' : ''} data-pf="${i}" value="${UI.esc(shown)}">`;
    }
    // 修改记录：before→after 两列，旧值只读、新值仍可编辑
    if (c.before !== undefined) {
      return `<div class="pf-diff-field">${label}<div class="pf-diff"><span class="pf-before" title="修改前">${UI.esc(fmt(c.before))}</span><span class="pf-arrow">→</span><span class="pf-after">${control}</span></div></div>`;
    }
    return `<div>${label}${control}</div>`;
  }

  function messageHtml(msg, idx) {
    const isUser = msg.role === 'user';
    const cite = (msg.citations || []).length
      ? `<div class="chat-cite">${msg.citations.map((c) => `<span class="tag is-info">来源 · ${UI.esc(c.moduleName)} ${c.count} 条</span>`).join('')}</div>` : '';
    const trace = (msg.toolTrace || []).length
      ? `<div class="chat-cite tool-trace">${msg.toolTrace.map((t) => `<span class="tag ${t.ok ? 'is-ok' : 'is-err'}">${t.skillName ? 'Skill · ' + UI.esc(t.skillName) : '工具 · ' + UI.esc(t.name)}${t.moduleId ? ' / ' + UI.esc(t.moduleId) : ''}</span>`).join('')}</div>` : '';
    const alerts = [msg.toolWarning, msg.notice].filter(Boolean);
    const warning = alerts.length
      ? `<div class="chat-alert">${UI.icon('alert', 13)} <span>${alerts.map((x) => UI.esc(x)).join('<br>')}</span></div>` : '';
    let extra = '';
    if (msg.preview) {
      const p = msg.preview;
      extra = `<div class="preview-card${p.danger ? ' is-danger' : ''}" data-preview="${idx}">
        <h4>${UI.icon('shield', 13)} ${UI.esc(p.title || '变更预览')} · 需你确认</h4>
        <p>${UI.esc(p.summary)}${p.explain ? ` ｜ ${UI.esc(p.explain)}` : ''}</p>
        ${(p.warnings || []).length ? `<div class="preview-warn">${p.warnings.map((w) => UI.esc(w)).join('<br>')}</div>` : ''}
        ${p.batches && p.batches.length > 1
          ? p.batches.map((b, bi) => `<div class="preview-batch"><div class="preview-batch-title">${UI.esc(b.title)}</div><div class="preview-fields">${(b.changes || []).map((c, i) => previewField(c, `${bi}-${i}`)).join('')}</div></div>`).join('')
          : `<div class="preview-fields">${(p.changes || []).map((c, i) => previewField(c, i)).join('')}</div>`}
        <div class="preview-actions">
          <button class="btn ${p.danger ? 'btn-danger' : 'btn-primary'}" data-confirm="${idx}" ${msg.confirming ? 'disabled' : ''}>${msg.confirming ? '正在执行…' : p.action === 'delete' ? '确认删除' : p.action === 'update' ? '确认修改' : '确认执行'}</button>
          <button class="btn btn-outline" data-cancel="${idx}" ${msg.confirming ? 'disabled' : ''}>取消</button>
        </div>
      </div>`;
    } else if (msg.confirmed) {
      extra = `<div class="chat-cite"><span class="tag is-ok">${UI.esc(msg.confirmed)}</span></div>`;
    }
    if (msg.skillTaskId) extra += `<div class="chat-cite"><button class="btn btn-outline" data-skill-task="${UI.esc(msg.skillTaskId)}">查看候选差异</button></div>`;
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
    // 用户消息与助手回复共用同一结构，统一支持鼠标框选 + Ctrl+C 复制。
    return `<div class="chat-msg ${isUser ? 'is-user' : ''}" data-message-id="${UI.esc(msg.id || '')}">
      <div class="chat-avatar ${isUser ? '' : 'avatar-' + color}" title="${UI.esc(isUser ? '我' : (id.name || '助理'))}">${avatarInner}</div>
      <div class="chat-bubble${msg.streaming ? ' is-streaming' : ''}">${warning}<span class="chat-stream-text">${UI.esc(msg.content)}</span>${imgs}${autoTag}${cite}${trace}${extra}</div>
      ${isUser && chatState.ckpts[msg.id] ? `<button class="chat-rollback" data-rollback="${idx}" title="回撤到这条消息之前"${activeTurnId ? ' disabled' : ''}>回撤</button>` : ''}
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
    const cloud = ctx.cloud;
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
            <div class="hint">${cloud ? '选择提供 OpenAI 兼容接口的云端服务。' : '选择外部 API 或本地部署的模型。'}</div></div>
          <div class="field-row">
            <div class="field" data-for="cloud"><label class="field-label">接口地址</label><input class="input" id="cfg_baseUrl" value="${UI.esc(c.baseUrl)}" placeholder="https://api.openai.com/v1" ${cloud ? 'readonly' : ''}>
              <div class="hint">${cloud ? '地址随服务商切换。' : '填 OpenAI 兼容或 Claude 的 API 地址。'}</div></div>
            <div class="field" data-for="local"><label class="field-label">本地服务地址</label><input class="input" id="cfg_serviceUrl" value="${UI.esc(c.serviceUrl)}" placeholder="http://127.0.0.1:8080">
              <div class="hint" id="cfgServiceHint">本地模型服务的地址。</div></div>
          </div>
          <div class="field-row">
            <div class="field" data-for="cloud"><label class="field-label">API 密钥</label><input class="input" type="password" id="cfg_apiKey" autocomplete="new-password" value="${UI.esc(c.apiKey)}" placeholder="${cloud && c.maskedKey ? UI.esc(c.maskedKey) : cloud ? '输入服务商提供的 API Key' : '本地模型可留空'}">
              <div class="hint">${cloud ? (isEdit ? '留空时沿用当前服务商的已保存密钥。' : '密钥加密保存到当前云端账号。') : '本机服务可以使用空密钥。'}</div></div>
            <div class="field" data-for="all"><label class="field-label">模型名</label><input class="input" id="cfg_model" value="${UI.esc(c.model)}" placeholder="可留空，用本地已加载的模型">
              <div class="hint" id="cfgModelHint">例如 gpt-4o-mini、claude-3-5-sonnet、qwen2.5。</div></div>
          </div>
          <div class="field" data-for="path"><label class="field-label">本地模型路径（可选）</label><input class="input" id="cfg_localModelPath" value="${UI.esc(c.localModelPath)}" placeholder="D:\\models\\qwen2.5.gguf">
            <div class="hint">Ollama / llama.cpp / LM Studio 通常只需填上面的服务地址，这里可留空。</div></div>
          <div class="inspect-note cfg-endpoint" id="cfgEndpoint"></div>
          <div class="field" data-for="cloud"><label class="field-label" for="cfg_contextPreset">上下文档位</label>
            <select class="select" id="cfg_contextPreset">${[200000, 500000, 1000000].map(size => `<option value="${size}" ${size === (c.contextPreset || 200000) ? 'selected' : ''}>${size === 1000000 ? '1M' : `${size / 1000}K`}</option>`).join('')}</select>
            <div class="hint">有效上限会受模型实际窗口限制。</div></div>
          <div class="field" id="cfgBalanceKeyField" hidden>
            <label class="field-label" for="cfg_balanceKey">OpenRouter 管理 Key（可选）</label>
            <input class="input" type="password" id="cfg_balanceKey" autocomplete="new-password" placeholder="${cfg.hasBalanceKey ? '已加密保存，留空沿用' : '填写后可查询账户余额'}">
            <label class="setting-switch" ${cfg.hasBalanceKey ? '' : 'hidden'}><input type="checkbox" id="cfg_clearBalanceKey"> 移除已保存的管理 Key</label>
            <div class="hint">管理 Key 只用于查询账户余额。换用其他模型 Key 时，可重新填写对应账户的管理 Key。</div>
          </div>
          <div class="field" data-for="local"><label class="field-label" for="cfg_localContextWindow">本地模型实际窗口</label>
            <input class="input" type="number" min="1" step="1" id="cfg_localContextWindow" value="${UI.esc(c.localContextWindow || '')}" placeholder="自动检测">
            <div class="hint">服务端无法报告窗口时，可填写实际 Token 数。</div></div>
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
          <div class="inspect-note" style="margin-top:16px;margin-bottom:0">${UI.icon('info', 15)} <span>${cloud ? '云端工作台由服务器向所选模型发起请求。模型能否使用工具取决于服务商和模型。' : '桌面版由主进程发起模型请求。写入行为由对话中的写入模式控制。'}</span></div>
        </div>`,
        footer: `<span class="hint" id="cfgTest" style="margin:0">当前：${UI.esc(cfg.describe.providerLabel)}</span><div class="foot-right"><button class="btn btn-outline" data-test>测试连接</button><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>${isEdit ? '保存修改' : '保存配置'}</button></div>`,
        onClose: () => finish(null),
      });
      const collect = (includeBalance = false) => {
        const val = (id) => m.body.querySelector('#' + id).value;
        const balance = includeBalance && !m.body.querySelector('#cfgBalanceKeyField').hidden
          ? { balanceKey: val('cfg_balanceKey'), clearBalanceKey: m.body.querySelector('#cfg_clearBalanceKey').checked } : {};
        return {
          provider: val('cfg_provider'), baseUrl: val('cfg_baseUrl'), serviceUrl: val('cfg_serviceUrl'),
          apiKey: val('cfg_apiKey'), model: val('cfg_model'), localModelPath: val('cfg_localModelPath'),
          temperature: Number(val('cfg_temperature')), maxTokens: Number(val('cfg_maxTokens')),
          maxToolRounds: Number(val('cfg_maxToolRounds')),
          contextPreset: Number(val('cfg_contextPreset')), localContextWindow: Number(val('cfg_localContextWindow')),
          ...balance,
        };
      };
      // 按接入方式只显示用得上的字段，并实时预览「实际请求地址」，
      // 避免把本地服务地址填进 baseUrl 却不知道请求发去了哪里。
      const resolveUrl = (d) => {
        if (cloud) return d.baseUrl ? `${d.baseUrl}/chat/completions` : '';
        const R = root.WBCore && root.WBCore.LLM && root.WBCore.LLM.resolveEndpoint;
        return R ? R(d.provider, d.baseUrl, d.serviceUrl) : '';
      };
      function updateEndpoint() {
        const box = m.body.querySelector('#cfgEndpoint');
        if (!box) return;
        const d = collect(), url = resolveUrl(d);
        const showBalanceKey = (cloud || cfg.balanceKeyAvailable) && root.WBCore.ProviderBalance.providerFor(d.provider, url) === 'openrouter';
        m.body.querySelector('#cfgBalanceKeyField').hidden = !showBalanceKey;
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
      function applyProviderFields(event) {
        const p = m.body.querySelector('#cfg_provider').value;
        const external = cloud || p === 'openai' || p === 'claude';
        const local = p === 'ollama' || p === 'lmstudio' || p === 'llamacpp';
        const needPath = p === 'llamacpp' || p === 'lmstudio';
        m.body.querySelectorAll('[data-for]').forEach((el) => {
          const f = el.dataset.for;
          const show = p !== 'offline' && (f === 'all' || (f === 'cloud' && external) || (f === 'local' && local) || (f === 'path' && needPath));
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
        if (cloud) {
          const provider = cfg.providers.find(item => item.value === p);
          m.body.querySelector('#cfg_baseUrl').value = provider?.baseUrl || '';
          if (event || !modelInput.value) modelInput.value = provider?.defaultModel || '';
          if (event) {
            const keyInput = m.body.querySelector('#cfg_apiKey');
            keyInput.value = '';
            keyInput.placeholder = p === c.provider && c.maskedKey ? c.maskedKey : '输入服务商提供的 API Key';
          }
          mh.textContent = '填服务商标注的模型 ID。';
        }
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
          const r = await ctx.rpc('agent.testConfig', { config: draft, id: cfg.profileId });
          const cap = r.toolSupport === 'supported' ? '支持工具' : r.toolSupport === 'none' ? '不支持工具调用' : '';
          label.textContent = r.ok
            ? `连接成功 · ${r.latencyMs}ms${cap ? ' · ' + cap : ''} · ${r.reply || ''}`.slice(0, 80)
            : `连接失败：${r.error}`;
          label.title = r.endpoint ? `请求地址：${r.endpoint}` : '';
        } catch (err) { label.textContent = `测试失败：${err.message}`; }
      });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        finish(collect(true));
        UI.closeModal();
      });
    });
  }

  root.ModuleViews.agent = {
    async render(container, ctx) {
      liveApi?.closeStats();
      const cloudMode = !!root.WB?.isCloud;
      container.innerHTML = `
        <div class="chat-wrap">
          <div id="engineeringJobs" hidden></div>
          <div class="chat-scroll" id="chatScroll"><p class="hint" role="status">正在读取对话…</p></div>
          <div class="chat-compose">
            <textarea id="chatInput" rows="1" placeholder="${root.matchMedia('(max-width: 768px)').matches ? '输入消息…' : '像平时说话一样问，也可以直接 Ctrl+V 粘贴图片'}" aria-label="对话输入"></textarea>
            <div class="chat-image-strip" id="chatImages"></div>
            <input type="file" id="chatImageFile" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
            <div class="compose-bar">
              <div class="compose-left">
                <div class="brain-pick">
                  <span class="brain-dot is-off" id="brainDot" title="检测中…"></span>
                  <div id="brainSelectHost"></div>
                </div>
                <span class="compose-meta" id="chatToolCount" title="模型可调用的工作台工具数" hidden></span>
                <span class="compose-status" id="brainStatus" hidden></span>
                <div id="writeModeHost"></div>
              </div>
              <div class="compose-right">
                <button class="btn btn-outline chat-image-btn" id="chatImageBtn" title="粘贴或选择图片（接入支持图片分析的模型后生效）" aria-label="添加图片" disabled>${UI.icon('image', 14)}</button>
                <button class="btn btn-primary chat-send" id="chatSend" disabled>${UI.icon('send', 15)} 发送</button>
              </div>
            </div>
          </div>
          <div class="compose-metrics" id="chatModelStatus" hidden>
            ${root.AgentStatistics.markup()}
            <span id="chatBalance" role="status"></span><button type="button" class="btn btn-ghost" id="chatBalanceRetry" hidden>重试余额查询</button>
            <a id="chatBillingLink" href="#" target="_blank" rel="noopener noreferrer" hidden></a>
          </div>
        </div>`;

      const scroll = container.querySelector('#chatScroll');
      const input = container.querySelector('#chatInput');
      const metricsRow = container.querySelector('#chatModelStatus');
      const statistics = root.AgentStatistics.setup(metricsRow);
      const balanceEl = container.querySelector('#chatBalance');
      const balanceRetry = container.querySelector('#chatBalanceRetry');
      const billingLink = container.querySelector('#chatBillingLink');
      const compactButton = container.querySelector('#chatCompact');
      let compacting = false;
      let configuredNow = false;
      let apiModel = false;
      let balanceProfile = null;
      let balanceRequest = 0;
      let loadingOlder = false;
      let historyError = false;
      const sendButton = container.querySelector('#chatSend');
      const imageBtn = container.querySelector('#chatImageBtn');
      function fitInput() {
        if (!root.matchMedia('(max-width: 768px)').matches) return;
        input.style.height = 'auto';
        input.style.height = Math.min(144, Math.max(44, input.scrollHeight)) + 'px';
      }
      input.value = chatState.draft;
      fitInput();
      input.addEventListener('input', () => {
        chatState.draft = input.value;
        fitInput();
      });

      let hist, brain, profiles, identity, writeMode;
      try {
        [hist, brain, profiles, identity, writeMode] = await Promise.all([
          ctx.rpc('agent.history', { limit: 60 }),
          ctx.rpc('agent.brain', {}),
          ctx.rpc('agent.profiles', {}),
          ctx.rpc('agent.identity', {}),
          ctx.rpc('agent.writeMode', {}),
        ]);
      } catch (err) {
        if (!ctx.isStale()) {
          scroll.closest('.chat-wrap').setAttribute('data-load-error', '');
          scroll.innerHTML = UI.empty('助理没能启动', err.message);
        }
        return;
      }
      if (ctx.isStale()) return;
      configuredNow = !!brain.configured;
      apiModel = brain.configured && (cloudMode || ['openai', 'claude', 'openrouter', 'deepseek'].includes(brain.provider));
      balanceProfile = profiles.active || null;

      chatState.identity = identity || chatState.identity;
      const wm = (writeMode && writeMode.mode) || 'confirm';
      if (!chatState.messages || (cloudMode && !activeTurnId && !rollbackPending)) {
        replaceLatest(hist);
      }
      if (!chatState.messages.length) chatState.messages.push({ role: 'assistant', content: '在呢，有什么想问的？' });
      paintMetrics(chatState.metrics, 'model');

      container.querySelector('#brainDot').classList.toggle('is-off', !brain.configured);
      const toolCount = U.num(brain.toolCount, 0);
      const toolCountLabel = container.querySelector('#chatToolCount');
      toolCountLabel.textContent = `${toolCount} 个工具`;
      toolCountLabel.hidden = toolCount <= 0;

      function restoreRewindDraft() {
        if (ctx.isStale() || chatState.rewindDraft === null) return;
        input.value = chatState.rewindDraft;
        chatState.draft = input.value;
        fitInput();
        chatState.rewindDraft = null;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
      root.mountEngineeringJobs?.(container.querySelector('#engineeringJobs'), ctx);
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
        } else if (phase === 'compaction') {
          msg.content = '正在压缩上下文…';
          node.textContent = msg.content;
        } else if (phase === 'reasoning') {
          // Qwen3 / DeepSeek 等推理模型先吐思考链：不混进正文，只提示「正在思考」
          if (msg.content === '…') {
            msg.content = '正在思考…';
            node.textContent = msg.content;
          }
        } else if (phase === 'delta') {
          if (/^(…|正在查询工作台…|正在思考…|正在压缩上下文…)$/.test(msg.content)) {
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
          if (evt?.type === 'cloud-changed' && root.WB.isCloud && !activeTurnId && !rollbackPending && !ctx.isStale()) {
            refreshCloudChat();
            return;
          }
          if (!evt || evt.type !== 'chat-stream') return;
          const d = evt.payload || {};
          if (d.phase === 'metrics' && d.turnId === activeTurnId && !ctx.isStale()) { paintMetrics(d.metrics, 'model'); return; }
          appendDelta(d.turnId, d.phase, d.text);
        }) : null;

      let historyRefresh = 0;
      function rememberCheckpoints(page) {
        for (const row of page.checkpoints || []) if (row.messageId) chatState.ckpts[row.messageId] = row.id;
      }
      function replaceLatest(page, keepOlder = true) {
        const incoming = page.items || [];
        const old = chatState.messages || [];
        const overlap = incoming[0]?.id ? old.findIndex(row => row.id === incoming[0].id) : -1;
        const leading = keepOlder && page.nextBefore && overlap > 0 ? old.slice(0, overlap).filter(row => row.id) : [];
        const earlier = new Set(leading.map(row => row.id));
        chatState.ckpts = Object.fromEntries(Object.entries(chatState.ckpts).filter(([id]) => earlier.has(id)));
        chatState.nextBefore = leading.length ? chatState.nextBefore : page.nextBefore || null;
        chatState.messages = leading.concat(incoming);
        rememberCheckpoints(page);
      }
      function scrollAnchor() {
        const top = scroll.getBoundingClientRect().top;
        const row = [...scroll.querySelectorAll('[data-message-id]')].find(node =>
          node.dataset.messageId && node.getBoundingClientRect().bottom > top);
        return { id: row?.dataset.messageId, offset: (row?.getBoundingClientRect().top ?? top) - top, top: scroll.scrollTop };
      }
      async function refreshCloudChat(reset = false) {
        const request = ++historyRefresh;
        const generation = ++chatState.historyGeneration;
        try {
          const history = await ctx.rpc('agent.history', { limit: 60 });
          if (request !== historyRefresh || generation !== chatState.historyGeneration || activeTurnId || rollbackPending || ctx.isStale()) return;
          const stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 64;
          const anchor = stick ? null : scrollAnchor();
          replaceLatest(history, !reset);
          if (!chatState.messages.length) chatState.messages.push({ role: 'assistant', content: '在呢，有什么想问的？' });
          paint(anchor);
        } catch { /* The next revision or focus event retries the read. */ }
      }
      async function loadOlder() {
        const before = chatState.nextBefore;
        if (!before || loadingOlder || activeTurnId || rollbackPending || ctx.isStale()) return;
        const generation = chatState.historyGeneration;
        loadingOlder = true;
        historyError = false;
        paintOlderButton();
        try {
          const page = await ctx.rpc('agent.history', { limit: 60, before });
          if (generation !== chatState.historyGeneration || ctx.isStale() || activeTurnId || rollbackPending) return;
          if (page.stale) {
            await refreshCloudChat(true);
            return;
          }
          const anchor = scrollAnchor();
          const existing = new Set(chatState.messages.map(row => row.id));
          const additions = (page.items || []).filter(row => row.id && !existing.has(row.id));
          chatState.messages = additions.concat(chatState.messages);
          chatState.nextBefore = page.nextBefore !== before ? page.nextBefore || null : null;
          rememberCheckpoints(page);
          paint(anchor);
        } catch {
          if (generation === chatState.historyGeneration && !ctx.isStale()) historyError = true;
        } finally {
          loadingOlder = false;
          if (!ctx.isStale()) paintOlderButton();
        }
      }
      scroll.addEventListener('scroll', () => {
        if (!historyError && scroll.scrollTop < 28 && scroll.scrollHeight > scroll.clientHeight) void loadOlder();
      }, { passive: true });
      scroll.addEventListener('click', event => {
        if (event.target.closest('[data-chat-history-older]')) void loadOlder();
      });

      // ---------- 粘贴 / 拖拽图片：压缩成 dataURL，只随本轮请求发给模型 ----------
      let pendingImages = [];
      function paintImages() {
        const box = container.querySelector('#chatImages');
        if (!box) return;
        box.innerHTML = pendingImages.map(({ data }, i) => `<div class="chat-image-item">
          <button type="button" class="chat-image-open" data-preview-img="${i}" aria-label="预览待发送图片 ${i + 1}">
            <img src="${UI.esc(data)}" alt="">
          </button>
          <button type="button" class="chat-image-remove" data-rm-img="${i}" aria-label="移除待发送图片 ${i + 1}" title="移除">×</button>
        </div>`).join('');
        box.querySelectorAll('[data-preview-img]').forEach((button) => button.addEventListener('click', () => {
          const attachment = pendingImages[Number(button.dataset.previewImg)];
          if (attachment) previewAttachment(attachment.file, button);
        }));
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
        compressImage(file, (data) => {
          if (ctx.isStale() || pendingImages.length >= 4) return;
          pendingImages.push({ file, data });
          paintImages();
          if (!document.querySelector('.chat-image-preview[open]')) input.focus();
        });
      }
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
      const noModel = cloudMode ? '未启用云端模型' : '离线指令模式';
      function paintBrainStatus(r) {
        const dot = container.querySelector('#brainDot');
        const box = container.querySelector('#brainStatus');
        if (!dot || !box) return;
        if (!configuredNow) {
          dot.className = 'brain-dot is-off'; dot.title = noModel; box.hidden = true; return;
        }
        if (cloudMode && r?.ok == null) {
          dot.className = 'brain-dot is-off'; dot.title = '连接尚未测试'; box.hidden = true; return;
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

      const brainMenu = profileOptions(profiles, brain, cloudMode);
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
          UI.toast('大脑已切换', v === '__offline__' ? noModel : brainSelect.label());
          const selected = profiles.list?.find(profile => profile.id === v);
          apiModel = configuredNow && (cloudMode || ['openai', 'claude', 'openrouter', 'deepseek'].includes(selected?.provider));
          balanceProfile = selected?.id || null;
          paintBalance(null, apiModel);
          paintMetrics(null, configuredNow ? 'model' : 'offline');
          void refreshBalance(true);
          refreshBrainStatus();
        } catch (err) {
          brainSelect.setValue(prev);
          UI.toast('切换失败', err.message, 'error');
        }
      }
      if (cloudMode) paintBrainStatus(brain);
      else setTimeout(() => refreshBrainStatus(), 0);
      function paintBalance(value, loading = false) {
        const bill = apiModel && value?.kind === 'billing' ? root.WBCore.ProviderBalance.billing[value.provider] : null;
        billingLink.hidden = !bill;
        if (bill) {
          billingLink.href = bill;
          billingLink.textContent = root.WBCore.ProviderBalance.labels[value.provider] + ' 费用与账单';
        }
        balanceEl.textContent = !apiModel || bill ? '' : loading ? '正在查询余额…' : formatBalance(value);
        balanceEl.title = value?.updatedAt ? '上次更新 ' + new Date(value.updatedAt).toLocaleString('zh-CN') : '';
        balanceRetry.hidden = !apiModel || (value?.state !== 'error' && value?.state !== 'stale');
      }
      async function refreshBalance(refresh = false, expectedProfile = balanceProfile) {
        if (expectedProfile !== balanceProfile) return;
        const request = ++balanceRequest;
        if (!apiModel) { paintBalance(null); return; }
        if (!balanceEl.textContent && billingLink.hidden) paintBalance(null, true);
        balanceRetry.disabled = true;
        try {
          const value = await ctx.rpc('agent.balance', { refresh, profileId: balanceProfile });
          if (request === balanceRequest && !ctx.isStale()) paintBalance(value);
        } catch {
          if (request === balanceRequest && !ctx.isStale()) {
            const previous = balanceEl.title ? balanceEl.textContent.replace(/ · 刷新失败$/, '') : '';
            balanceEl.textContent = previous ? previous + ' · 刷新失败' : 'API 余额查询失败';
            balanceRetry.hidden = false;
          }
        } finally { if (request === balanceRequest) balanceRetry.disabled = false; }
      }
      balanceRetry.addEventListener('click', () => { void refreshBalance(true); });
      billingLink.addEventListener('click', event => {
        if (root.WB.mode !== 'electron') return;
        event.preventDefault();
        root.WB.invokeLocal('open.external', billingLink.href).catch(() => UI.toast('无法打开账单', '', 'error'));
      });
      function paintMetrics(m, mode) {
        chatState.metrics = mode === 'model' ? m : null;
        metricsRow.hidden = !configuredNow;
        if (!configuredNow) statistics.close();
        statistics.paint(recordedMetrics, chatState.metrics, !!activeTurnId);
        compactButton.disabled = compacting || Boolean(activeTurnId);
      }
      compactButton.addEventListener('click', async () => {
        if (activeTurnId || compacting || ctx.isStale()) return;
        compacting = true;
        compactButton.disabled = true;
        compactButton.textContent = '压缩中…';
        try {
          const r = await ctx.rpc('agent.context.compact');
          if (ctx.isStale()) return;
          paintMetrics({ ...chatState.metrics, contextTokens: r.after, contextLimit: r.contextLimit, contextBreakdown: r.contextBreakdown,
            compaction: r.after < r.before ? { before: r.before, after: r.after } : null }, 'model');
          UI.toast(r.after < r.before ? '上下文已压缩' : '暂无可压缩的旧对话');
        } catch (error) { if (!ctx.isStale()) UI.toast('上下文压缩失败', error.message, 'error'); }
        finally { compacting = false; compactButton.disabled = false; compactButton.textContent = '立即压缩'; }
      });
      function paintOlderButton() {
        const button = scroll.querySelector('[data-chat-history-older]');
        if (!button) return;
        button.disabled = loadingOlder || Boolean(activeTurnId) || rollbackPending;
        button.textContent = loadingOlder ? '正在读取历史…' : historyError ? '读取失败，点击重试' : '加载更早的消息';
      }
      function paint(anchor = null) {
        if (ctx.isStale()) return;
        scroll.classList.toggle('is-restoring', !!anchor);
        const older = chatState.nextBefore
          ? '<div class="chat-history-more"><button type="button" class="btn btn-ghost" data-chat-history-older></button></div>' : '';
        scroll.innerHTML = older + chatState.messages.map((m, i) => messageHtml(m, i)).join('');
        paintOlderButton();
        if (anchor) {
          const row = [...scroll.querySelectorAll('[data-message-id]')].find(node => node.dataset.messageId === anchor.id);
          scroll.scrollTop = row ? scroll.scrollTop + row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset : anchor.top;
        } else scroll.scrollTop = scroll.scrollHeight;
        scroll.querySelectorAll('[data-confirm]').forEach((b) => b.addEventListener('click', () => doConfirm(Number(b.dataset.confirm))));
        scroll.querySelectorAll('[data-skill-task]').forEach(b => b.addEventListener('click', () => {
          void root.openSkillCandidate?.(ctx, b.dataset.skillTask);
        }));
        scroll.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => doCancel(Number(b.dataset.cancel))));
        scroll.querySelectorAll('[data-create-module]').forEach((b) => b.addEventListener('click', () => openCreateModule(ctx, chatState.lastUserText)));
        scroll.querySelectorAll('[data-rollback]').forEach((b) => b.addEventListener('click', () => doRollback(Number(b.dataset.rollback))));
        // 运行时再兜一层：即使外部样式表被缓存成旧版，所有气泡正文（含用户消息）都强制可选中。
        // inline !important 优先级最高，也不影响按钮/标签保持不可选。
        scroll.querySelectorAll('.chat-stream-text').forEach((s) => {
          s.style.setProperty('-webkit-user-select', 'text', 'important');
          s.style.setProperty('user-select', 'text', 'important');
          s.style.cursor = 'text';
        });
      }
      async function doConfirm(idx) {
        if (rollbackPending) return;
        const msg = chatState.messages[idx];
        if (!msg || !msg.preview || msg.confirming) return;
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
        msg.confirming = true;
        paint();
        try {
          const r = await ctx.rpc('agent.confirm', {
            token: p.token, payload: p.kind === 'mutate' ? payload : undefined, payloads,
          });
          msg.preview = null;
          msg.confirmed = r.ok ? r.reply : r.reply;
          chatState.messages.push({ role: 'assistant', content: r.reply, skillTaskId: r.skillTaskId,
            toolTrace: r.skillName ? [{ ok: r.ok, skillName: r.skillName }] : undefined });
          paint();
          UI.toast(r.ok ? '已执行' : '没能执行', r.reply.split('\n', 1)[0], r.ok ? 'ok' : 'error');
          if (r.ok && p.kind !== 'skill') {
            await root.WorkbenchShell.loadRegistry();
            ctx.refresh();
          }
        } catch (err) { UI.toast('执行失败', err.message, 'error'); }
        finally { msg.confirming = false; if (msg.preview && !ctx.isStale()) paint(); }
      }
      async function doCancel(idx) {
        const msg = chatState.messages[idx];
        if (!msg || !msg.preview || msg.confirming) return;
        try { await ctx.rpc('agent.cancel', { token: msg.preview.token }); } catch { /* noop */ }
        msg.preview = null;
        msg.confirmed = '已取消，未对数据做任何改动';
        paint();
      }
      async function doRollback(idx) {
        const msg = chatState.messages[idx];
        const ck = msg && chatState.ckpts[msg.id];
        if (!ck || activeTurnId || rollbackPending) return;
        rollbackPending = true;
        try {
          const yes = await UI.confirm('回撤到这条消息之前？',
            '工作台数据将恢复到发送这条消息之前。这条消息会回到输入框，它和之后的消息会从对话中移除。',
            { eyebrow: '对话回撤', danger: true, yes: '回撤' });
          if (!yes || ctx.isStale()) return;
          const r = await ctx.rpc('agent.rollbackTo', { id: ck });
          chatState.historyGeneration++;
          const cut = chatState.messages?.findIndex((item) => item.id === r.messageId) ?? -1;
          if (cut >= 0) chatState.messages.splice(cut);
          if (!chatState.messages.length) chatState.nextBefore = null;
          for (const id of r.removedMessageIds) {
            delete chatState.ckpts[id];
            recordedMetrics.delete(id);
          }
          chatState.lastUserText = chatState.messages?.findLast((item) => item.role === 'user')?.content || '';
          chatState.rewindDraft = r.draft;
          const api = liveApi || { paint, paintMetrics, restoreRewindDraft };
          api.paint();
          api.paintMetrics(null, 'offline');
          api.restoreRewindDraft();
          UI.toast('已回撤', '原消息已回到输入框', 'ok');
          ctx.refresh();
        } catch (err) { UI.toast('回撤失败', err.message, 'error'); }
        finally { rollbackPending = false; if (!ctx.isStale()) paintOlderButton(); }
      }
      async function send(text) {
        const value = (text || '').trim();
        const attachments = pendingImages.slice();
        const images = attachments.map(({ data }) => data);
        if ((!value && !images.length) || ctx.isStale() || activeTurnId || rollbackPending || compacting) return;
        chatState.lastUserText = value;
        const usedBalanceProfile = balanceProfile;
        const turnId = 't' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        chatState.messages.push({ role: 'user', content: value || '[图片]', images });
        const userIdx = chatState.messages.length - 1;
        // 先放一个带光标的占位气泡；SSE 增量直接写进它，结束后用最终 reply 整体替换
        chatState.messages.push({ role: 'assistant', content: '…', streaming: true, turnId });
        activeTurnId = turnId;
        paintMetrics(null, 'model');
        input.value = '';
        chatState.draft = '';
        fitInput();
        pendingImages = [];
        paintImages();
        paint();
        ctx.setBusy(true);
        try {
          const r = await ctx.rpc('agent.chat', {
            message: value, images, stream: true, turnId,
            // 历史只带文本且排除占位气泡，避免把大 base64 反复塞进每一轮请求
            history: chatState.messages.slice(0, userIdx).filter((m) => !m.streaming).slice(-10)
              .map((m) => ({ role: m.role, content: m.content })),
          });
          if (activeTurnId !== turnId) return;
          // 回合期间 shell 可能因 change 事件重挂载本页：完成回调必须画到「当前」容器，
          // 否则结果只写进历史、界面却停在占位气泡（重启才看见）。
          const um = chatState.messages[userIdx];
          if (um && r.userMsgId) um.id = r.userMsgId;
          if (r.mode === 'model' && r.metrics) recordedMetrics.set(r.userMsgId || turnId, r.metrics);
          if (r.ckptId && r.userMsgId) chatState.ckpts[r.userMsgId] = r.ckptId;
          const api = liveApi || { finishTurn, paint, paintMetrics, paintBrainStatus, ctx };
          api.finishTurn(turnId, {
            id: r.replyMsgId, role: 'assistant', content: r.reply, citations: r.citations,
            preview: r.preview, suggestCreate: r.suggestCreate,
            toolTrace: r.toolTrace, mode: r.mode, toolWarning: r.toolWarning, notice: r.notice,
            autoApplied: r.autoApplied,
          });
          if (r.fallback) {
            // 只有网络级失败才打红点；超窗/服务端拒绝说明模型其实连通，不能误报「连接失败」
            const connected = r.fallback.code === 'LLM_CONTEXT_OVERFLOW' || !!r.fallback.status;
            if (!connected) {
              api.paintBrainStatus({ ok: false, error: r.fallback.reason });
              api.ctx.rpc('agent.testBrain')
                .then((s) => { if (!api.ctx.isStale()) api.paintBrainStatus(s); })
                .catch(() => { /* 复探失败保持红点 */ });
            }
          }
          if (r.identityUpdated) {
            chatState.identity = r.identityUpdated;
            if (root.WorkbenchShell && root.WorkbenchShell.setIdentity) root.WorkbenchShell.setIdentity(r.identityUpdated);
            UI.toast('助理已改名', `以后叫「${r.identityUpdated.name}」`);
          }
          api.paintMetrics(r.metrics, r.mode);
          if (r.mode === 'model' && !r.fallback) void (api.refreshBalance || refreshBalance)(true, usedBalanceProfile);
        } catch (err) {
          if (activeTurnId !== turnId) return;
          const api = liveApi || { finishTurn, paint, paintMetrics, ctx };
          if (root.WB.isCloud && !ctx.isStale()) {
            activeTurnId = null;
            chatState.messages.splice(userIdx, 2);
            if (!input.value) {
              input.value = value;
              chatState.draft = value;
            }
            fitInput();
            if (!pendingImages.length) pendingImages = attachments;
            paintImages();
            UI.toast('未完成发送', err.message, 'error');
          } else api.finishTurn(turnId, { role: 'assistant', content: `刚才没接上：${err.message}。可以再说一次。` });
          api.paintMetrics(null, 'offline');
        }
        (liveApi || { ctx }).ctx.setBusy(false);
        (liveApi || { paint }).paint();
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
      sendButton.addEventListener('click', () => send(input.value));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
      });
      liveApi = { finishTurn, paint, paintMetrics, paintBrainStatus, refreshBalance, restoreRewindDraft, closeStats: statistics.close, ctx };
      void refreshBalance();
      sendButton.disabled = false;
      imageBtn.disabled = false;
      paint();
      restoreRewindDraft();
    },
  };

  // 供「设置」页复用：模型配置弹窗，以及清空对话后重置内存会话
  root.openModelConfig = openModelConfig;
  root.resetAgentChat = () => {
    liveApi?.closeStats();
    recordedMetrics.clear();
    chatState.messages = null;
    chatState.nextBefore = null;
    chatState.historyGeneration++;
    chatState.ckpts = {};
    chatState.draft = '';
    chatState.rewindDraft = null;
    chatState.metrics = null;
    activeTurnId = null;
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
