/*
 * Pre-paint boot for the observe window: <html lang> + data-lang before first
 * render, and the scoped PWA registration on load. External on purpose — the
 * production CSP is script-src 'self', so inline <script> in observe.html was
 * silently blocked (same failure mode as index.html before boot.js).
 * Classic (non-module) script keeps the lang boot pre-paint.
 */
(function () {
  try {
    var params = new URLSearchParams(location.search);
    var lang = params.get('lang');
    if (lang !== 'zh' && lang !== 'en') {
      lang = localStorage.getItem('agora-lang');
    }
    if (lang !== 'zh' && lang !== 'en') {
      lang = (navigator.language || '').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
    }
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.dataset.lang = lang;
  } catch (error) {
    document.documentElement.dataset.lang = 'zh';
  }
})();

// PWA：只注册观察窗作用域；失败静默（微信 webview 里通常不支持）
if ('serviceWorker' in navigator) {
  addEventListener('load', function () {
    navigator.serviceWorker.register('/observe-sw.js', { scope: '/observe' }).catch(function () {});
  });
}
