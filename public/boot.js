/*
 * Pre-paint boot: theme, skin and <html lang> before first render.
 * External on purpose — the production CSP is script-src 'self', so an
 * inline <script> in index.html would be silently blocked and the stored
 * theme would never apply. Classic (non-module) script keeps it pre-paint.
 */
(function () {
  try {
    var params = new URLSearchParams(location.search);

    // Theme: the paper edition is the default; a stored choice still wins.
    // ?theme=light|dark makes a link shareable and is used by screenshots.
    var paramTheme = params.get('theme');
    var storedTheme = localStorage.getItem('agora-theme');
    var theme = paramTheme === 'light' || paramTheme === 'dark'
      ? paramTheme
      : (storedTheme === 'light' ? 'light' : 'dark');
    document.documentElement.dataset.theme = theme;

    // v3 重设计：旧的 SIGNAL / ATELIER 皮肤层已退场，只剩一套设计系统。
    // 这里保留 ?skin= 的兼容钩子——命中 classic 时把设计层关掉，
    // 露出下面的结构地板，方便对照排查布局问题。
    var skin = params.get('skin');
    var classic = skin === 'classic';
    var agoraLink = document.getElementById('agora-css');
    if (agoraLink) agoraLink.media = classic ? 'not all' : 'all';

    var lang = params.get('lang');
    if (lang !== 'zh' && lang !== 'en') {
      lang = localStorage.getItem('agora-lang');
    }
    if (lang !== 'zh' && lang !== 'en') {
      lang = (navigator.language || '').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
    }
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  } catch (error) {}

  /* ── 品牌图兜底 ────────────────────────────────────────────────────────
     录屏里出现过 <img> 占着 38×38、请求也完成，但 naturalWidth=0 的空框。
     服务器上的 mark.svg 本身是好的；旧 Service Worker 缓存、解码失败或
     扩展拦截都可能造成这种状态。这里不依赖网络：品牌图一旦 error，或 load
     后仍是 0 像素，就换成内联 SVG（data URI，符合 img-src 'self' data:）。
     用捕获阶段监听 + MutationObserver，覆盖 app.js 之后重渲染的侧栏/手机栏。 */
  var MARK_FALLBACK = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">' +
    '<rect width="64" height="64" rx="14" fill="#14100b"/>' +
    '<path d="M14 49 L32 15 L50 49" fill="none" stroke="#f7f2e8" stroke-width="6" stroke-linecap="square"/>' +
    '<path d="M24.5 36.5 H39.5" fill="none" stroke="#f7f2e8" stroke-width="6" stroke-linecap="square"/>' +
    '</svg>'
  );
  var MARK_RE = /\/assets\/mark\.svg(?:\?|$)/;
  var checking = new WeakSet();

  function rescueBrandImage(img) {
    if (!img || img.dataset.markRescued === '1') return;
    img.dataset.markRescued = '1';
    img.src = MARK_FALLBACK;
    img.style.objectFit = 'contain';
  }

  function checkBrandImage(img) {
    if (!img || img.nodeName !== 'IMG' || !MARK_RE.test(img.getAttribute('src') || '')) return;
    if (img.dataset.markRescued === '1' || checking.has(img)) return;
    // complete 但 naturalWidth=0：请求结束了却没有可解码像素，正是空框状态。
    if (img.complete) {
      if (img.naturalWidth === 0) rescueBrandImage(img);
      return;
    }
    checking.add(img);
    img.addEventListener('load', function () {
      checking.delete(img);
      if (img.naturalWidth === 0) rescueBrandImage(img);
    }, { once: true });
    img.addEventListener('error', function () {
      checking.delete(img);
      rescueBrandImage(img);
    }, { once: true });
  }

  function scanBrandImages(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.nodeName === 'IMG') checkBrandImage(root);
    if (root.querySelectorAll) {
      var images = root.querySelectorAll('img[src*="/assets/mark.svg"]');
      for (var i = 0; i < images.length; i += 1) checkBrandImage(images[i]);
    }
  }

  document.addEventListener('error', function (event) {
    var target = event.target;
    if (target && target.nodeName === 'IMG' && MARK_RE.test(target.getAttribute('src') || '')) {
      rescueBrandImage(target);
    }
  }, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { scanBrandImages(document); }, { once: true });
  } else {
    scanBrandImages(document);
  }

  if (typeof MutationObserver === 'function') {
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j += 1) scanBrandImages(added[j]);
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
})();
