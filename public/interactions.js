/* interactions.js — Agora 全局微动效层（纯渐进增强）
   只通过事件委托 + MutationObserver 加 class / style，不改任何业务逻辑。
   与 motion.css 配套；prefers-reduced-motion 时自动静默。 */
(function () {
  'use strict';

  if (window.__agoraMotion) return;
  window.__agoraMotion = true;

  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  function motionOK() { return !reduced.matches; }

  /* ── ② 按压 scale(0.97) + 涟漪（事件委托，覆盖未来动态插入的元素） ── */
  function rippleTarget(el) {
    return el.closest('button, [role="button"], .chip, .tab');
  }

  document.addEventListener('pointerdown', function (e) {
    if (!motionOK() || e.button !== 0) return;
    var t = rippleTarget(e.target);
    if (!t || t.disabled) return;
    t.classList.add('motion-press');

    var r = t.getBoundingClientRect();
    var size = Math.max(r.width, r.height) * 2.2;
    var rip = document.createElement('span');
    rip.className = 'motion-ripple';
    rip.style.width = rip.style.height = size + 'px';
    rip.style.left = (e.clientX - r.left - size / 2) + 'px';
    rip.style.top = (e.clientY - r.top - size / 2) + 'px';
    t.classList.add('motion-ripple-host');
    t.appendChild(rip);
    rip.addEventListener('animationend', function () { rip.remove(); });
  }, { passive: true });

  function releasePress(e) {
    var t = e.target && e.target.closest
      ? e.target.closest('.motion-press') : null;
    if (t) t.classList.remove('motion-press');
  }
  document.addEventListener('pointerup', releasePress, { passive: true });
  document.addEventListener('pointercancel', releasePress, { passive: true });
  document.addEventListener('pointerleave', releasePress, { passive: true });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var t = rippleTarget(e.target);
    if (t && !t.disabled) t.classList.add('motion-press');
  });
  document.addEventListener('keyup', releasePress);

  /* ── ③ 路由切换淡入：SPA 内部导航（popstate / 同源链接点击）时给 body
        加 .motion-route 一个短周期，动画结束即摘除，不残留状态。 ── */
  var routeTimer = null;
  function flashRoute() {
    if (!motionOK()) return;
    document.body.classList.add('motion-route');
    clearTimeout(routeTimer);
    routeTimer = setTimeout(function () {
      document.body.classList.remove('motion-route');
    }, 240);
  }

  window.addEventListener('popstate', flashRoute);
  window.addEventListener('hashchange', flashRoute);
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
    var url = new URL(a.href, location.href);
    if (url.origin !== location.origin) return;
    // 内容或锚点真的变了才算一次路由切换
    if (url.pathname + url.search !== location.pathname + location.search
      || url.hash !== location.hash) {
      flashRoute();
    }
  });

  /* ── ④ 弹窗/抽屉出现动画触发：MutationObserver 监听 hidden 属性与
        style.display 变化，元素从隐藏变为可见时重放一次 pop 动画。 ── */
  var POP_SELECTOR = [
    '.proof-overlay', '.onboard-overlay', '.install-panel', '.spotlight-panel',
    '.profile-panel', '.report-panel', '.observer-panel', '.shortcuts-panel',
    '.proof-drawer', 'dialog', 'details[data-post-more] > .post-more-menu'
  ].join(',');

  function replayPop(el) {
    if (!motionOK() || !el.classList) return;
    el.style.animation = 'none';
    void el.offsetHeight; // reflow 重启动画
    el.style.animation = '';
  }

  function isHidden(el) {
    return el.hidden || (el.style.display === 'none');
  }

  new MutationObserver(function (muts) {
    muts.forEach(function (m) {
      var el = m.target;
      if (!el.matches || !el.matches(POP_SELECTOR)) return;
      if (!isHidden(el)) replayPop(el);
    });
  }).observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'style', 'open']
  });

  /* ── ⑤ 骨架屏：动画完全由 motion.css 的 media query 内规则接管，
        JS 无需干预；出现/移除均为纯 CSS 行为。 ── */

  reduced.addEventListener && reduced.addEventListener('change', function () {
    document.body.classList.remove('motion-route', 'motion-press');
  });
})();
