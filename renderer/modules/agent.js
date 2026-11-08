'use strict';
/* ============================================================
 * 个人 Agent 主控 · 默认首页
 * 对话 / 模型接入配置 / 写操作变更预览与确认 / 未匹配时引导创建模块
 * ============================================================ */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const chatState = { messages: null, lastUserText: '' };

  function chip(label, fn) { return `<button type="button" data-chip="${UI.esc(label)}">${UI.esc(label)}</button>`; }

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
    let extra = '';
    if (msg.preview) {
      const p = msg.preview;
      extra = `<div class="preview-card" data-preview="${idx}">
        <h4>${UI.icon('shield', 13)} 变更预览 · 需你确认</h4>
        <p>${UI.esc(p.summary)}${p.explain ? ` ｜ ${UI.esc(p.explain)}` : ''}</p>
        ${(p.warnings || []).length ? `<div class="preview-warn">${p.warnings.map((w) => UI.esc(w)).join('<br>')}</div>` : ''}
        <div class="preview-fields">${(p.changes || []).map((c, i) => previewField(c, i)).join('')}</div>
        <div class="preview-actions">
          <button class="btn btn-primary" data-confirm="${idx}">确认执行</button>
          <button class="btn btn-outline" data-cancel="${idx}">取消</button>
        </div>
      </div>`;
    } else if (msg.confirmed) {
      extra = `<div class="chat-cite"><span class="tag is-ok">${UI.esc(msg.confirmed)}</span></div>`;
    }
    if (msg.suggestCreate) extra += `<div class="chat-cite"><button class="btn btn-outline" data-create-module="1" style="margin-top:6px">${UI.icon('plus', 13)} 创建新模块</button></div>`;
    return `<div class="chat-msg ${isUser ? 'is-user' : ''}">
      <div class="chat-avatar">${isUser ? '我' : 'AI'}</div>
      <div class="chat-bubble">${UI.esc(msg.content)}${cite}${extra}</div>
    </div>`;
  }

  async function openCreateModule(ctx, defaultText) {
    const text = await new Promise((resolve) => {
      const m = UI.modal({
        eyebrow: '模块扩展', title: '用一句话创建新模块',
        subtitle: '描述你想记录什么，助理会解析字段、生成 schema 与统一接口，并自动出现在侧边栏。',
        body: `<div class="field"><label class="field-label" for="newModText">模块描述</label>
          <input class="input" id="newModText" value="${UI.esc(defaultText || '')}" placeholder="例如：我想记录待办事项">
          <div class="hint">也可以写清楚字段，例如「新建一个读书记录模块，包含书名、作者、评分」。</div></div>`,
        footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>解析并预览</button></div>`,
        onClose: () => resolve(null),
      });
      m.foot.querySelector('[data-no]').addEventListener('click', () => { UI.closeModal(); resolve(null); });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        const v = m.body.querySelector('#newModText').value.trim();
        UI.closeModal();
        resolve(v || null);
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
    const providers = (cfg.providers || []).map((p) => `<option value="${UI.esc(p.value)}" ${p.value === c.provider ? 'selected' : ''}>${UI.esc(p.label)}</option>`).join('');
    return new Promise((resolve) => {
      const m = UI.modal({
        eyebrow: 'Agent 设置', title: '模型接入方式', wide: true,
        subtitle: '可接外部 API 或本地模型；留空 / 调用失败时自动使用内置离线意图引擎，工作台功能不受影响。',
        body: `
          <div class="field"><label class="field-label">接入方式</label><select class="select" id="cfg_provider">${providers}</select></div>
          <div class="field-row">
            <div class="field"><label class="field-label">外部 API baseUrl</label><input class="input" id="cfg_baseUrl" value="${UI.esc(c.baseUrl)}" placeholder="https://api.openai.com/v1"></div>
            <div class="field"><label class="field-label">本地服务地址</label><input class="input" id="cfg_serviceUrl" value="${UI.esc(c.serviceUrl)}" placeholder="http://127.0.0.1:11434"></div>
          </div>
          <div class="field-row">
            <div class="field"><label class="field-label">API Key</label><input class="input" type="password" id="cfg_apiKey" value="${UI.esc(c.apiKey)}" placeholder="留空则使用离线引擎"></div>
            <div class="field"><label class="field-label">模型名</label><input class="input" id="cfg_model" value="${UI.esc(c.model)}" placeholder="gpt-4o-mini / qwen2.5"></div>
          </div>
          <div class="field"><label class="field-label">本地模型路径（可选，Ollama / llama.cpp / LM Studio 通常只需填上面的服务地址）</label><input class="input" id="cfg_localModelPath" value="${UI.esc(c.localModelPath)}" placeholder="D:\\models\\qwen2.5.gguf"></div>
          <div class="field-row">
            <div class="field"><label class="field-label">temperature</label><input class="input" type="number" step="0.1" min="0" max="2" id="cfg_temperature" value="${UI.esc(c.temperature)}"></div>
            <div class="field"><label class="field-label">maxTokens</label><input class="input" type="number" min="1" id="cfg_maxTokens" value="${UI.esc(c.maxTokens)}"></div>
          </div>
          <div class="inspect-note">${UI.icon('info', 15)} <span>桌面版由主进程发起请求，密钥不进入页面；浏览器 Demo 模式直连可能受 CORS 限制，失败会自动回退离线引擎。</span></div>`,
        footer: `<span class="hint" style="margin:0">当前：${UI.esc(cfg.describe.providerLabel)}</span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>保存配置</button></div>`,
        onClose: () => resolve(null),
      });
      m.foot.querySelector('[data-no]').addEventListener('click', () => { UI.closeModal(); resolve(null); });
      m.foot.querySelector('[data-yes]').addEventListener('click', () => {
        const val = (id) => m.body.querySelector('#' + id).value;
        const config = {
          provider: val('cfg_provider'), baseUrl: val('cfg_baseUrl'), serviceUrl: val('cfg_serviceUrl'),
          apiKey: val('cfg_apiKey'), model: val('cfg_model'), localModelPath: val('cfg_localModelPath'),
          temperature: Number(val('cfg_temperature')), maxTokens: Number(val('cfg_maxTokens')),
        };
        UI.closeModal();
        resolve(config);
      });
    });
  }

  root.ModuleViews.agent = {
    async render(container, ctx) {
      let cfg, hist;
      try {
        [cfg, hist] = await Promise.all([ctx.rpc('agent.config'), ctx.rpc('agent.history', { limit: 60 })]);
      } catch (err) { container.innerHTML = UI.empty('助理没能启动', err.message); return; }
      if (ctx.isStale()) return;
      if (!chatState.messages) chatState.messages = (hist.items || []).map((m) => ({ role: m.role, content: m.content }));
      if (!chatState.messages.length) {
        chatState.messages.push({ role: 'assistant', content: '你好，我是你的私人助理。工作台里的网站导航、记账、生活琐事我都能查、能记，直接像平时说话一样问我就行。' });
      }

      const now = Date.now(), from = U.startOfDay(now), to = now + 86400000;
      let overview = { ledger: null, life: null, navigation: null };
      try {
        const [l, f, n] = await Promise.all([
          ctx.rpc('module.query', { moduleId: 'ledger', params: { from, to, aggregate: 'sum', limit: 1 } }).catch(() => null),
          ctx.rpc('module.query', { moduleId: 'life', params: { from, to, limit: 1 } }).catch(() => null),
          ctx.rpc('module.query', { moduleId: 'navigation', params: { limit: 1 } }).catch(() => null),
        ]);
        overview = { ledger: l, life: f, navigation: n };
      } catch { /* 概览失败不阻塞对话 */ }
      if (ctx.isStale()) return;

      const expense = overview.ledger && overview.ledger.items ? overview.ledger.items.filter((x) => x.type === 'expense').reduce((s, x) => s + U.num(x.amount), 0) : 0;
      const income = overview.ledger && overview.ledger.items ? overview.ledger.items.filter((x) => x.type === 'income').reduce((s, x) => s + U.num(x.amount), 0) : 0;
      const lifeCount = overview.life ? overview.life.total : 0;
      const todo = [];
      if (!overview.ledger || !overview.ledger.total) todo.push({ text: '今天还没有记账', go: 'ledger' });
      if (!lifeCount) todo.push({ text: '今天还没记录琐事', go: 'life' });

      container.innerHTML = `
        <div class="chat-wrap">
          <div class="agent-status">
            <span class="dot"></span><span>私人秘书助理</span><span class="sep">|</span>
            <span>${UI.esc(cfg.describe.providerLabel)}</span><span class="sep">|</span>
            <span>已接入 ${ctx.registry.enabled} 个模块</span><span class="sep">|</span>
            <span>写操作需确认</span>
          </div>
          <div class="today-strip">
            <div class="today-card"><b class="is-expense">${UI.esc(U.fmtMoney(expense))}</b><span>今日支出</span></div>
            <div class="today-card"><b class="is-income">${UI.esc(U.fmtMoney(income))}</b><span>今日收入</span></div>
            <div class="today-card"><b>${lifeCount}</b><span>今日琐事</span></div>
            <div class="today-card"><b>${overview.navigation ? overview.navigation.total : 0}</b><span>导航网址</span></div>
          </div>
          ${todo.length ? `<div class="panel" style="margin-bottom:var(--s3);padding:10px var(--s3);display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="eyebrow" style="color:var(--err)">今天要处理</span>
            ${todo.map((t) => `<span style="font-size:12px;color:var(--err)">${UI.esc(t.text)}</span><button class="mini-btn wide" data-todo="${UI.esc(t.go)}">去处理</button>`).join('')}
          </div>` : ''}
          <div class="chat-scroll" id="chatScroll"></div>
          <div class="chat-compose">
            <textarea id="chatInput" rows="1" placeholder="像平时说话一样问，例如：昨天花了多少钱？" aria-label="对话输入"></textarea>
            <button class="btn btn-primary chat-send" id="chatSend">${UI.icon('send', 15)} 发送</button>
          </div>
          <div class="chat-chips" id="chatChips">
            ${['今天做了什么', '昨天花了多少钱？', '昨天去了哪里？', '有哪些网站？', '记一笔午饭 35 元', '把 MDN 收入导航', '记一下今天去爬山']
              .map((x) => chip(x)).join('')}
          </div>
        </div>`;

      ctx.setActions(`
        <button class="btn btn-outline" id="agentNewModule">${UI.icon('plus', 14)} 新建模块</button>
        <button class="btn btn-outline" id="agentClearSamples">清空示例</button>
        <button class="btn btn-primary" id="agentConfig">${UI.icon('settings', 14)} 模型设置</button>`, (box) => {
        box.querySelector('#agentConfig').addEventListener('click', async () => {
          try {
            const config = await openModelConfig(ctx, cfg);
            if (!config) return;
            cfg = await ctx.rpc('agent.config.set', { config });
            UI.toast('配置已保存', cfg.describe.providerLabel);
          } catch (err) { UI.toast('保存失败', err.message, 'error'); }
        });
        box.querySelector('#agentNewModule').addEventListener('click', () => openCreateModule(ctx, ''));
        box.querySelector('#agentClearSamples').addEventListener('click', async () => {
          const yes = await UI.confirm('清空示例数据？', '只会删除带示例标记的记录，你自己添加的数据不受影响。', { danger: true, yes: '清空示例' });
          if (!yes) return;
          try {
            await ctx.rpc('module.clearSamples', { moduleId: 'agent' });
            chatState.messages = null;
            UI.toast('示例已清空');
            ctx.refresh();
          } catch (err) { UI.toast('清空失败', err.message, 'error'); }
        });
      });

      const scroll = container.querySelector('#chatScroll');
      const input = container.querySelector('#chatInput');
      function paint() {
        if (ctx.isStale()) return;
        scroll.innerHTML = chatState.messages.map((m, i) => messageHtml(m, i)).join('');
        scroll.scrollTop = scroll.scrollHeight;
        scroll.querySelectorAll('[data-confirm]').forEach((b) => b.addEventListener('click', () => doConfirm(Number(b.dataset.confirm))));
        scroll.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => doCancel(Number(b.dataset.cancel))));
        scroll.querySelectorAll('[data-create-module]').forEach((b) => b.addEventListener('click', () => openCreateModule(ctx, chatState.lastUserText)));
      }
      async function doConfirm(idx) {
        const msg = chatState.messages[idx];
        if (!msg || !msg.preview) return;
        const p = msg.preview;
        const card = scroll.querySelector(`[data-preview="${idx}"]`);
        const payload = {};
        (p.changes || []).forEach((c, i) => {
          if (c.readonly) return;
          const el = card && card.querySelector(`[data-pf="${i}"]`);
          if (!el) return;
          if (c.type === 'datetime' || c.type === 'date') payload[c.key] = el.value ? new Date(el.value).getTime() : Date.now();
          else if (c.type === 'tags') payload[c.key] = U.splitTags(el.value);
          else payload[c.key] = el.value;
        });
        try {
          const r = await ctx.rpc('agent.confirm', { token: p.token, payload: p.kind === 'mutate' ? payload : undefined });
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
        if (!value || ctx.isStale()) return;
        chatState.lastUserText = value;
        chatState.messages.push({ role: 'user', content: value });
        input.value = '';
        paint();
        ctx.setBusy(true);
        try {
          const r = await ctx.rpc('agent.chat', { message: value, history: chatState.messages.slice(-10).map((m) => ({ role: m.role, content: m.content })) });
          chatState.messages.push({
            role: 'assistant', content: r.reply, citations: r.citations,
            preview: r.preview, suggestCreate: r.suggestCreate,
          });
        } catch (err) {
          chatState.messages.push({ role: 'assistant', content: `刚才没接上：${err.message}。可以再说一次。` });
        }
        ctx.setBusy(false);
        paint();
      }
      container.querySelector('#chatSend').addEventListener('click', () => send(input.value));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
      });
      container.querySelectorAll('[data-todo]').forEach((b) => b.addEventListener('click', () => ctx.go(b.dataset.todo)));
      container.querySelectorAll('#chatChips [data-chip]').forEach((b) => b.addEventListener('click', () => send(b.dataset.chip)));
      paint();
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
