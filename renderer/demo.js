'use strict';
/**
 * 浏览器直开预览用的内存后端（Demo 模式）。
 * 实现与 core/Workbench 完全一致的接口，含模拟进程、实时日志流、虚拟目录树。
 * 真实运行请用 `npm start`（Electron）或 `npm run serve`（HTTP+SSE）。
 */
(function () {
  const listeners = new Set();
  let seq = 100;
  const t = Date.now();
  const min = 60 * 1000;

  const cats = [
    { id: 'cat_web', name: 'Web 应用', tone: 'clay', order: 0 },
    { id: 'cat_service', name: '后端服务', tone: 'indigo', order: 1 },
    { id: 'cat_script', name: '脚本工具', tone: 'sage', order: 2 },
    { id: 'cat_lab', name: '实验项目', tone: 'ochre', order: 3 },
  ];

  const projects = [
    { id: 'p1', name: 'dashboard-console', description: '运营数据看板前端，Vite + React', categoryId: 'cat_web', command: 'npm run dev', path: 'D:\\GitProjects\\dashboard-console', status: 'running', lastStartedAt: t - 42 * min, lastStoppedAt: null, lastExitCode: null, lastError: '', createdAt: t - 8 * 86400000 },
    { id: 'p2', name: 'api-gateway', description: '统一网关与鉴权服务，FastAPI', categoryId: 'cat_service', command: 'python main.py', path: 'D:\\GitProjects\\api-gateway', status: 'running', lastStartedAt: t - 15 * min, lastStoppedAt: null, lastExitCode: null, lastError: '', createdAt: t - 20 * 86400000 },
    { id: 'p3', name: 'image-toolkit', description: '批量图片处理 CLI', categoryId: 'cat_script', command: 'python cli.py', path: 'D:\\GitProjects\\image-toolkit', status: 'failed', lastStartedAt: t - 3 * 3600000, lastStoppedAt: t - 3 * 3600000 + 4000, lastExitCode: 1, lastError: 'ModuleNotFoundError: No module named PIL', createdAt: t - 30 * 86400000 },
    { id: 'p4', name: 'portfolio-site', description: '个人作品集静态站', categoryId: 'cat_web', command: 'npm run dev', path: 'D:\\GitProjects\\portfolio-site', status: 'stopped', lastStartedAt: t - 2 * 86400000, lastStoppedAt: t - 2 * 86400000 + 7200000, lastExitCode: 0, lastError: '', createdAt: t - 45 * 86400000 },
    { id: 'p5', name: 'data-sync', description: '每日增量数据同步任务', categoryId: 'cat_service', command: 'go run .', path: 'D:\\GitProjects\\data-sync', status: 'stopped', lastStartedAt: t - 86400000, lastStoppedAt: t - 86400000 + 180000, lastExitCode: 0, lastError: '', createdAt: t - 60 * 86400000 },
    { id: 'p6', name: 'notes-app', description: '本地优先的笔记应用', categoryId: 'cat_web', command: 'npm run dev', path: 'D:\\GitProjects\\notes-app', status: 'stopped', lastStartedAt: null, lastStoppedAt: null, lastExitCode: null, lastError: '', createdAt: t - 12 * 86400000 },
    { id: 'p7', name: 'cron-runner', description: '轻量定时任务调度器', categoryId: 'cat_script', command: 'node index.js', path: 'D:\\GitProjects\\cron-runner', status: 'stopped', lastStartedAt: t - 5 * 86400000, lastStoppedAt: t - 5 * 86400000 + 60000, lastExitCode: 0, lastError: '', createdAt: t - 70 * 86400000 },
    { id: 'p8', name: 'shader-lab', description: 'WebGL 着色器实验场', categoryId: 'cat_lab', command: 'npm run dev', path: 'D:\\GitProjects\\shader-lab', status: 'stopped', lastStartedAt: null, lastStoppedAt: null, lastExitCode: null, lastError: '', createdAt: t - 3 * 86400000 },
  ];

  const logs = new Map();
  const timers = new Map();
  const running = new Map();
  let settings = { theme: 'light' };

  const STDOUT_SAMPLES = [
    'VITE v6.0.5  ready in 412 ms',
    '  ➜  Local:   http://localhost:5173/',
    '  ➜  Network: use --host to expose',
    'INFO:     Started server process [18432]',
    'INFO:     Waiting for application startup.',
    'INFO:     Application startup complete.',
    'GET /api/health 200 OK  4ms',
    'GET /api/projects?page=1 200 OK  12ms',
    'hmr update /src/components/ProjectList.tsx',
    'worker #2 processed 128 records in 0.43s',
    'cache hit ratio 0.92 — 2048 keys',
    'POST /api/session/refresh 200 OK  8ms',
  ];
  const STDERR_SAMPLES = [
    'WARN  deprecated config option `optimizeDeps.include`',
    'WARN  slow query detected (312ms): SELECT * FROM sessions',
    '(node:18432) ExperimentalWarning: --experimental-loader',
    'ERROR  connection reset by peer, retrying in 2s…',
  ];

  function emit(type, payload) { for (const fn of [...listeners]) fn({ type, payload }); }
  function changed() { emit('change', getSnapshot()); }
  function find(id) { return projects.find((p) => p.id === id); }
  function uid(prefix) { return prefix + '_' + Math.random().toString(36).slice(2, 10); }

  function push(id, stream, text, ts) {
    const line = { id: ++seq, projectId: id, ts: ts || Date.now(), stream, text };
    const buf = logs.get(id) || [];
    buf.push(line);
    if (buf.length > 2000) buf.splice(0, buf.length - 2000);
    logs.set(id, buf);
    emit('log', line);
  }

  function setState(id, status, extra) {
    const p = find(id);
    if (!p) return;
    p.status = status;
    Object.assign(p, extra || {});
    emit('state', { projectId: id, status, ...(extra || {}) });
    changed();
  }

  function seedHistory() {
    const base = t - 42 * min;
    [
      ['system', '$ npm run dev'],
      ['system', 'cwd: D:\\GitProjects\\dashboard-console'],
      ['stdout', '> dashboard-console@1.4.0 dev'],
      ['stdout', '> vite --host 0.0.0.0'],
      ['stdout', 'VITE v6.0.5  ready in 412 ms'],
      ['stdout', '  ➜  Local:   http://localhost:5173/'],
      ['stdout', '  ➜  press h + enter to show help'],
      ['stdout', 'GET /api/dashboard 200 OK  18ms'],
      ['stderr', 'WARN  deprecated config option `optimizeDeps.include`'],
      ['stdout', 'hmr update /src/views/Overview.tsx'],
      ['stdout', 'GET /api/metrics 200 OK  9ms'],
      ['stdout', 'hmr update /src/styles/tokens.css'],
    ].forEach(([stream, text], i) => push('p1', stream, text, base + i * 3400));

    const b2 = t - 15 * min;
    [
      ['system', '$ python main.py'],
      ['stdout', 'INFO:     Started server process [9021]'],
      ['stdout', 'INFO:     Waiting for application startup.'],
      ['stdout', 'INFO:     Application startup complete.'],
      ['stdout', 'INFO:     Uvicorn running on http://127.0.0.1:8000'],
      ['stdout', 'INFO:     127.0.0.1:52104 - "GET /health HTTP/1.1" 200 OK'],
      ['stdout', 'INFO:     127.0.0.1:52110 - "POST /api/auth/token HTTP/1.1" 200 OK'],
    ].forEach(([stream, text], i) => push('p2', stream, text, b2 + i * 4200));

    const b3 = t - 3 * 3600000;
    [
      ['system', '$ python cli.py'],
      ['system', 'cwd: D:\\GitProjects\\image-toolkit'],
      ['stdout', 'loading 42 images from ./input'],
      ['stderr', 'Traceback (most recent call last):'],
      ['stderr', '  File "cli.py", line 12, in <module>'],
      ['stderr', '    from PIL import Image'],
      ['stderr', 'ModuleNotFoundError: No module named \'PIL\''],
      ['system', '⚠ 进程已退出（code=1）'],
    ].forEach(([stream, text], i) => push('p3', stream, text, b3 + i * 500));
  }

  function startTimer(id, p) {
    let n = 0;
    const timer = setInterval(() => {
      n++;
      if (n % 7 === 0) push(id, 'stderr', STDERR_SAMPLES[Math.floor(Math.random() * STDERR_SAMPLES.length)]);
      else push(id, 'stdout', STDOUT_SAMPLES[Math.floor(Math.random() * STDOUT_SAMPLES.length)]);
    }, 1600);
    timers.set(id, timer);
    running.set(id, { pid: 20000 + projects.indexOf(p) });
  }

  function getSnapshot() {
    return {
      version: 1,
      categories: JSON.parse(JSON.stringify(cats)),
      projects: projects.map((p) => ({ ...p, pid: running.get(p.id)?.pid || null, runtimeStatus: p.status })),
      settings: { ...settings },
      runningCount: running.size,
      roots: ROOTS.slice(),
    };
  }

  // ---------- 虚拟目录树（Web / Demo 的文件夹选择器数据源） ----------
  const ROOTS = ['C:\\Users\\Administrator', 'D:\\GitProjects', 'D:\\Workspace', 'C:\\'];
  const TREE = {
    'C:\\Users\\Administrator': ['Projects', 'Desktop', 'Documents'],
    'C:\\Users\\Administrator\\Projects': ['notes-app', 'cron-runner', 'ml-playground'],
    'D:\\GitProjects': ['dashboard-console', 'api-gateway', 'image-toolkit', 'portfolio-site', 'data-sync', 'edge-proxy', 'shader-lab', 'design-tokens'],
    'D:\\Workspace': ['docs-site', 'edge-functions', 'benchmark-suite'],
  };
  const PRESETS = {
    'edge-proxy': { command: 'npm run dev', stack: 'Node · 前端', categoryHint: '后端服务', description: '边缘反向代理与灰度路由' },
    'design-tokens': { command: 'npm run build', stack: 'Node.js', categoryHint: 'Web 应用', description: '跨端设计令牌仓库' },
    'ml-playground': { command: 'python main.py', stack: 'Python', categoryHint: '实验项目', description: '模型推理实验脚本' },
    'docs-site': { command: 'npm run dev', stack: 'Node · 前端', categoryHint: 'Web 应用', description: 'VitePress 文档站' },
    'edge-functions': { command: 'npm start', stack: 'Node.js', categoryHint: '后端服务', description: '边缘函数运行时' },
    'benchmark-suite': { command: 'go run .', stack: 'Go', categoryHint: '脚本工具', description: '性能基准测试集' },
    'dashboard-console': { command: 'npm run dev', stack: 'Node · 前端', categoryHint: 'Web 应用', description: '运营数据看板前端' },
    'api-gateway': { command: 'python main.py', stack: 'Python', categoryHint: '后端服务', description: '统一网关与鉴权服务' },
    'image-toolkit': { command: 'python cli.py', stack: 'Python', categoryHint: '脚本工具', description: '批量图片处理 CLI' },
    'portfolio-site': { command: 'npm run dev', stack: 'Node · 前端', categoryHint: 'Web 应用', description: '个人作品集静态站' },
    'data-sync': { command: 'go run .', stack: 'Go', categoryHint: '后端服务', description: '每日增量数据同步' },
    'shader-lab': { command: 'npm run dev', stack: 'Node · 前端', categoryHint: '实验项目', description: 'WebGL 着色器实验场' },
  };

  function inspect(folder) {
    if (!folder || typeof folder !== 'string') throw new Error('项目路径不能为空');
    const name = folder.split(/[\\/]/).filter(Boolean).pop() || '未命名项目';
    const preset = PRESETS[name] || { command: 'npm run dev', stack: 'Node.js', categoryHint: 'Web 应用', description: `由 ${name} 自动识别` };
    const cat = cats.find((c) => c.name === preset.categoryHint);
    return {
      path: folder, name, description: preset.description, command: preset.command,
      categoryHint: preset.categoryHint, stack: preset.stack, evidence: ['package.json'],
      categoryId: cat ? cat.id : null,
    };
  }

  function browse(folder) {
    if (!folder) return { current: '', parent: null, entries: ROOTS.map((p) => ({ name: p, path: p })) };
    const children = TREE[folder] || [];
    let parent = '';
    if (!ROOTS.includes(folder)) {
      const i = folder.lastIndexOf('\\');
      parent = i > 2 ? folder.slice(0, i) : '';
    }
    return {
      current: folder, parent,
      entries: children.map((name) => ({ name, path: folder + '\\' + name })),
    };
  }

  function createProject(input) {
    if (!input.name) throw new Error('项目名称不能为空');
    if (!input.command) throw new Error('启动命令不能为空');
    if (!input.path) throw new Error('项目路径不能为空');
    if (!/^[A-Za-z]:\\|^\//.test(input.path)) throw new Error('路径必须是文件夹，不能是文件');
    const p = {
      id: uid('prj'), name: input.name, description: input.description || '',
      categoryId: input.categoryId || null, command: input.command, path: input.path,
      status: 'stopped', lastStartedAt: null, lastStoppedAt: null, lastExitCode: null, lastError: '',
      createdAt: Date.now(),
    };
    projects.push(p);
    changed();
    return p;
  }

  async function invoke(method, ...args) {
    switch (method) {
      case 'capabilities': return { nativePicker: false, mode: 'demo', platform: 'win32' };
      case 'snapshot': return getSnapshot();
      case 'project.create': return createProject(args[0]);
      case 'project.update': {
        const p = find(args[0]);
        if (!p) throw new Error('项目不存在');
        const allow = ['name', 'description', 'categoryId', 'command', 'path'];
        for (const k of allow) if (Object.prototype.hasOwnProperty.call(args[1] || {}, k)) p[k] = args[1][k];
        changed(); return p;
      }
      case 'project.delete': {
        const i = projects.findIndex((p) => p.id === args[0]);
        if (i === -1) throw new Error('项目不存在');
        projects.splice(i, 1); logs.delete(args[0]);
        clearInterval(timers.get(args[0])); timers.delete(args[0]); running.delete(args[0]);
        changed(); return { ok: true };
      }
      case 'project.batch': {
        const created = [], skipped = [], failed = [];
        for (const folder of args[0] || []) {
          try {
            if (projects.some((p) => p.path.toLowerCase() === folder.toLowerCase())) { skipped.push({ path: folder, reason: '已登记' }); continue; }
            const info = inspect(folder);
            created.push(createProject({ name: info.name, description: info.description, command: info.command, path: folder, categoryId: info.categoryId }));
          } catch (err) { failed.push({ path: folder, reason: err.message }); }
        }
        changed(); return { created, skipped, failed };
      }
      case 'project.analyze': {
        const list = Array.isArray(args[0]) && args[0].length ? projects.filter((p) => args[0].includes(p.id)) : projects;
        const byCategory = cats.map((c) => ({ id: c.id, name: c.name, count: list.filter((p) => p.categoryId === c.id).length }));
        byCategory.push({ id: null, name: '未分类', count: list.filter((p) => !p.categoryId).length });
        const stacks = {};
        list.forEach((p) => { const k = p.command.split(/\s+/)[0] || '未配置'; stacks[k] = (stacks[k] || 0) + 1; });
        return {
          total: list.length, running: list.filter((p) => running.has(p.id)).length,
          failed: list.filter((p) => p.status === 'failed').length,
          missingCommand: list.filter((p) => !p.command).length, byCategory,
          byCommand: Object.entries(stacks).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        };
      }
      case 'project.categorize': {
        let n = 0;
        for (const id of args[0] || []) { const p = find(id); if (p) { p.categoryId = args[1] || null; n++; } }
        changed(); return { updated: n };
      }
      case 'project.start': {
        const p = find(args[0]);
        if (!p) throw new Error('项目不存在');
        if (running.has(p.id)) return { ok: true, already: true };
        push(p.id, 'system', `$ ${p.command}`);
        push(p.id, 'system', `cwd: ${p.path}`);
        setState(p.id, 'starting', { lastStartedAt: Date.now(), lastError: '' });
        setTimeout(() => {
          if (!find(p.id)) return;
          if (/missing|notfound/i.test(p.command)) {
            push(p.id, 'stderr', `'${p.command}' 不是内部或外部命令，也不是可运行的程序`);
            push(p.id, 'system', '⚠ 进程已退出（code=1）');
            setState(p.id, 'failed', { lastExitCode: 1, lastStoppedAt: Date.now(), lastError: '命令不存在或依赖缺失' });
            return;
          }
          push(p.id, 'stdout', `> ${p.name}@1.0.0 ${p.command.includes('python') ? 'start' : 'dev'}`);
          push(p.id, 'stdout', p.command.includes('python')
            ? 'INFO:     Uvicorn running on http://127.0.0.1:8000'
            : 'VITE v6.0.5  ready in 386 ms');
          setState(p.id, 'running');
          startTimer(p.id, p);
        }, 420);
        return { ok: true, pid: 20000 + projects.indexOf(p) };
      }
      case 'project.stop': {
        const p = find(args[0]);
        if (!p || !running.has(p.id)) return { ok: false, error: '进程未在运行' };
        clearInterval(timers.get(p.id)); timers.delete(p.id); running.delete(p.id);
        push(p.id, 'system', '收到停止指令，正在结束进程…');
        push(p.id, 'system', '进程已退出（code=0）');
        setState(p.id, 'stopped', { lastExitCode: 0, lastStoppedAt: Date.now(), lastError: '' });
        return { ok: true };
      }
      case 'project.restart': {
        await invoke('project.stop', args[0]);
        await new Promise((r) => setTimeout(r, 350));
        return invoke('project.start', args[0]);
      }
      case 'logs.get': return (logs.get(args[0]) || []).slice();
      case 'logs.clear': logs.set(args[0], []); emit('logs-cleared', { projectId: args[0] }); return { ok: true };
      case 'category.create': {
        if (!args[0] || !args[0].name) throw new Error('分类名称不能为空');
        if (cats.some((c) => c.name === args[0].name)) throw new Error('同名分类已存在');
        const c = { id: uid('cat'), name: args[0].name, tone: args[0].tone || 'slate', order: cats.length };
        cats.push(c); changed(); return c;
      }
      case 'category.update': {
        const c = cats.find((x) => x.id === args[0]);
        if (!c) throw new Error('分类不存在');
        Object.assign(c, args[1] || {}); changed(); return c;
      }
      case 'category.delete': {
        const i = cats.findIndex((x) => x.id === args[0]);
        if (i === -1) throw new Error('分类不存在');
        cats.splice(i, 1);
        projects.forEach((p) => { if (p.categoryId === args[0]) p.categoryId = null; });
        changed(); return { ok: true };
      }
      case 'folder.inspect': return inspect(args[0]);
      case 'folder.browse': return browse(args[0]);
      case 'folder.pick': return args[0] && args[0].multiple === false
        ? ['D:\\GitProjects\\edge-proxy']
        : ['D:\\GitProjects\\edge-proxy', 'D:\\GitProjects\\design-tokens', 'D:\\Workspace\\docs-site'];
      case 'settings.update': settings = { ...settings, ...(args[0] || {}) }; changed(); return settings;
      case 'rpc': {
        if (!globalThis.WBDemoKernel) throw new Error('演示内核尚未就绪');
        return globalThis.WBDemoKernel.rpc(args[0], args[1] || {});
      }
      case 'window.control': return { ok: true };
      default: throw new Error(`未知接口：${method}`);
    }
  }

  window.DemoBackend = {
    invoke,
    snapshot: getSnapshot,
    emit,                       // 供 demo-kernel 转发到点提醒等内核事件
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    init() { seedHistory(); for (const id of ['p1', 'p2']) { const p = find(id); if (p) startTimer(id, p); } },
  };
})();
