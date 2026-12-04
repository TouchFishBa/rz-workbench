'use strict';

;(function (root) {
  const UI = root.UI;

  root.ModuleViews['project-catalog'] = {
    async render(container, ctx) {
      const catalog = await ctx.rpc('projectCatalog.get');
      if (ctx.isStale()) return;
      const search = container.querySelector('#cloudProjectSearch')?.value || '';
      container.innerHTML = `<section class="panel">
        <div class="panel-head"><h2>项目清单</h2><span class="hint" id="cloudProjectUpdated"></span></div>
        <div class="panel-body">
          <div class="filter-bar"><input class="input grow" type="search" id="cloudProjectSearch" aria-label="搜索项目"
            placeholder="搜索名称、描述或分类" autocomplete="off"></div>
          <div id="cloudProjectRows"></div>
        </div>
      </section>`;
      const input = container.querySelector('#cloudProjectSearch');
      const rows = container.querySelector('#cloudProjectRows');
      const updated = container.querySelector('#cloudProjectUpdated');
      input.value = search;

      function paint() {
        updated.textContent = catalog.updatedAt ? `最近同步 ${UI.fmtDate(Date.parse(catalog.updatedAt))}` : '';
        const query = input.value.trim().toLowerCase();
        const items = catalog.items.filter(row => !query || [row.name, row.description, row.category].join(' ').toLowerCase().includes(query));
        if (!items.length) {
          rows.innerHTML = catalog.items.length ? UI.empty('没有匹配的项目', '试试其他关键词。')
            : UI.empty('项目清单为空', ctx.localProjects ? '点击「同步本机清单」上传项目名称、描述和分类。'
              : '可以在 Windows 同步，或在这里选择本地工作台的 workbench.json 文件。');
          return;
        }
        rows.innerHTML = `<ul class="cloud-project-list">${items.map(row => `<li>
          <div><strong>${UI.esc(row.name)}</strong>${row.category ? `<span class="tag">${UI.esc(row.category)}</span>` : ''}</div>
          ${row.description ? `<p>${UI.esc(row.description)}</p>` : ''}
        </li>`).join('')}</ul>`;
      }

      async function sync() {
        if (ctx.localProjects) return ctx.localProjects();
        const file = await UI.pickFile('application/json,.json');
        if (!file) return null;
        try { return JSON.parse(file.text); }
        catch { throw new Error('无法读取 JSON 文件。'); }
      }

      input.addEventListener('input', paint);
      paint();
      ctx.setActions(`<button class="btn btn-primary" type="button" data-project-sync>${UI.icon('upload', 14)}
        ${ctx.localProjects ? '同步本机清单' : '导入项目清单'}</button>`, actions => {
        const button = actions.querySelector('[data-project-sync]');
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            const source = await sync();
            if (!source || ctx.isStale()) return;
            if (!Array.isArray(source.projects) || !Array.isArray(source.categories)) throw new Error('请选择本地工作台的 workbench.json 文件。');
            const confirmed = await UI.confirm('同步项目清单？',
              `将用这 ${source.projects.length} 个项目的名称、描述和分类更新当前账号的项目清单。`, { yes: '确认同步' });
            if (!confirmed || ctx.isStale()) return;
            const result = await ctx.rpc('projectCatalog.sync', source);
            if (!ctx.isStale()) { Object.assign(catalog, result); paint(); }
            UI.toast('项目清单已同步', `${result.items.length} 个项目`, 'ok');
          } catch (error) { if (!ctx.isStale()) UI.toast('同步失败', error.message, 'error'); }
          finally { button.disabled = false; }
        });
      });
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
