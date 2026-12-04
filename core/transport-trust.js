'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isIPv4 } = require('node:net');
const { fileURLToPath, pathToFileURL } = require('node:url');

function allowsWebRequest(req, listenHost, listenPort) {
  const peer = String(req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
  if (peer !== '::1' && !(peer.startsWith('127.') && isIPv4(peer))) return false;
  const headers = req.headers || {};
  const host = headers.host || '';
  if (!host || /[\s\\/@?#]/.test(host) || headers['sec-fetch-site'] === 'cross-site') return false;
  try {
    const base = new URL(`http://${host}`);
    const requestUrl = new URL(req.url, base);
    const configured = String(listenHost).toLowerCase();
    const knownHosts = ['127.0.0.1', 'localhost', '[::1]'];
    if (configured !== '0.0.0.0' && configured !== '::') {
      knownHosts.push(configured.includes(':') && !configured.startsWith('[') ? `[${configured}]` : configured);
    }
    if (!knownHosts.includes(base.hostname) || Number(base.port || 80) !== listenPort) return false;
    if (headers.origin && headers.origin !== base.origin) return false;
    if (req.method === 'POST' && requestUrl.pathname === '/api/rpc') {
      return /^application\/json(?:\s*;|$)/i.test(headers['content-type'] || '');
    }
    return true;
  } catch { return false; }
}

function isWorkbenchPage(frame, rendererRoot, name) {
  const url = new URL(frame.url);
  url.hash = '';
  url.search = '';
  if (url.href === pathToFileURL(path.join(rendererRoot, name)).href) return true;
  if (process.platform !== 'win32' || url.protocol !== 'file:' || url.hostname) return false;

  // NSIS can unpack under an 8.3 alias. Only resolve the physical archive;
  // paths inside it must still match the expected renderer page exactly.
  const trustedArchive = path.dirname(rendererRoot);
  if (path.basename(trustedArchive) !== 'app.asar' || path.basename(rendererRoot) !== 'renderer') return false;
  const page = fileURLToPath(url);
  const suffix = `\\renderer\\${name}`;
  if (!page.endsWith(suffix)) return false;
  const archive = page.slice(0, -suffix.length);
  if (!/^[a-z]:\\[^:]*\\app\.asar$/i.test(archive) ||
      path.parse(archive).root.toLowerCase() !== path.parse(trustedArchive).root.toLowerCase()) return false;
  return fs.realpathSync.native(archive) === fs.realpathSync.native(trustedArchive);
}

function allowsWorkbenchFrame(event, workbench, rendererRoot) {
  if (!workbench || event.sender !== workbench) return false;
  try {
    const frame = event.senderFrame;
    const main = workbench.mainFrame;
    if (!frame || !main || !Number.isInteger(main.frameTreeNodeId) ||
        frame.processId !== event.processId || frame.routingId !== event.frameId ||
        !isWorkbenchPage(main, rendererRoot, 'index.html')) return false;
    if (frame.frameTreeNodeId === main.frameTreeNodeId) return isWorkbenchPage(frame, rendererRoot, 'index.html');
    return frame.parent?.frameTreeNodeId === main.frameTreeNodeId && isWorkbenchPage(frame, rendererRoot, 'legacy.html');
  } catch { return false; }
}

module.exports = { allowsWebRequest, allowsWorkbenchFrame };
