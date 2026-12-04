'use strict';

const { randomUUID } = require('node:crypto');
const { app, BrowserWindow, protocol, session } = require('electron');

const SCHEME = 'wb-candidate';
const ORIGIN = `${SCHEME}://preview`;
const CSP = [
  "default-src 'none'", "script-src 'none'", "style-src 'self' 'unsafe-inline'", "img-src 'self'",
  "font-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "sandbox allow-same-origin",
].join('; ');
const IMAGE_TYPES = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
  ['gif', 'image/gif'], ['ico', 'image/x-icon'], ['avif', 'image/avif'],
]);
const TYPES = new Map([
  ...IMAGE_TYPES,
  ['html', 'text/html; charset=utf-8'], ['htm', 'text/html; charset=utf-8'], ['css', 'text/css; charset=utf-8'],
  ['woff', 'font/woff'], ['woff2', 'font/woff2'],
]);

let registered = false;
function registerBrowserProtocol() {
  if (registered) return;
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);
  registered = true;
}

function fileUrl(name) {
  if (typeof name !== 'string' || !name || /[\\\x00-\x1f]/.test(name) ||
      name.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return `${ORIGIN}/${name.split('/').map(encodeURIComponent).join('/')}`;
}

function safeFile(requestUrl) {
  try {
    const url = new URL(requestUrl);
    if (url.protocol !== `${SCHEME}:` || url.hostname !== 'preview' || url.port || url.username || url.password) return null;
    const name = url.pathname.slice(1).split('/').map((part) => {
      const decoded = decodeURIComponent(part);
      if (decoded.includes('/')) throw new Error();
      return decoded;
    }).join('/');
    return fileUrl(name) ? name : null;
  } catch { return null; }
}

function configureSession(isolated, files, entryUrl) {
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.setDevicePermissionHandler(() => false);
  isolated.on('will-download', (event) => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, callback) => {
    const name = safeFile(request.url);
    const asset = name && files.get(name);
    callback({ cancel: !asset || request.resourceType === 'subFrame' ||
      (request.resourceType === 'mainFrame' && request.url !== entryUrl) });
  });
  isolated.protocol.handle(SCHEME, (request) => {
    const asset = request.method === 'GET' && files.get(safeFile(request.url));
    if (!asset) return new Response(null, { status: 404 });
    return new Response(asset.bytes, { headers: {
      'Content-Type': asset.type,
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-DNS-Prefetch-Control': 'off',
      'Cache-Control': 'no-store',
    } });
  });
}

// This function is serialized into a private Chromium world. Candidate scripts are disabled.
function inspect(action, selector) {
  let element;
  try { element = document.querySelector(selector); }
  catch { return { ok: false, detail: '选择器无效' }; }
  if (!element) return { ok: false, detail: '找不到匹配的页面元素' };
  if (action === 'text' || action === 'value') {
    const value = action === 'text' ? element.textContent.trim() : element.value;
    if (typeof value !== 'string') return { ok: false, detail: '此元素没有文本值' };
    if (value.length > 4096) return { ok: false, detail: '元素值超过探测上限' };
    return { ok: true, value };
  }
  if (action === 'fill') {
    const text = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement &&
      ['text', 'search', 'email', 'tel', 'url', 'password'].includes(element.type));
    if (!text || element.readOnly || element.matches(':disabled')) return { ok: false, detail: '此元素不可填写文本' };
    element.focus({ preventScroll: true });
    if (document.activeElement !== element) return { ok: false, detail: '此元素无法获得输入焦点' };
    element.select();
    return { ok: true };
  }
  element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const box = element.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const hit = document.elementFromPoint(x, y);
  if (element.matches(':disabled') || !hit || !element.contains(hit)) return { ok: false, detail: '此元素不可点击' };
  const control = hit.closest('input') || hit.closest('label')?.control;
  if (control?.matches('input[type="file"], input[type="color"], input[type="date"], input[type="month"], input[type="time"], input[type="week"], input[type="datetime-local"]')) {
    return { ok: false, detail: '探测不支持打开系统选择器' };
  }
  return { ok: true, x, y };
}

async function attachIsolatedWorld(contents) {
  const debug = contents.debugger;
  debug.attach('1.3');
  const { frameTree } = await debug.sendCommand('Page.getFrameTree');
  const { executionContextId: contextId } = await debug.sendCommand('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'workbench-browser-probe',
  });
  return { debug, contextId };
}

async function runSteps(contents, steps) {
  const { debug, contextId } = await attachIsolatedWorld(contents);
  const observations = [];
  for (const { action, selector, value } of steps) {
    if (!['text', 'click', 'fill', 'value'].includes(action) || typeof selector !== 'string' ||
        (action === 'fill' && typeof value !== 'string')) {
      observations.push({ ok: false, detail: '无效的页面探测操作' });
      continue;
    }
    const evaluate = async (operation) => {
      const expression = `(${inspect.toString()})(${JSON.stringify(operation)}, ${JSON.stringify(selector)})`;
      const evaluated = await debug.sendCommand('Runtime.evaluate', { expression, contextId, returnByValue: true });
      return evaluated.exceptionDetails ? null : evaluated.result?.value;
    };
    const observation = await evaluate(action);
    if (!observation || typeof observation.ok !== 'boolean') {
      observations.push({ ok: false, detail: '无法读取页面元素' });
      continue;
    }
    if (!observation.ok || action === 'text' || action === 'value') {
      observations.push(observation);
      continue;
    }
    if (action === 'click') {
      const { x, y } = observation;
      await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    } else {
      if (value) {
        await debug.sendCommand('Input.insertText', { text: value });
      } else {
        for (const type of ['rawKeyDown', 'keyUp']) {
          await debug.sendCommand('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        }
      }
      if ((await evaluate('value'))?.value !== value) {
        observations.push({ ok: false, detail: '表单未接受完整的输入值' });
        continue;
      }
    }
    observations.push({ ok: true });
  }
  return { observations, backend: 'electron-chromium' };
}

async function withProbe(files, entryUrl, signal, observe) {
  if (!registered || !app.isReady()) throw new Error('浏览器探测需要已启动的 Electron 宿主');
  if (signal?.aborted) throw new Error('浏览器探测已取消');
  const isolated = session.fromPartition(`candidate-probe-${randomUUID()}`, { cache: false });
  configureSession(isolated, files, entryUrl);
  let window;
  let timer;
  let cancel;
  try {
    window = new BrowserWindow({
      show: false, width: 1024, height: 768, webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        javascript: false, webviewTag: false, devTools: false,
      },
    });
    const { webContents: contents } = window;
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
      contents.on(event, (navigation) => navigation.preventDefault());
    }
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('select-bluetooth-device', (event, _devices, callback) => { event.preventDefault(); callback(''); });
    const interruption = new Promise((_, reject) => {
      cancel = () => reject(new Error('浏览器探测已取消'));
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      timer = setTimeout(() => reject(new Error('浏览器探测超时')), 12000);
    });
    const probe = async () => {
      try {
        await contents.loadURL(entryUrl);
        return await observe(contents);
      } catch { throw new Error('无法完成候选页面探测'); }
    };
    return await Promise.race([interruption, probe()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (window && !window.isDestroyed()) window.destroy();
    isolated.webRequest.onBeforeRequest(null);
    isolated.protocol.unhandle(SCHEME);
    files.clear();
  }
}

async function runBrowserProbe(candidate, definition, { signal } = {}) {
  const files = new Map();
  for (const { path, bytes } of candidate.files) {
    const type = TYPES.get(path.split('.').at(-1).toLowerCase());
    if (type && fileUrl(path)) files.set(path, { type, bytes });
  }
  const entryUrl = fileUrl(definition.entry);
  if (!entryUrl || !files.get(definition.entry)?.type.startsWith('text/html')) throw new Error('找不到候选 HTML 入口');
  return withProbe(files, entryUrl, signal, (contents) => runSteps(contents, definition.steps));
}

// Serialized into the isolated world of a host-generated page.
async function decodeImage(url) {
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    if (image.naturalWidth && image.naturalHeight) return { ok: true, width: image.naturalWidth, height: image.naturalHeight };
  } catch { /* Chromium could not decode the resource. */ }
  finally { image.removeAttribute('src'); }
  return { ok: false, detail: '图片无法解码' };
}

async function runImageProbe(candidate, files, { signal } = {}) {
  const sources = new Map(candidate.files.map(({ path, bytes }) => [path, bytes]));
  const entry = 'decode.html';
  const assets = new Map([[entry, {
    type: TYPES.get('html'), bytes: Buffer.from('<!doctype html><meta charset="utf-8"><title>Image probe</title>'),
  }]]);
  const urls = files.map((name, index) => {
    if (!fileUrl(name) || !sources.has(name)) return null;
    const extension = name.split('.').at(-1).toLowerCase();
    const type = IMAGE_TYPES.get(extension);
    if (!type) return null;
    const asset = `raster-${index}.${extension}`;
    assets.set(asset, { type, bytes: sources.get(name) });
    return fileUrl(asset);
  });
  return withProbe(assets, fileUrl(entry), signal, async (contents) => {
    const { debug, contextId } = await attachIsolatedWorld(contents);
    const observations = [];
    for (const url of urls) {
      if (!url) {
        observations.push({ ok: false, detail: '找不到受支持的候选图片' });
        continue;
      }
      const expression = `(${decodeImage.toString()})(${JSON.stringify(url)})`;
      const result = await debug.sendCommand('Runtime.evaluate', {
        expression, contextId, awaitPromise: true, returnByValue: true,
      });
      observations.push(result.exceptionDetails || !result.result?.value
        ? { ok: false, detail: '图片无法解码' } : result.result.value);
    }
    return { backend: 'electron-chromium', observations };
  });
}

module.exports = { registerBrowserProtocol, runBrowserProbe, runImageProbe };
