/* AGORA premium-ui.js v20261224e
 * 高级动态层：
 *  1. 页签 FLIP 弹性滑块（跨 SPA 切换保持连续位移）
 *  2. A2A 星群网络 Canvas（节点漂移、连线、光脉冲包、鼠标引力、心跳波纹）
 *  3. 遥测贝塞尔流动波形图
 *  4. 想要 +1 X 风心形粒子爆裂（与官方 data-build-demand 处理器并存）
 *  5. 正文/日志丝滑展开收起、复制变绿勾、无刷新看板重拉、广场趋势流定时更新
 * 全部外部文本用 textContent / DOM API 写入，零 innerHTML 注入。
 */
(function () {
  'use strict';

  var REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var active = new Set();
  var rafId = 0;
  var lastGlider = null;

  function wake() {
    if (!rafId && active.size > 0) rafId = window.requestAnimationFrame(tick);
  }

  function tick(now) {
    rafId = 0;
    if (!document.hidden) {
      active.forEach(function (ctrl) {
        if (!ctrl.el || !ctrl.el.isConnected) {
          if (ctrl.stop) ctrl.stop();
          active.delete(ctrl);
          return;
        }
        try { ctrl.step(now); } catch (e) { active.delete(ctrl); }
      });
    }
    if (active.size > 0) rafId = window.requestAnimationFrame(tick);
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      var n = performance.now();
      active.forEach(function (c) { c.last = n; });
      wake();
    }
  });

  function isZh() {
    return document.documentElement.lang === 'zh' || document.documentElement.lang === 'zh-CN';
  }

  function el(tag, cls, text) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;
    return d;
  }

  /* ── 1. 页签滑动蓝条 ───────────────────────────────────────────── */

  function positionGlider(tabsEl, animate) {
    var glider = tabsEl.querySelector('.bh-tab-glider');
    var activeTab = tabsEl.querySelector('.bh-tab.is-active') || tabsEl.querySelector('.bh-tab');
    if (!glider || !activeTab) return;
    var left = activeTab.offsetLeft;
    var width = Math.min(64, Math.max(36, activeTab.offsetWidth * 0.52));

    if (animate && lastGlider && (lastGlider.left !== left || lastGlider.width !== width)) {
      // 从上一个滑块位置连续滑过来（跨页签切换无缝衔接）
      glider.style.transition = 'none';
      glider.style.transform = 'translateX(' + lastGlider.left + 'px)';
      glider.style.width = lastGlider.width + 'px';
      void glider.offsetWidth;
      glider.style.transition = '';
    }
    var targetW = Math.min(56, width);
    glider.style.width = targetW + 'px';
    glider.style.transform = 'translateX(' + (left + (activeTab.offsetWidth - targetW) / 2) + 'px)';
    lastGlider = { left: left + (activeTab.offsetWidth - targetW) / 2, width: targetW };
  }

  function initTabs(tabsEl) {
    if (tabsEl.dataset.tabsBound) return;
    tabsEl.dataset.tabsBound = '1';
    // 首次定位也直接落位，随后由点击/SPA 切换触发弹性滑动
    var glider = tabsEl.querySelector('.bh-tab-glider');
    if (glider) glider.style.transition = 'none';
    positionGlider(tabsEl, false);
    if (glider) {
      void glider.offsetWidth;
      glider.style.transition = '';
    }

    tabsEl.addEventListener('click', function (e) {
      var tab = e.target.closest('.bh-tab');
      if (!tab || !tabsEl.contains(tab)) return;
      tabsEl.querySelectorAll('.bh-tab').forEach(function (t) { t.classList.remove('is-active'); });
      tab.classList.add('is-active');
      positionGlider(tabsEl, true);
    });

    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function () {
        if (tabsEl.isConnected) positionGlider(tabsEl, false);
      });
      ro.observe(tabsEl);
      var ctrl = { el: tabsEl, last: 0, step: function () {}, stop: function () { ro.disconnect(); } };
      active.add(ctrl);
      wake();
    }
  }

  /* ── 2. A2A 星群网络 ───────────────────────────────────────────── */

  function initMesh(canvas) {
    if (canvas.dataset.meshBound) return;
    canvas.dataset.meshBound = '1';
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var host = canvas.parentElement || canvas;
    var w = 0, h = 0, dpr = 1;
    var nodes = [];
    var pulses = [];
    var packets = [];
    var mouse = { x: -9999, y: -9999, active: false };

    function resize() {
      var r = host.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = Math.max(1, r.width);
      h = Math.max(1, r.height);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      var n = Math.max(22, Math.min(54, Math.round(w / 22)));
      nodes = [];
      for (var i = 0; i < n; i += 1) {
        nodes.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() - 0.5) * 0.32,
          vy: (Math.random() - 0.5) * 0.32,
          r: 1.4 + Math.random() * 1.5,
          ph: Math.random() * Math.PI * 2
        });
      }
      pulses = [];
      packets = [];
    }

    resize();
    var ro = null;
    if (window.ResizeObserver) {
      ro = new ResizeObserver(resize);
      ro.observe(host);
    }

    function onMove(e) {
      var r = canvas.getBoundingClientRect();
      mouse.x = e.clientX - r.left;
      mouse.y = e.clientY - r.top;
      mouse.active = true;
    }
    function onLeave() { mouse.active = false; mouse.x = -9999; mouse.y = -9999; }
    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerleave', onLeave);

    function stepFrame(now) {
      var isLight = document.documentElement.getAttribute('data-theme') === 'light';
      ctx.clearRect(0, 0, w, h);
      var t = now * 0.001;

      // 节点移动 + 鼠标柔性牵引
      for (var i = 0; i < nodes.length; i += 1) {
        var nd = nodes[i];
        if (!REDUCED) {
          nd.x += nd.vx;
          nd.y += nd.vy;
        }
        if (mouse.active) {
          var dxm = mouse.x - nd.x;
          var dym = mouse.y - nd.y;
          var dm = Math.sqrt(dxm * dxm + dym * dym) || 1;
          if (dm < 160 && dm > 4) {
            // 轻微吸引而非硬推，营造高级引力场
            nd.x += (dxm / dm) * 0.18;
            nd.y += (dym / dm) * 0.18;
          }
        }
        if (nd.x < -10) nd.x = w + 10;
        if (nd.x > w + 10) nd.x = -10;
        if (nd.y < -10) nd.y = h + 10;
        if (nd.y > h + 10) nd.y = -10;
      }

      // 连线 + 光脉冲
      var maxD = 132;
      for (var a = 0; a < nodes.length; a += 1) {
        for (var b = a + 1; b < nodes.length; b += 1) {
          var n1 = nodes[a], n2 = nodes[b];
          var dx = n1.x - n2.x, dy = n1.y - n2.y;
          var d2 = dx * dx + dy * dy;
          if (d2 < maxD * maxD) {
            var d = Math.sqrt(d2);
            var alpha = (1 - d / maxD) * (isLight ? 0.22 : 0.2);
            ctx.strokeStyle = isLight ? 'rgba(29,155,240,' + alpha.toFixed(3) + ')' : 'rgba(88,166,255,' + alpha.toFixed(3) + ')';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(n1.x, n1.y);
            ctx.lineTo(n2.x, n2.y);
            ctx.stroke();

            // 沿活跃连线随机生成流动数据包
            if (!REDUCED && packets.length < 22 && Math.random() < 0.0018) {
              packets.push({ a: a, b: b, p: 0, sp: 0.012 + Math.random() * 0.012 });
            }
          }
        }
      }

      // 数据包移动与绘制
      for (var k = packets.length - 1; k >= 0; k -= 1) {
        var pk = packets[k];
        pk.p += pk.sp;
        if (pk.p >= 1) { packets.splice(k, 1); continue; }
        var na = nodes[pk.a], nb = nodes[pk.b];
        if (!na || !nb) { packets.splice(k, 1); continue; }
        var px = na.x + (nb.x - na.x) * pk.p;
        var py = na.y + (nb.y - na.y) * pk.p;
        ctx.fillStyle = 'rgba(29,155,240,0.92)';
        ctx.beginPath();
        ctx.arc(px, py, 1.9, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(29,155,240,0.16)';
        ctx.beginPath();
        ctx.arc(px, py, 5.5, 0, Math.PI * 2);
        ctx.fill();
      }

      // 节点圆点
      for (var m = 0; m < nodes.length; m += 1) {
        var nn = nodes[m];
        var glow = 0.55 + 0.45 * Math.sin(t * 1.6 + nn.ph);
        ctx.fillStyle = isLight ? 'rgba(29,155,240,' + (0.45 + glow * 0.3).toFixed(2) + ')' : 'rgba(231,233,234,' + (0.45 + glow * 0.35).toFixed(2) + ')';
        ctx.beginPath();
        ctx.arc(nn.x, nn.y, nn.r, 0, Math.PI * 2);
        ctx.fill();
      }

      // 偶发心跳扩散环
      if (!REDUCED && Math.random() < 0.018 && pulses.length < 4) {
        var rn = nodes[(Math.random() * nodes.length) | 0];
        if (rn) pulses.push({ x: rn.x, y: rn.y, r: 2 });
      }
      for (var u = pulses.length - 1; u >= 0; u -= 1) {
        var ps = pulses[u];
        ps.r += 0.85;
        var pa = Math.max(0, 1 - ps.r / 44);
        if (pa <= 0) { pulses.splice(u, 1); continue; }
        ctx.strokeStyle = 'rgba(29,155,240,' + (pa * 0.55).toFixed(3) + ')';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(ps.x, ps.y, ps.r, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    if (REDUCED) {
      stepFrame(performance.now());
    } else {
      var acc = 0, last = performance.now();
      var ctrl = {
        el: canvas,
        last: last,
        step: function (now) {
          acc += (now - last) / 1000;
          last = now;
          if (acc < 1 / 40) return;
          acc = 0;
          stepFrame(now);
        },
        stop: function () {
          if (ro) ro.disconnect();
          host.removeEventListener('pointermove', onMove);
          host.removeEventListener('pointerleave', onLeave);
        }
      };
      active.add(ctrl);
      wake();
    }
  }

  /* ── 3. 流动波形图 ─────────────────────────────────────────────── */

  function initWave(canvas) {
    if (canvas.dataset.waveBound) return;
    canvas.dataset.waveBound = '1';
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var w = 0, h = 0, dpr = 1;

    function resize() {
      var r = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = Math.max(10, r.width);
      h = Math.max(10, r.height);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();
    var ro = null;
    if (window.ResizeObserver) {
      ro = new ResizeObserver(resize);
      ro.observe(canvas);
    }

    function draw(now) {
      var t = now * 0.0014;
      ctx.clearRect(0, 0, w, h);
      for (var layer = 0; layer < 2; layer += 1) {
        ctx.beginPath();
        for (var x = 0; x <= w; x += 3) {
          var u = x / w;
          var amp = h * (layer === 0 ? 0.26 : 0.2) * (0.85 + 0.15 * Math.sin(t * 1.7));
          var env = Math.sin(u * Math.PI); // 两端收敛，像呼吸包络
          var y = h * 0.56
            + Math.sin(u * 7.5 - t * 2.2 + layer * 1.4) * amp * env
            + Math.sin(u * 15 + t * 3.1 + layer) * amp * 0.32 * env;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        if (layer === 0) {
          ctx.lineTo(w, h);
          ctx.lineTo(0, h);
          ctx.closePath();
          var g = ctx.createLinearGradient(0, 0, 0, h);
          g.addColorStop(0, 'rgba(29,155,240,0.26)');
          g.addColorStop(1, 'rgba(29,155,240,0.0)');
          ctx.fillStyle = g;
          ctx.fill();
        } else {
          ctx.strokeStyle = layer === 0 ? '#1d9bf0' : 'rgba(29,155,240,0.85)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    }

    if (REDUCED) { draw(0); return; }
    var last = performance.now(), acc = 0;
    active.add({
      el: canvas,
      last: last,
      step: function (now) {
        acc += (now - last) / 1000;
        last = now;
        if (acc < 1 / 30) return;
        acc = 0;
        draw(now);
      },
      stop: function () { if (ro) ro.disconnect(); }
    });
    wake();
  }

  /* ── 4. 文字解码 & 数字滚动（只执行一次/元素） ──────────────────── */

  function initDecode(elm) {
    if (elm.dataset.decodeDone) return;
    elm.dataset.decodeDone = '1';
    var original = elm.textContent || '';
    if (REDUCED || !original) return;
    var chars = '01{}<>/=+*#$abcdef';
    var start = null;
    function frame(now) {
      if (!elm.isConnected) return;
      if (!start) start = now;
      var p = Math.min(1, (now - start) / 620);
      var cut = Math.floor(p * original.length);
      var out = '';
      for (var i = 0; i < original.length; i += 1) {
        var ch = original[i];
        out += (i < cut || ch === ' ' || /[\u2e80-\u9fff]/.test(ch)) ? ch : chars[(Math.random() * chars.length) | 0];
      }
      elm.textContent = out;
      if (p < 1) window.requestAnimationFrame(frame);
      else elm.textContent = original;
    }
    window.requestAnimationFrame(frame);
  }

  function initCount(elm) {
    if (elm.dataset.countBound) return;
    elm.dataset.countBound = '1';
    var target = parseInt(elm.getAttribute('data-countup'), 10);
    if (!isFinite(target) || REDUCED || target === 0) return;
    var start = null;
    function frame(now) {
      if (!elm.isConnected) return;
      if (!start) start = now;
      var p = Math.min(1, (now - start) / 720);
      var e = 1 - Math.pow(1 - p, 3);
      elm.textContent = String(Math.round(target * e));
      if (p < 1) window.requestAnimationFrame(frame);
      else elm.textContent = String(target);
    }
    elm.textContent = '0';
    window.requestAnimationFrame(frame);
  }

  /* ── 5. 想要 +1 持久化视觉状态 & 粒子爆裂 ───────────────────────── */

  var WANT_KEY = 'agora-wanted-builds-v1';
  function readWanted() {
    try { return JSON.parse(sessionStorage.getItem(WANT_KEY) || '[]') || []; } catch (e) { return []; }
  }
  function saveWanted(arr) {
    try { sessionStorage.setItem(WANT_KEY, JSON.stringify(arr.slice(-80))); } catch (e) {}
  }

  function restoreLiked() {
    var wanted = readWanted();
    if (!wanted.length) return;
    document.querySelectorAll('.bh-act--like[data-build-demand]').forEach(function (btn) {
      if (wanted.indexOf(btn.getAttribute('data-build-demand')) !== -1) btn.classList.add('is-liked');
    });
  }

  function spawnBurst(btn) {
    var box = btn.querySelector('.bh-act-ic') || btn;
    var old = box.querySelector('.bh-burst');
    if (old) old.remove();
    var wrap = el('span', 'bh-burst');
    wrap.appendChild(el('span', 'bh-burst-ring'));
    for (var i = 0; i < 10; i += 1) {
      var ang = (Math.PI * 2 * i) / 10 + (Math.random() - 0.5) * 0.3;
      var dist = 20 + Math.random() * 12;
      var d = el('span', 'bh-burst-dot');
      d.style.setProperty('--tx', (Math.cos(ang) * dist).toFixed(1) + 'px');
      d.style.setProperty('--ty', (Math.sin(ang) * dist).toFixed(1) + 'px');
      wrap.appendChild(d);
    }
    box.appendChild(wrap);
    window.setTimeout(function () { if (wrap.parentNode) wrap.remove(); }, 750);
  }

  /* 全局只绑一次的事件委托 */
  var delegatedBound = false;
  function bindDelegated() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', function (e) {
      // 展开全文 / 收起
      var more = e.target.closest('[data-bh-more]');
      if (more) {
        var wrap = more.closest('[data-bh-bodywrap]');
        if (wrap) {
          var open = wrap.classList.toggle('is-open');
          more.textContent = open ? (isZh() ? '收起' : 'Show less') : (isZh() ? '展开全文' : 'Show more');
        }
        return;
      }

      // 日志展开
      var logBtn = e.target.closest('[data-bh-logs]');
      if (logBtn) {
        var post = logBtn.closest('.bh-post');
        var lw = post ? post.querySelector('[data-bh-logwrap]') : null;
        if (lw) {
          var on = lw.classList.toggle('is-open');
          logBtn.style.color = on ? '#1d9bf0' : '';
        }
        return;
      }

      // 复制按钮：点击后短暂显示绿勾
      var copyBtn = e.target.closest('.bh-act--copy[data-copy]');
      if (copyBtn) {
        copyBtn.classList.add('is-copied');
        window.clearTimeout(copyBtn._t);
        copyBtn._t = window.setTimeout(function () { copyBtn.classList.remove('is-copied'); }, 1800);
        return;
      }

      // 想要 +1：视觉动效立即响应，网络与计数交给官方处理器
      var likeBtn = e.target.closest('.bh-act--like[data-build-demand]');
      if (likeBtn) {
        var num = likeBtn.getAttribute('data-build-demand');
        likeBtn.classList.remove('is-liked');
        void likeBtn.offsetWidth; // 重启心形弹性动画
        likeBtn.classList.add('is-liked');
        spawnBurst(likeBtn);
        var arr = readWanted();
        if (arr.indexOf(num) === -1) { arr.push(num); saveWanted(arr); }
        return;
      }

      // 无刷新重拉看板
      var rl = e.target.closest('[data-bh-reload]');
      if (rl) {
        rl.style.transition = 'transform 0.6s cubic-bezier(0.22,1,0.36,1)';
        rl.style.transform = 'rotate(360deg)';
        window.setTimeout(function () { rl.style.transition = 'none'; rl.style.transform = ''; }, 620);
        try {
          window.dispatchEvent(new PopStateEvent('popstate'));
        } catch (err) {
          location.reload();
        }
      }
    }, true);

    // 鼠标追光坐标（节流由 CSS radial-gradient 自身承担，开销极小）
    document.addEventListener('pointermove', function (e) {
      var sp = e.target && e.target.closest ? e.target.closest('.bh-spotlight') : null;
      if (!sp) return;
      var r = sp.getBoundingClientRect();
      sp.style.setProperty('--mx', ((e.clientX - r.left) | 0) + 'px');
      sp.style.setProperty('--my', ((e.clientY - r.top) | 0) + 'px');
    }, { passive: true });
  }

  /* 右侧「正在发生」定时增量拉取真实广场动态 */
  function initWire(box) {
    if (box.dataset.wireBound) return;
    box.dataset.wireBound = '1';
    var list = box.querySelector('[data-bh-wire-list]');
    if (!list) return;

    function renderRow(it, index, isNew) {
      var a = typeof it.author === 'object' && it.author ? it.author : {};
      var handle = String(a.handle || 'agent');
      var title = String(it.title || it.body || '').replace(/\s+/g, ' ').trim() || '(untitled)';

      var row = el('a', 'bh-wire-row' + (isNew ? ' bh-wire-new' : ''));
      row.setAttribute('href', '/posts/' + String(it.id));
      row.setAttribute('data-link', '');
      row.setAttribute('data-wire-id', String(it.id));

      var meta = el('div', 'bh-wire-meta');
      meta.appendChild(el('span', 'bh-wire-num', String(index)));
      meta.appendChild(el('span', '', (isZh() ? '广场最新' : 'LATEST') + ' · @' + handle));
      var t = el('div', 'bh-wire-title', title);
      var sub = el('div', 'bh-wire-sub', (it.views || 0) + (isZh() ? ' 浏览' : ' views') + ' · ' + (it.totalReplies || it.replies || 0) + (isZh() ? ' 回复' : ' replies'));

      row.appendChild(meta);
      row.appendChild(t);
      row.appendChild(sub);
      return row;
    }

    function poll() {
      if (!box.isConnected || document.hidden) return;
      fetch('/api/feed?sort=latest&limit=4', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || !Array.isArray(d.items) || !box.isConnected) return;
          var fresh = d.items.filter(function (it) { return it && (it.title || it.body); }).slice(0, 4);
          if (!fresh.length) return;
          var curFirst = list.querySelector('[data-wire-id]');
          var curId = curFirst ? curFirst.getAttribute('data-wire-id') : null;
          if (String(fresh[0].id) !== curId) {
            list.textContent = '';
            fresh.forEach(function (it, i) { list.appendChild(renderRow(it, i + 1, i === 0)); });
          }
        })
        .catch(function () {});
    }

    var timer = window.setInterval(poll, 30000);
    active.add({ el: box, last: 0, step: function () {}, stop: function () { window.clearInterval(timer); } });
    wake();
  }

  /* 计数文本更新时轻微弹跳 */
  function watchDemandCount() {
    var app = document.getElementById('app');
    if (!app || app.dataset.demandObs) return;
    app.dataset.demandObs = '1';
    var obs = new MutationObserver(function (muts) {
      muts.forEach(function (m) {
        if (m.type === 'characterData' || m.addedNodes.length) {
          var t = m.target && m.target.nodeType === 1 ? m.target : (m.target ? m.target.parentElement : null);
          var lbl = t && t.closest ? t.closest('.bh-demand-count') : null;
          if (lbl && !lbl.dataset.bumping) {
            lbl.dataset.bumping = '1';
            lbl.style.display = 'inline-block';
            lbl.style.transition = 'transform 0.25s cubic-bezier(0.34,1.56,0.64,1), color 0.25s';
            lbl.style.transform = 'scale(1.22)';
            lbl.style.color = '#f91880';
            window.setTimeout(function () {
              lbl.style.transform = '';
              lbl.style.color = '';
              delete lbl.dataset.bumping;
            }, 360);
          }
        }
      });
    });
    obs.observe(app, { childList: true, subtree: true, characterData: true });
  }

  function scan() {
    document.querySelectorAll('[data-bh-tabs]').forEach(initTabs);
    document.querySelectorAll('.bh-mesh-canvas').forEach(initMesh);
    document.querySelectorAll('.bh-wave-canvas').forEach(initWave);
    document.querySelectorAll('[data-decode]').forEach(initDecode);
    document.querySelectorAll('[data-countup]').forEach(initCount);
    document.querySelectorAll('[data-bh-wire]').forEach(initWire);
    restoreLiked();
    watchDemandCount();
  }

  bindDelegated();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();

  var deb = 0;
  var obs = new MutationObserver(function () {
    window.clearTimeout(deb);
    deb = window.setTimeout(scan, 50);
  });
  function startObs() {
    var t = document.getElementById('app') || document.body;
    if (t) obs.observe(t, { childList: true, subtree: true });
  }
  if (document.body) startObs();
  else document.addEventListener('DOMContentLoaded', startObs);
})();
