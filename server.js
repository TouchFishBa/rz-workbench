'use strict';
/**
 * 零依赖 HTTP + SSE 传输层（浏览器模式）。
 *   node server.js  →  http://127.0.0.1:4173
 * 与 Electron 共用 core/Workbench，功能完全一致；目录选择改用内置目录浏览器。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { Workbench, StoreError } = require('./core');
const { allowsWebRequest } = require('./core/transport-trust');

const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || '127.0.0.1';
const RENDERER = path.join(__dirname, 'renderer');
const CORE = path.join(__dirname, 'core');
const wb = new Workbench();
const sseClients = new Set();
const engineeringSession = randomBytes(32).toString('hex');

function hasEngineeringSession(req) {
  const value = /(?:^|;\s*)wb_engineering=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  return !!value && timingSafeEqual(Buffer.from(value), Buffer.from(engineeringSession));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function ok(res, data) { send(res, 200, { ok: true, data }); }

function fail(res, err, status = 400) {
  send(res, status, { ok: false, error: { message: err.message, code: err.code || 'ERROR' } });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      // 允许对话里粘贴图片（压缩后的 base64），其余接口仍走下面的 JSON 解析
      if (raw.length > 12_000_000) { reject(new StoreError('请求体过大', 'TOO_LARGE')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new StoreError('JSON 格式错误', 'BAD_JSON')); }
    });
    req.on('error', reject);
  });
}

function broadcast(type, payload) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

for (const type of ['change', 'log', 'state', 'logs-cleared', 'reminder', 'chat-stream', 'ui-command', 'engineering-change']) {
  wb.on(type, (payload) => broadcast(type, payload));
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  // 同构内核脚本：只允许 /core/modules/*.js，供浏览器 Demo 模式直接运行
  let file;
  if (rel.startsWith('core/modules/') && rel.endsWith('.js')) {
    file = path.resolve(__dirname, rel);
    if (!file.startsWith(CORE + path.sep)) {
      return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  } else {
    file = path.resolve(RENDERER, rel);
    if (!file.startsWith(RENDERER + path.sep) && file !== path.join(RENDERER, 'index.html')) {
      return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not Found', { 'Content-Type': 'text/plain; charset=utf-8' });
    send(res, 200, buf, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  });
}

function sse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`event: change\ndata: ${JSON.stringify(wb.getSnapshot())}\n\n`);
  sseClients.add(res);
  const keepAlive = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* noop */ } }, 20000);
  req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res); });
}

const server = http.createServer(async (req, res) => {
  if (!allowsWebRequest(req, HOST, PORT)) {
    return fail(res, new StoreError('请求来源或格式不受信任', 'PERMISSION_DENIED'), 403);
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  const method = req.method.toUpperCase();

  if (p === '/api/events' && method === 'GET') return sse(req, res);
  if (!p.startsWith('/api/')) return serveStatic(req, res, p);

  try {
    const body = method === 'POST' || method === 'PATCH' ? await readBody(req) : {};
    const idMatch = p.match(/^\/api\/projects\/([^/]+)$/);
    const catMatch = p.match(/^\/api\/categories\/([^/]+)$/);

    if (p === '/api/capabilities' && method === 'GET') {
      return send(res, 200, { ok: true, data: { nativePicker: false, mode: 'web', platform: process.platform } }, {
        'Set-Cookie': `wb_engineering=${engineeringSession}; HttpOnly; SameSite=Strict; Path=/api`,
      });
    }

    if (p === '/api/snapshot' && method === 'GET') return ok(res, wb.getSnapshot());

    // 可插拔模块 / Agent 统一 RPC：与 Electron IPC 共用 core/modules/rpc.js
    if (p === '/api/rpc' && method === 'POST') {
      if (typeof body.method === 'string' && body.method.startsWith('engineering.') && !hasEngineeringSession(req)) {
        return fail(res, new StoreError('工程任务需要有效的工作台会话，请刷新页面', 'PERMISSION_DENIED'), 403);
      }
      return ok(res, await wb.rpc(body.method, body.payload || body));
    }

    // ---- 项目 ----
    if (p === '/api/projects' && method === 'POST') return ok(res, wb.createProject(body));
    if (p === '/api/projects/batch' && method === 'POST') return ok(res, wb.batchRegister(body.folders));
    if (p === '/api/projects/analyze' && method === 'POST') return ok(res, wb.analyze(body.ids));
    if (p === '/api/projects/categorize' && method === 'POST') return ok(res, wb.bulkCategorize(body.ids, body.categoryId));
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'PATCH') return ok(res, wb.updateProject(id, body));
      if (method === 'DELETE') return ok(res, wb.deleteProject(id));
    }
    const action = p.match(/^\/api\/projects\/([^/]+)\/(start|stop|restart)$/);
    if (action && method === 'POST') {
      const id = decodeURIComponent(action[1]);
      if (action[2] === 'start') return ok(res, wb.startProject(id));
      if (action[2] === 'stop') return ok(res, wb.stopProject(id));
      return ok(res, await wb.restartProject(id));
    }
    const logs = p.match(/^\/api\/projects\/([^/]+)\/logs$/);
    if (logs) {
      const id = decodeURIComponent(logs[1]);
      if (method === 'GET') return ok(res, wb.getLogs(id));
      if (method === 'DELETE') return ok(res, wb.clearLogs(id));
    }

    // ---- 分类 ----
    if (p === '/api/categories' && method === 'GET') return ok(res, wb.store.listCategories());
    if (p === '/api/categories' && method === 'POST') return ok(res, wb.createCategory(body));
    if (catMatch) {
      const id = decodeURIComponent(catMatch[1]);
      if (method === 'PATCH') return ok(res, wb.updateCategory(id, body));
      if (method === 'DELETE') return ok(res, wb.deleteCategory(id));
    }

    // ---- 文件夹 ----
    if (p === '/api/browse' && method === 'GET')
      return ok(res, wb.browse(url.searchParams.get('path') || ''));
    if (p === '/api/inspect' && method === 'POST')
      return ok(res, wb.inspectFolder(body.path));
    if (p === '/api/pick' && method === 'POST')
      return ok(res, { folders: [], hint: 'Web 模式请使用内置目录选择器' });

    // ---- 设置 ----
    if (p === '/api/settings' && method === 'POST') return ok(res, wb.updateSettings(body));

    return fail(res, new StoreError(`接口不存在：${method} ${p}`, 'NOT_FOUND'), 404);
  } catch (err) {
    const status = err.code === 'NOT_FOUND' ? 404 : 400;
    return fail(res, err, status);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  LOCAL BENCH  →  http://${HOST}:${PORT}`);
  console.log(`  数据文件    →  ${wb.dataFile}\n`);
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  Promise.resolve(wb.shutdown())
    .catch(() => { /* 退出流程不能被清理异常卡住 */ })
    .finally(() => {
      try { wb.pm.killAllSync(); } catch { /* noop */ }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
