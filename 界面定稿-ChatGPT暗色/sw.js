'use strict';

// Cache only three public, generic resources. Never cache the workbench HTML,
// scripts, API responses, pairing pages, credentials, drafts, or conversations.
const CACHE_PREFIX = 'aimix-offline-';
const CACHE_NAME = CACHE_PREFIX + 'v1';
const OFFLINE_FILES = Object.freeze([
  Object.freeze({ path: '/offline.html', type: 'text/html' }),
  Object.freeze({ path: '/src/offline.css', type: 'text/css' }),
  Object.freeze({ path: '/assets/app-icon.svg', type: 'image/svg+xml' }),
]);

function assetUrl(file) { return new URL(file.path, self.location.origin).href; }

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      for (const file of OFFLINE_FILES) {
        try {
          const url = assetUrl(file);
          const response = await fetch(new Request(url, { credentials: 'omit', cache: 'no-store', redirect: 'error' }));
          const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          if (response.status === 200 && !response.redirected && type === file.type) await cache.put(url, response);
        } catch { /* A missing offline asset must not affect online operation. */ }
      }
    } catch { /* Private mode/quota errors leave the workbench network-only. */ }
  })());
  // Deliberately no skipWaiting: do not replace a page's worker mid-session.
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map(key => caches.delete(key)));
    } catch { /* Storage cleanup is optional. */ }
  })());
  // Deliberately no clients.claim: retain the browser's normal lifecycle.
});

async function cachedAsset(file) {
  try { return await (await caches.open(CACHE_NAME)).match(assetUrl(file)); }
  catch { return null; }
}

async function offlinePage() {
  const cached = await cachedAsset(OFFLINE_FILES[0]);
  if (cached) return cached;
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AImix · 连接暂不可用</title><h1>连接暂不可用</h1><p>连接恢复后，请刷新页面。</p></html>', {
    status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  // All writes bypass this worker entirely: no body reads, queues, or retries.
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') ||
      url.pathname === '/gateway' || url.pathname.startsWith('/gateway/')) return;

  const asset = !url.search && OFFLINE_FILES.find(file => file.path === url.pathname);
  if (asset) {
    event.respondWith((async () => (await cachedAsset(asset)) || fetch(request, { cache: 'no-store' }))());
    return;
  }
  if (request.mode === 'navigate') {
    // Successful HTML responses are never put into any cache. Only a network
    // exception gets the static fallback; HTTP errors/auth redirects stay real.
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(offlinePage));
  }
});
