'use strict';
/* 模块管理 · 生命周期（启用/停用/卸载/升级）、权限控制、自然语言新建模块 */
;(function (root) {
  const UI = root.UI, U = root.WBCore.Util;
  const TYPES = ['text', 'textarea', 'number', 'enum', 'tags', 'url', 'date', 'datetime', 'boolean'];

  async function reload(ctx) {
    await root.WorkbenchShell.loadRegistry();
    ctx.refresh();
  }

  function permHtml(m) {
    const p = m.permissions || {};
    const items = [['read', '读取'], ['write', '写入'], ['agentWrite', 'Agent 受限写'], ['admin', '管理']];
    return `<div class="perm-row">${items.map(([k, label]) => `<label><input type="checkbox" data-perm="${k}" data-mid="${UI.esc(m.metadata.id)}" ${p[k] ? 'checked' : ''}> ${label}</label>`).join('')}</div>`;
  }

  function cardHtml(m) {
    const meta = m.metadata, off = m.state !== 'enabled';
    return `<div class="mgr-card ${off ? 'is-disabled' : ''}">
      <div class="mgr-top">
        <span class="mod-icon" style="color:${off ? 'var(--text-3)' : 'var(--accent)'}">${UI.icon(meta.icon || 'grid', 20)}</span>
        <div style="flex:1;min-width:0"><h3>${UI.esc(meta.name)} <span class="mod-state ${off ? 'is-off' : ''}" style="display:inline-block;margin-left:4px"></span></h3>
          <p>${UI.esc(meta.description)}</p></div>
      </div>
      <div class="mgr-meta">
        <span class="tag ${off ? '' : 'is-ok'}">${off ? '已停用' : '已启用'}</span>
        <span class="tag">v${UI.esc(m.version || meta.version)}</span>
        <span class="tag">${m.custom ? '自定义模块' : '内置模块'}</span>
        <span class="tag">${m.count === null || m.count === undefined ? '外部数据源' : `${m.count} 条数据`}</span>
        ${meta.defaultView ? '<span class="tag is-accent">默认首页</span>' : ''}
      </div>
      <div class="mgr-caps">${(m.capabilities || []).slice(0, 8).map((c) => `<span class="tag">${UI.esc(c)}</span>`).join('')}</div>
      ${permHtml(m)}
      <div class="mgr-actions">
        <button class="mini-btn wide" data-act="toggle" data-mid="${UI.esc(meta.id)}">${off ? '启用' : '停用'}</button>
        <button class="mini-btn wide" data-act="upgrade" data-mid="${UI.esc(meta.id)}">升级</button>
        <button class="mini-btn wide" data-act="schema" data-mid="${UI.esc(meta.id)}">查看接口</button>
        ${m.custom ? `<button class="mini-btn wide" data-act="edit" data-mid="${UI.esc(meta.id)}">修改</button>
          <button class="mini-btn wide danger" data-act="uninstall" data-mid="${UI.esc(meta.id)}">卸载</button>` : '<span class="hint" style="align-self:center">内置模块不可卸载</span>'}
      </div>
    </div>`;
  }

  root.ModuleViews.manager = {
    async render(container, ctx) {
      const reg = ctx.registry;
      const mods = reg.modules || [];
      const errorCodes = Object.keys(reg.errors || {});
      container.innerHTML = `
        <div class="stat-grid">
          <div class="stat-card"><span class="lbl">已注册模块</span><b class="val is-accent">${reg.total}</b><span class="sub">注册中心统一管理</span></div>
          <div class="stat-card"><span class="lbl">已启用</span><b class="val is-income">${reg.enabled}</b><span class="sub">侧边栏可见</span></div>
          <div class="stat-card"><span class="lbl">自定义模块</span><b class="val">${mods.filter((m) => m.custom).length}</b><span class="sub">由对话 / 管理页生成</span></div>
          <div class="stat-card"><span class="lbl">统一错误码</span><b class="val">${errorCodes.length}</b><span class="sub">全部接口共用</span></div>
        </div>
        <div class="panel" style="margin-bottom:var(--s5)">
          <div class="panel-head"><h2>示例数据</h2><span class="hint">默认关闭，工作台保持空白，由你自己录入真实数据</span></div>
          <div class="panel-body" style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12.5px">
            <label style="display:inline-flex;align-items:center;gap:7px;cursor:pointer;white-space:nowrap">
              <input type="checkbox" id="seedSwitch" ${reg.settings && reg.settings.seedSamples ? 'checked' : ''} style="width:16px;height:16px;accent-color:var(--accent)">
              <b>新模块自动加载示例数据</b>
            </label>
            <span class="hint" style="margin:0;flex:1;min-width:220px">关闭时新建模块也是空的。想看效果可手动加载，之后用模块页的「清空示例」删除；你自己录入的数据不会被覆盖。</span>
            <button class="btn btn-outline" id="seedAllBtn">${UI.icon('plus', 14)} 为所有模块加载示例</button>
          </div>
        </div>
        <div class="section-title"><h2>已注册模块</h2><span class="hint">停用后数据保留但不再出现在侧边栏；卸载仅对自定义模块开放</span></div>
        <div class="mgr-grid" id="mgrGrid">${mods.map(cardHtml).join('')}</div>
        <div class="panel" style="margin-top:var(--s5)">
          <div class="panel-head"><h2>统一调用接口规范</h2><span class="hint">所有模块（含动态生成）实现同一契约</span></div>
          <div class="panel-body" style="font-size:12.5px;line-height:1.9;color:var(--text-2)">
            <div><code style="font-family:var(--font-mono);color:var(--accent)">metadata</code> — 模块名称、描述、版本、能力列表</div>
            <div><code style="font-family:var(--font-mono);color:var(--accent)">query(params)</code> — 按条件查询，返回结构化 JSON</div>
            <div><code style="font-family:var(--font-mono);color:var(--accent)">mutate(action, payload)</code> — 新增 / 修改 / 删除 / 导入，返回操作结果</div>
            <div><code style="font-family:var(--font-mono);color:var(--accent)">schema</code> — 字段定义，供 Agent 自动理解与校验</div>
            <div style="margin-top:8px">统一返回：<code style="font-family:var(--font-mono)">{ success, data, error }</code>；统一错误码：${errorCodes.slice(0, 10).map((c) => `<span class="tag" style="margin:2px">${UI.esc(c)}</span>`).join('')} …</div>
            <div class="hint" style="margin-top:8px">Agent 的只读查询与受限写操作全部经过统一数据访问层；写操作先在对话里展示变更预览，确认后才落到模块数据。</div>
          </div>
        </div>`;

      ctx.setActions(`<button class="btn btn-primary" id="mgrCreate">${UI.icon('plus', 14)} 用一句话新建模块</button>`, (box) => {
        box.querySelector('#mgrCreate').addEventListener('click', createFlow);
      });

      const seedSwitch = container.querySelector('#seedSwitch');
      seedSwitch.addEventListener('change', async () => {
        try {
          await ctx.rpc('registry.seedSamples', { enabled: seedSwitch.checked });
          UI.toast('设置已保存', seedSwitch.checked ? '新模块会自动加载示例数据' : '工作台保持空白，由你自己录入');
          await reload(ctx);
        } catch (err) { seedSwitch.checked = !seedSwitch.checked; UI.toast('保存失败', err.message, 'error'); }
      });
      container.querySelector('#seedAllBtn').addEventListener('click', async () => {
        const yes = await UI.confirm('加载示例数据？', '会为每个模块追加几条带「示例」标记的记录，之后可随时清空；你自己录入的数据不会被覆盖。', { yes: '加载' });
        if (!yes) return;
        let n = 0;
        for (const m of mods) {
          if (m.external) continue;
          try { const r = await ctx.rpc('module.seedSamples', { moduleId: m.metadata.id, force: true }); if (r && r.seeded) n += r.seeded; } catch { /* 单个失败不中断 */ }
        }
        UI.toast('已加载', `共追加 ${n} 条示例记录`);
        await reload(ctx);
      });

      async function createFlow() {
        const text = await new Promise((resolve) => {
          const m = UI.modal({
            eyebrow: '模块扩展', title: '用一句话创建新模块',
            subtitle: '助理会解析模块名、核心字段与数据类型，生成 schema 与统一接口骨架，注册后自动生成列表 + 表单 + 筛选界面。',
            body: `<div class="field"><label class="field-label" for="mgrNewText">描述你想记录什么</label>
              <input class="input" id="mgrNewText" placeholder="例如：我想记录待办事项">
              <div class="hint">也可以直接列出字段：「新建一个读书记录模块，包含书名、作者、评分」。</div></div>`,
            footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>解析并预览</button></div>`,
            onClose: () => resolve(null),
          });
          m.foot.querySelector('[data-no]').addEventListener('click', () => { UI.closeModal(); resolve(null); });
          m.foot.querySelector('[data-yes]').addEventListener('click', () => { const v = m.body.querySelector('#mgrNewText').value.trim(); UI.closeModal(); resolve(v || null); });
          setTimeout(() => m.body.querySelector('#mgrNewText').focus(), 30);
        });
        if (!text) return;
        try {
          const pv = await ctx.rpc('module.previewGenerate', { text });
          const fields = (pv.fields || []).map((f) => `<span class="tag">${UI.esc(f.label)} · ${UI.esc(f.type)}</span>`).join(' ');
          const yes = await UI.confirm(`确认创建「${UI.esc(pv.name)}」？`,
            `<div style="line-height:1.8">${UI.esc(pv.explanation)}</div><div class="tag-row" style="margin-top:10px">${fields}</div>`,
            { eyebrow: '变更预览', yes: '创建并注册', subtitle: '确认后才会写入注册中心，侧边栏立即出现入口。' });
          if (!yes) return;
          const r = await ctx.rpc('module.generate', { text });
          UI.toast('模块已创建', `${r.definition.metadata.name} 已具备查询与操作能力`);
          await reload(ctx);
        } catch (err) { UI.toast('创建失败', err.message, 'error'); }
      }

      async function showSchema(m) {
        const rows = (m.schema.fields || []).map((f) => `<tr><td>${UI.esc(f.label)}</td><td><code>${UI.esc(f.key)}</code></td><td>${UI.esc(f.type)}</td><td>${f.required ? '必填' : '—'}</td></tr>`).join('');
        UI.modal({
          eyebrow: '统一接口', title: `${m.metadata.name} · 接口与 schema`, wide: true,
          subtitle: `id: ${m.metadata.id} · version ${m.version || m.metadata.version} · ${m.state === 'enabled' ? '已启用' : '已停用'}`,
          body: `<div class="hint" style="margin-bottom:12px">query(params) / mutate(action, payload) / schema / metadata — 统一返回 { success, data, error }</div>
            <table class="data-table"><thead><tr><th>字段</th><th>key</th><th>类型</th><th>约束</th></tr></thead><tbody>${rows}</tbody></table>
            <div class="section-title"><h2>能力列表</h2></div><div class="mgr-caps">${(m.capabilities || []).map((c) => `<span class="tag is-info">${UI.esc(c)}</span>`).join('')}</div>`,
          footer: `<span></span><div class="foot-right"><button class="btn btn-outline" data-close>关闭</button></div>`,
        });
      }

      async function editModule(m) {
        const fields = U.clone(m.schema.fields || []);
        const mdl = UI.modal({
          eyebrow: '修改自定义模块', title: `修改「${m.metadata.name}」`, wide: true,
          subtitle: '可调整名称、说明与字段；升级会自动递增版本号，已有数据保持不变。',
          body: `<div class="field"><label class="field-label">模块名称</label><input class="input" id="edName" value="${UI.esc(m.metadata.name)}"></div>
            <div class="field"><label class="field-label">说明</label><input class="input" id="edDesc" value="${UI.esc(m.metadata.description)}"></div>
            <div class="section-title"><h2>字段定义</h2><button class="mini-btn wide" id="edAdd">+ 添加字段</button></div>
            <div class="schema-editor" id="edFields"></div>`,
          footer: `<span class="hint" style="margin:0">当前 v${UI.esc(m.version)}</span><div class="foot-right"><button class="btn btn-outline" data-no>取消</button><button class="btn btn-primary" data-yes>保存并升级</button></div>`,
        });
        const box = mdl.body.querySelector('#edFields');
        function paint() {
          box.innerHTML = fields.map((f, i) => `<div class="schema-row" data-i="${i}">
            <input class="input" data-k="label" value="${UI.esc(f.label)}" placeholder="字段名">
            <input class="input" data-k="key" value="${UI.esc(f.key)}" placeholder="key">
            <select class="select" data-k="type">${TYPES.map((t) => `<option value="${t}" ${t === f.type ? 'selected' : ''}>${t}</option>`).join('')}</select>
            <button class="mini-btn danger" data-rm="${i}" title="删除">${UI.icon('trash')}</button>
          </div>`).join('');
          box.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => { fields.splice(Number(b.dataset.rm), 1); paint(); }));
          box.querySelectorAll('[data-k]').forEach((el) => el.addEventListener('change', () => { fields[Number(el.closest('.schema-row').dataset.i)][el.dataset.k] = el.value; }));
        }
        paint();
        mdl.body.querySelector('#edAdd').addEventListener('click', () => { fields.push({ key: 'field' + (fields.length + 1), label: '新字段', type: 'text', required: false, options: [] }); paint(); });
        mdl.foot.querySelector('[data-no]').addEventListener('click', UI.closeModal);
        mdl.foot.querySelector('[data-yes]').addEventListener('click', async () => {
          const patch = {
            name: mdl.body.querySelector('#edName').value.trim(),
            description: mdl.body.querySelector('#edDesc').value.trim(),
            fields: fields.map((f) => ({ key: U.str(f.key), label: U.str(f.label), type: f.type, required: !!f.required, autoNow: !!f.autoNow, options: f.options || [] })),
          };
          UI.closeModal();
          try {
            const r = await ctx.rpc('module.modify', { moduleId: m.metadata.id, patch });
            UI.toast('已升级', `${m.metadata.name} → v${r.version}`);
            await reload(ctx);
          } catch (err) { UI.toast('修改失败', err.message, 'error'); }
        });
      }

      container.querySelectorAll('[data-perm]').forEach((cb) => cb.addEventListener('change', async () => {
        const id = cb.dataset.mid;
        const patch = { [cb.dataset.perm]: cb.checked };
        try { await ctx.rpc('module.permissions', { moduleId: id, permissions: patch }); UI.toast('权限已更新'); await reload(ctx); }
        catch (err) { cb.checked = !cb.checked; UI.toast('更新失败', err.message, 'error'); }
      }));

      container.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
        const id = b.dataset.mid, act = b.dataset.act;
        const m = mods.find((x) => x.metadata.id === id);
        if (!m) return;
        try {
          if (act === 'toggle') {
            const r = await ctx.rpc(m.state === 'enabled' ? 'module.disable' : 'module.enable', { moduleId: id });
            UI.toast(r.state === 'enabled' ? '已启用' : '已停用', m.metadata.name);
            await reload(ctx);
          } else if (act === 'upgrade') {
            const r = await ctx.rpc('module.upgrade', { moduleId: id });
            UI.toast(r.message || '已升级', r.message ? m.metadata.name : `${m.metadata.name} → v${r.version}`);
            await reload(ctx);
          } else if (act === 'schema') showSchema(m);
          else if (act === 'edit') editModule(m);
          else if (act === 'uninstall') {
            const yes = await UI.confirm('卸载这个模块？', `将移除「<strong>${UI.esc(m.metadata.name)}</strong>」的注册记录与界面入口。`, {
              danger: true, yes: '卸载', warn: '默认保留该模块的数据，重新注册同名模块后仍可读取。',
            });
            if (!yes) return;
            const purge = false;
            await ctx.rpc('module.uninstall', { moduleId: id, purge });
            UI.toast('已卸载', '模块数据已保留，可重新注册同名模块');
            await reload(ctx);
          }
        } catch (err) { UI.toast('操作失败', err.message, 'error'); }
      }));
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
