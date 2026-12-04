'use strict';

;(function (root) {
  const UI = root.UI;
  const runtimeLabel = key => key === 'python' ? 'Python' : 'Node.js';
  const originLabel = { folder: '本地文件夹', zip: 'ZIP', github: 'GitHub' };

  function githubURL() {
    return new Promise(resolve => {
      let submitted = false;
      const modal = UI.modal({
        title: '从 GitHub 安装 Skill',
        body: '<label class="field">公开仓库或目录网址<input class="input" data-url type="url" placeholder="https://github.com/用户/仓库/tree/main/skills/名称"></label>',
        footer: '<button class="btn btn-outline" data-cancel>取消</button><button class="btn btn-primary" data-install>安装</button>',
        onClose: () => { if (!submitted) resolve(''); },
      });
      const input = modal.body.querySelector('[data-url]');
      const submit = () => {
        if (!input.value.trim()) { input.focus(); return; }
        submitted = true;
        resolve(input.value.trim());
        UI.closeModal();
      };
      input.addEventListener('keydown', event => { if (event.key === 'Enter') submit(); });
      modal.foot.querySelector('[data-cancel]').addEventListener('click', () => UI.closeModal());
      modal.foot.querySelector('[data-install]').addEventListener('click', submit);
    });
  }

  root.mountSkills = async function (host, ctx) {
    if (!host || ctx.cloud || root.WB.mode !== 'electron') return;
    let state, page = 0, busy = false;
    const update = async () => { state = await ctx.rpc('skills.list'); };
    try { await update(); }
    catch (err) { host.hidden = false; host.textContent = err.message; return; }
    if (!state.supported || ctx.isStale()) return;
    host.hidden = false;
    function paint() {
      if (ctx.isStale()) return;
      const { items, workspace, runtimes, pageSize } = state;
      const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
      page = Math.min(page, totalPages - 1);
      host.querySelector('[data-skill-count]').textContent = items.length + ' 项';
      host.querySelector('[data-skill-workspace]').textContent = workspace || '请选择工作区';
      host.querySelector('[data-skill-runtimes]').textContent = ['javascript', 'python']
        .map(key => runtimeLabel(key) + (runtimes[key] ? ' 可用' : ' 未找到运行时')).join(' · ');
      const cards = items.slice(page * pageSize, (page + 1) * pageSize).map(skill => {
        const name = UI.esc(skill.name);
        const required = [...new Set(skill.scripts.map(script => script.runtime))].map(key =>
          runtimeLabel(key) + (runtimes[key] ? '' : '（缺运行时）')).join('、');
        return `<div class="setting-row"><div class="skill-info"><b>${name}</b>
          <div class="hint">${UI.esc(skill.description)}</div>
          <div class="hint">${UI.esc(originLabel[skill.source.type])}${required ? ' · ' + UI.esc(required) : ''}${skill.modelInvocable ? '' : ' · 已禁止模型调用'}</div></div>
          <div class="engineering-actions">
            <button class="btn btn-outline" data-action="details" data-name="${name}">查看</button>
            <button class="btn btn-outline" data-action="toggle" data-name="${name}">${skill.enabled ? '停用' : '启用'}</button>
            <button class="btn btn-outline" data-action="uninstall" data-name="${name}">卸载</button>
          </div></div>`;
      });
      host.querySelector('[data-skill-list]').innerHTML = cards.join('') || '<p class="hint">还没有安装 Skill。</p>';
      const paging = host.querySelector('[data-skill-pages]');
      paging.hidden = totalPages < 2;
      paging.querySelector('[data-page-label]').textContent = (page + 1) + ' / ' + totalPages;
      paging.querySelector('[data-action=previous]').disabled = page === 0;
      paging.querySelector('[data-action=next]').disabled = page + 1 === totalPages;
    }
    async function details(name) {
      const skill = await ctx.rpc('skills.details', { name });
      UI.modal({
        title: skill.name, wide: true,
        body: `<div class="hint">${UI.esc(originLabel[skill.source.type])} · ${UI.esc(skill.source.label)}
          ${skill.source.revision ? ' · 提交 ' + UI.esc(skill.source.revision.slice(0, 12)) : ''}</div>
          ${skill.compatibility ? '<p class="hint">' + UI.esc(skill.compatibility) + '</p>' : ''}
          <pre class="skill-doc">${UI.esc(skill.markdown)}</pre>
          <details><summary>包内文件（${skill.resources.length}）</summary><pre class="skill-doc">${UI.esc(skill.resources.join('\n'))}</pre></details>`,
      });
    }
    async function chooseFolder(defaultPath) {
      const dirs = await root.WB.invoke('folder.pick', { multiple: false, defaultPath });
      return dirs?.[0] || '';
    }
    host.addEventListener('click', async event => {
      const button = event.target.closest('button[data-action]');
      if (!button || busy || ctx.isStale()) return;
      const { action, name } = button.dataset;
      if (action === 'previous' || action === 'next') { page += action === 'next' ? 1 : -1; paint(); return; }
      busy = true;
      button.disabled = true;
      const status = host.querySelector('[data-skill-status]');
      try {
        if (action === 'details') { await details(name); return; }
        if (action === 'workspace') {
          const folder = await chooseFolder(state.workspace);
          if (!folder) return;
          state = await ctx.rpc('skills.workspace.set', { folder });
        } else if (action === 'toggle') {
          const skill = state.items.find(item => item.name === name);
          await ctx.rpc('skills.setEnabled', { name, enabled: !skill.enabled });
        } else if (action === 'uninstall') {
          if (!(await UI.confirm('卸载 Skill？', name, { yes: '卸载', danger: true }))) return;
          await ctx.rpc('skills.uninstall', { name });
        } else {
          const source = action === 'github' ? await githubURL()
            : action === 'zip' ? await root.WB.invoke('skills.pickZip') : await chooseFolder();
          if (!source) return;
          status.textContent = '正在安装…';
          const installed = await ctx.rpc('skills.install', { type: action, source });
          await update();
          page = Math.floor(state.items.findIndex(item => item.name === installed.name) / state.pageSize);
          UI.toast('Skill 已安装', installed.name);
        }
        if (!['workspace', 'folder', 'zip', 'github'].includes(action)) await update();
        paint();
      } catch (err) { UI.toast('Skill 操作失败', err.message, 'error'); }
      finally { busy = false; button.disabled = false; status.textContent = ''; }
    });
    paint();
  };
})(globalThis);
