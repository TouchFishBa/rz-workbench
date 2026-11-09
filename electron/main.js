'use strict';
/** Electron 外壳：原生目录选择器 + IPC 路由 + 事件推送 */
const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, shell, Notification } = require('electron');
const { Workbench, StoreError } = require('../core');

let win = null;
let wb = null;
let splash = null;

const SPLASH_MIN_MS = 2100;   // 过场最短停留，避免一闪而过
const SPLASH_MAX_MS = 12000;  // 主窗口迟迟不就绪时兜底

function createSplash() {
  splash = new BrowserWindow({
    width: 560,
    height: 420,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    center: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  splash.setAlwaysOnTop(true, 'screen-saver');
  splash.loadFile(path.join(__dirname, '..', 'renderer', 'splash.html'));
  splash.once('ready-to-show', () => {
    if (splash && !splash.isDestroyed()) splash.show();
  });
  splash.on('closed', () => { splash = null; });
}

function dismissSplash() {
  if (!splash || splash.isDestroyed()) { if (win && !win.isDestroyed()) win.show(); return; }
  splash.webContents
    .executeJavaScript('document.documentElement.classList.add("is-done")', true)
    .catch(() => {});
  setTimeout(() => {
    if (splash && !splash.isDestroyed()) splash.destroy();
    splash = null;
  }, 340);
}

const routes = {
  'capabilities': () => ({ nativePicker: true, mode: 'electron', platform: process.platform }),
  'snapshot': () => wb.getSnapshot(),
  'project.create': (input) => wb.createProject(input),
  'project.update': (id, patch) => wb.updateProject(id, patch),
  'project.delete': (id) => wb.deleteProject(id),
  'project.batch': (folders) => wb.batchRegister(folders),
  'project.analyze': (ids) => wb.analyze(ids),
  'project.categorize': (ids, categoryId) => wb.bulkCategorize(ids, categoryId),
  'project.start': (id) => wb.startProject(id),
  'project.stop': (id) => wb.stopProject(id),
  'project.restart': (id) => wb.restartProject(id),
  'logs.get': (id) => wb.getLogs(id),
  'logs.clear': (id) => wb.clearLogs(id),
  'category.create': (input) => wb.createCategory(input),
  'category.update': (id, patch) => wb.updateCategory(id, patch),
  'category.delete': (id) => wb.deleteCategory(id),
  'folder.inspect': (p) => wb.inspectFolder(p),
  'folder.browse': (p) => wb.browse(p),
  'folder.pick': (opts) => wb.chooseFolders(opts),
  'settings.update': (patch) => wb.updateSettings(patch),
  // 可插拔模块统一入口：方法名 + payload，由 Workbench.rpc 分发
  'rpc': (method, payload) => wb.rpc(method, payload),
  // 网址卡片：交给系统默认浏览器打开，等价于「新标签页打开」
  'open.external': (url) => {
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false };
    shell.openExternal(String(url));
    return { ok: true };
  },
  'window.control': (action) => {
    if (!win) return { ok: false };
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === 'close') win.close();
    return { ok: true };
  },
};

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1120,
    minHeight: 700,
    frame: false,
    backgroundColor: '#f4f1ea',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 「本地项目」模块用 iframe 嵌入 legacy.html；让 preload 也注入子框架，
      // 否则 iframe 里拿不到 window.workbench，会退化成 Demo 演示数据。
      nodeIntegrationInSubFrames: true,
    },
  });
  const startedAt = Date.now();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  const reveal = () => {
    const wait = Math.max(0, SPLASH_MIN_MS - (Date.now() - startedAt));
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.show();
      dismissSplash();
    }, wait);
  };
  win.once('ready-to-show', reveal);
  setTimeout(() => {           // 兜底：页面异常时也要让用户进得去
    if (win && !win.isDestroyed() && !win.isVisible()) reveal();
  }, SPLASH_MAX_MS);

  win.on('closed', () => { win = null; });

  for (const type of ['change', 'log', 'state', 'logs-cleared', 'reminder', 'chat-stream']) {
    wb.on(type, (payload) => {
      if (win && !win.isDestroyed()) win.webContents.send('wb:event', { type, payload });
    });
  }
  // 系统原生通知：即使工作台在后台 / 切到别的模块，到点也能弹出来
  wb.on('reminder', (payload) => {
    const items = (payload && payload.items) || [];
    if (!items.length) return;
    try {
      if (!Notification.isSupported()) return;
      const first = items[0];
      const when = new Date(first.at).toLocaleString('zh-CN', { hour12: false });
      const n = new Notification({
        title: items.length > 1 ? `待办提醒 · ${items.length} 条` : `待办提醒 · ${first.title}`,
        body: `${first.moduleName} · ${when}${items.length > 1 ? ` 等 ${items.length} 条` : ''}${first.kind === 'due' ? ' · 已过截止时间' : ''}`,
      });
      n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
      n.show();
    } catch { /* 系统通知不可用时，页面内弹窗仍然生效 */ }
  });
}

app.whenReady().then(() => {
  // 下面这个 C 盘路径只是「只读迁移源」：旧版遗留数据会被复制进项目 data/，
  // 应用此后只读写项目根 data/，不再写入用户主目录。
  wb = new Workbench({ migrateFrom: [path.join(app.getPath('userData'), 'workbench.json')] });

  // 系统原生文件夹选择器：openDirectory 保证不能选文件
  wb.pickFolders = async ({ multiple = true, defaultPath } = {}) => {
    const properties = ['openDirectory', 'dontAddToRecent'];
    if (multiple) properties.push('multiSelections');
    const result = await dialog.showOpenDialog(win, {
      title: multiple ? '选择项目文件夹（可多选）' : '选择项目文件夹',
      defaultPath: defaultPath || undefined,
      properties,
    });
    return result.canceled ? [] : result.filePaths;
  };

  ipcMain.handle('wb:invoke', async (_event, method, ...args) => {
    try {
      const fn = routes[method];
      if (!fn) throw new StoreError(`未知接口：${method}`, 'UNKNOWN_METHOD');
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: { message: err.message, code: err.code || 'ERROR' } };
    }
  });

  createSplash();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => { if (wb) wb.shutdown(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
