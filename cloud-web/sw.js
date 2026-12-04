'use strict';

const CACHE_PREFIX = 'mydesk-cloud-shell-';
const CACHE_NAME = CACHE_PREFIX + "__APP_REVISION__";
const SHELL = new Set("__APP_SHELL__");

self.addEventListener('install', (event) => {
  const requests = [...SHELL].map(url => new Request(url, { cache: 'reload', credentials: 'omit' }));
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(requests)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then(names => Promise.all(names
    .filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
    .map(name => caches.delete(name)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin
      || request.headers.has('Authorization') || request.headers.has('Range')) return;
  const asset = url.pathname + url.search;
  if (!SHELL.has(asset)) return;
  event.respondWith(caches.open(CACHE_NAME).then(async cache => {
    const cached = await cache.match(asset);
    return cached || fetch(request);
  }));
});
