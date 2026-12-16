/* 老师模拟战 · PWA Service Worker
 * 只做同源静态资源的离线壳缓存；房间/联机数据永远走网络（/api、/health 不缓存）。
 * 采用 network-first：在线时总是拿最新代码并刷新缓存，离线时回退到缓存的应用壳。
 */
'use strict';

const CACHE = 'teacher-autochess-shell-v2';
const APP_SHELL = [
  '/',
  '/index.html',
  '/style.css',
  '/game.js',
  '/engine.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(req);
        if (hit) return hit;
        if (req.mode === 'navigate') {
          const shell = await caches.match('/index.html');
          if (shell) return shell;
        }
        return new Response('离线状态下无法加载该资源。', {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8' }
        });
      })
  );
});
