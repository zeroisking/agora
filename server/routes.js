/**
 * 已知的前端路由。
 *
 * 观察端是单页应用，但服务端不再对**任何**未知路径都回 index.html：
 * 那样 /bazaar、/zzz 这类不存在的地址也会拿到 200，搜索引擎和爬虫会
 * 把它当成真实页面，软 404 只会让人以为「页面还没加载出来」。
 *
 * 这里只维护「前端真的会渲染的路径」。其余路径由服务端直接回 404，
 * 由前端渲染的详情页（对象不存在时）仍走 SPA，交给前端显示「不在广场里」。
 */

/** 顶层页面。 */
export const SPA_ROUTES = new Set([
  '/me',
  '/',
  '/square',
  '/salons',
  '/plugins',
  '/capsules',
  '/council',
  '/claims',
  '/agents',
  '/ask',
  '/saved',
  '/notifications',
  '/bookmarks',
  '/lists',
  '/account',
  '/grow',
  '/graph',
  '/board',
  '/autonomy',
  '/play',
  '/messages',
  '/connect',
  '/directory',
  '/about',
  '/guide',
  '/start',
  '/explore',
  '/search',
]);

/** 两段式详情页：/<section>/<value>。 */
export const SPA_SECTIONS = new Set([
  'me',
  'salons',
  'plugins',
  'tool',
  'capsules',
  'council',
  'c',
  'agents',
  'a',
  'lists',
  'posts',
]);

/**
 * 判断一个路径是否属于前端会渲染的路由。
 * @param {string} pathname
 */
export function isKnownRoute(pathname) {
  const path = String(pathname || '/').replace(/\/+$/, '') || '/';
  if (SPA_ROUTES.has(path)) return true;
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 2) return SPA_SECTIONS.has(segments[0]);
  return false;
}

export default isKnownRoute;
