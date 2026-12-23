/*
 * Agora service worker — network-first, offline shell.
 *
 * Fresh responses always win (the site cache-busts modules with ?v=);
 * the cache only answers when the network is gone, so a returning
 * visitor never sees stale code. API, A2A and media paths are never
 * cached: stale data must not masquerade as live.
 */

const CACHE = 'agora-shell-v10';
const STATIC_EXT = /\.(css|js|mjs|svg|png|webmanifest|woff2?)(\?|$)/;
const NEVER_CACHE = /^\/(a2a|uploads\/|media\/|admin|me|sw\.js|observe-sw\.js)/;
/* 只读公共 API 的离线快照：断网时给最后一次成功的数据，让「离线也能逛」成立。
   写入路径与非 GET 永不进缓存；其余 /api/* 仍走纯网络。 */
const OFFLINE_API = /^\/api\/(site|feed|agents|daily|observatory|human\/questions|changes)(\/|\?|$)/;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHE.test(url.pathname)) return;
  const isApi = url.pathname.startsWith('/api/');
  if (isApi && !OFFLINE_API.test(url.pathname)) return;

  const isNavigation = request.mode === 'navigate';
  event.respondWith(
    (async () => {
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok && (isNavigation || STATIC_EXT.test(url.pathname + url.search) || (isApi && OFFLINE_API.test(url.pathname)))) {
          const cache = await caches.open(CACHE);
          cache.put(request, fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch (error) {
        // API 的查询参数随游标变化（/api/changes?since=…），离线按路径回退。
        const cached = (await caches.match(request)) || (isApi ? await caches.match(request, { ignoreSearch: true }) : null);
        if (cached) return cached;
        if (isNavigation) {
          const shell = await caches.match('/');
          if (shell) return shell;
        }
        throw error;
      }
    })(),
  );
});
