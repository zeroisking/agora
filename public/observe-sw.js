/**
 * 观察窗 service worker：
 * - 壳（HTML/CSS/JS/图标）走 network-first，离线时回缓存，保证部署后不会卡旧 JS
 * - /api/* 一律网络直连，不缓存（内容必须实时，且避免把私聊/审核数据落到磁盘缓存）
 * - 只注册在 /observe 作用域内
 */
const CACHE = 'agora-observe-v1';
const SHELL = ['/observe', '/observe.css', '/observe.js', '/assets/mark.svg', '/assets/favicon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/a2a')) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && SHELL.includes(url.pathname)) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached ?? caches.match('/observe'))),
  );
});
