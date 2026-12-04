'use strict';

const { readFileSync, writeSync } = require('node:fs');
const { createServer, request: httpRequest } = require('node:http');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { duplexPair } = require('node:stream');
const { pathToFileURL } = require('node:url');
const { TextDecoder } = require('node:util');

const MAX_BODY = 2048;
const MAX_LINE = 4096;
const MAX_CASES = 5;
const parse = JSON.parse;
const stringify = JSON.stringify;
const hasOwn = Object.hasOwn;

async function loadHandler() {
  const { entry, exportName } = parse(readFileSync(path.join(__dirname, 'http-files.json'), 'utf8'));
  if (typeof entry !== 'string' || !/\.(?:js|cjs|mjs)$/i.test(entry) || path.isAbsolute(entry) || entry.includes(':') ||
      entry.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
      typeof exportName !== 'string' || !/^[\w$]{1,100}$/.test(exportName)) {
    throw new Error('Invalid HTTP handler manifest');
  }
  const absolute = path.resolve(entry);
  const namespace = await import(pathToFileURL(absolute).href);
  const commonJs = hasOwn(require.cache, absolute);
  const exports = commonJs ? namespace.default : namespace;
  const handler = commonJs && exportName === 'default' && typeof exports === 'function' ? exports
    : exports != null && hasOwn(exports, exportName) ? exports[exportName] : undefined;
  if (typeof handler !== 'function') throw new Error('Invalid HTTP handler export');
  return handler;
}

function exchange(server, { method, path: target, body }) {
  if (typeof method !== 'string' || !/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method) ||
      typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || /[^!-~]|[#\\]/.test(target)) {
    throw new Error('Invalid HTTP request');
  }
  const payload = body === undefined ? undefined : Buffer.from(stringify(body));
  const headers = { connection: 'close' };
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }

  const [client, transport] = duplexPair();
  // The native HTTP parser handles both directions. This connection factory has no socket
  // or DNS fallback, and the HTTP server is never bound to a port.
  return new Promise((resolve, reject) => {
    client.on('error', reject);
    transport.on('error', reject);
    const request = httpRequest({ host: 'my-ip.invalid', method, path: target, headers,
      createConnection: () => client }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) { reject(new Error('HTTP response body exceeds limit')); return; }
        chunks.push(chunk);
      });
      response.once('end', () => {
        try {
          if (size > MAX_BODY || !response.complete || !Number.isInteger(response.statusCode) || response.statusCode < 200 || response.statusCode > 599) {
            throw new Error('Incomplete HTTP response');
          }
          const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
          resolve({ status: response.statusCode, body });
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    const invalid = () => reject(new Error('Unsupported HTTP response'));
    request.once('upgrade', invalid);
    request.once('information', invalid);
    server.emit('connection', transport);
    request.end(payload);
  }).finally(() => {
    client.destroy();
    transport.destroy();
  });
}

async function run() {
  if (typeof duplexPair !== 'function') throw new Error('Unsupported Node runtime');
  // Preserve the protocol for ordinary console and stdout logging. Raw fd writes are still
  // candidate-controlled and invalidate framing if they do not form the expected transcript.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const handler = await loadHandler();
  const server = createServer((request, response) => {
    Promise.resolve().then(() => handler(request, response)).catch(() => {
      response.destroy(new Error('HTTP handler failed'));
      process.exitCode = 1;
    });
  });
  server.on('clientError', (_error, transport) => transport.destroy(new Error('Invalid HTTP request')));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    writeSync(1, '{"type":"ready"}\n');
    let count = 0;
    for await (const line of lines) {
      if (++count > MAX_CASES || Buffer.byteLength(line) > MAX_LINE) throw new Error('Invalid HTTP input line');
      const packet = parse(line);
      if (packet?.type !== 'request' || typeof packet.id !== 'string' || !packet.id || !packet.request) throw new Error('Invalid HTTP input packet');
      const value = await exchange(server, packet.request);
      const output = stringify({ type: 'response', id: packet.id, value });
      if (Buffer.byteLength(output) > MAX_LINE) throw new Error('HTTP response line exceeds limit');
      writeSync(1, output + '\n');
    }
  } finally { lines.close(); }
}

if (require.main === module) {
  run().catch(() => { process.exitCode = 1; });
}
