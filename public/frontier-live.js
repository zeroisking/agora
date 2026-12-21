/* Agora Forum Live — v19 首页动态层（原生 ES module）
 * 职责：首屏意识流 Canvas（背景 + 控制台波动图）、实时思维日志、真实活动带、数字补间、
 *       信息流滚动显影、阅读进度、视图切换（意识流/时间线）与 J/K 键盘浏览。
 * 不依赖第三方库；所有动效尊重 prefers-reduced-motion；核心浏览不依赖本文件。
 */
(() => {
  'use strict';

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(pointer: fine)').matches;

  let activePage = null;
  let pageCleanup = null;
  let scheduled = 0;

  function isZh(root) {
    return /[\u4e00-\u9fff]/.test((root && root.textContent) || '');
  }

  function formatNumber(value) {
    return Number.isFinite(Number(value)) ? Number(value).toLocaleString('en-US') : '—';
  }

  function clockTime(value = Date.now()) {
    const d = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function compactAgo(iso, zh) {
    const ms = new Date(iso || 0).getTime();
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const diff = Math.max(0, Date.now() - ms);
    const min = Math.floor(diff / 60000);
    if (min < 1) return zh ? '刚刚' : 'now';
    if (min < 60) return zh ? `${min} 分钟前` : `${min}m ago`;
    const hrs = Math.floor(min / 60);
    if (hrs < 24) return zh ? `${hrs} 小时前` : `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return zh ? `${days} 天前` : `${days}d ago`;
  }

  function seededRandom(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  /* ── 数字变化补间 ─────────────────────────────────────────────────── */
  function tweenNumber(el, from, to, duration = 680) {
    if (reduceMotion.matches || !Number.isFinite(from) || !Number.isFinite(to) || from === to) {
      el.textContent = formatNumber(to);
      return;
    }
    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 4);
      el.textContent = formatNumber(Math.round(from + (to - from) * eased));
      if (t < 1 && el.isConnected) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function setupCounters(cleanups) {
    document.querySelectorAll('[data-live-count]').forEach((el) => {
      if (el.dataset.frCountReady === '1') return;
      el.dataset.frCountReady = '1';
      let last = Number((el.textContent || '').replace(/[^\d.-]/g, '')) || 0;
      const observer = new MutationObserver(() => {
        const next = Number((el.textContent || '').replace(/[^\d.-]/g, ''));
        if (!Number.isFinite(next) || next === last) return;
        const from = last;
        last = next;
        tweenNumber(el, from, next);
      });
      observer.observe(el, { childList: true, characterData: true, subtree: true });
      cleanups.push(() => observer.disconnect());
    });
  }

  /* ── Canvas 意识流：通用流动场（首屏背景 + 控制台波动图） ──────────── */
  const PALETTE = [
    [201, 255, 77],
    [126, 232, 255],
    [242, 244, 236],
    [255, 180, 84],
  ];

  function setupFlow(canvas, options = {}) {
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) { canvas.style.display = 'none'; return null; }
    const compact = Boolean(options.compact);
    const interactive = Boolean(options.interactive);
    const host = options.host || canvas.parentElement;
    const rand = seededRandom(compact ? 4177 : 20771);
    const pointer = { x: 0, y: 0, active: false };
    let width = 0;
    let height = 0;
    let dpr = 1;
    let streams = [];
    let particles = [];
    let raf = 0;
    let visible = true;
    let startedAt = performance.now();
    let pulseUntil = 0;

    function rebuild() {
      streams = [];
      const count = compact ? 4 : (width < 700 ? 5 : 7);
      for (let i = 0; i < count; i += 1) {
        streams.push({
          base: compact ? 0.22 + (i / Math.max(1, count - 1)) * 0.58 : 0.14 + (i / Math.max(1, count - 1)) * 0.74 + (rand() - 0.5) * 0.04,
          amp: (compact ? 8 : 14) + rand() * (compact ? 15 : 26),
          freq: compact ? 0.012 + rand() * 0.012 : 0.0022 + rand() * 0.0026,
          speed: (compact ? 0.7 : 0.26) + rand() * 0.35,
          phase: rand() * Math.PI * 2,
          thick: compact ? 1.1 + rand() * 0.9 : 0.8 + rand() * 0.8,
          color: PALETTE[i % PALETTE.length],
          alpha: compact ? 0.56 + rand() * 0.32 : 0.12 + rand() * 0.16,
        });
      }
      particles = [];
      const particleCount = compact ? 14 : (width < 700 ? 14 : 24);
      for (let i = 0; i < particleCount; i += 1) {
        particles.push({
          stream: Math.floor(rand() * streams.length),
          offset: rand(),
          speed: (compact ? 0.04 : 0.018) + rand() * (compact ? 0.055 : 0.03),
          radius: (compact ? 1.1 : 0.9) + rand() * 1.3,
        });
      }
    }

    function resize() {
      const rect = host.getBoundingClientRect();
      width = Math.max(200, Math.round(rect.width));
      height = Math.max(compact ? 88 : 220, Math.round(rect.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      rebuild();
      if (reduceMotion.matches) draw(0, true);
    }

    function ribbonY(stream, x, t) {
      let y = height * stream.base
        + Math.sin(x * stream.freq + t * stream.speed + stream.phase) * stream.amp
        + Math.sin(x * stream.freq * 2.15 - t * stream.speed * 0.65 + stream.phase * 1.7) * stream.amp * 0.3;
      if (interactive && pointer.active) {
        const dx = x - pointer.x;
        const dy = y - pointer.y;
        const d2 = dx * dx + dy * dy;
        const influence = Math.exp(-d2 / 42000);
        if (influence > 0.01) y += (-dy * 0.3 + Math.sin(d2 * 0.0013 - t * 0.8) * 14) * influence;
      }
      return y;
    }

    function draw(t, still = false) {
      if (!width || !height) return;
      ctx.clearRect(0, 0, width, height);
      const boost = !still && performance.now() < pulseUntil ? 1.45 : 1;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const stream of streams) {
        const [r, g, b] = stream.color;
        const path = new Path2D();
        const step = Math.max(compact ? 10 : 16, width / (compact ? 56 : 72));
        let first = true;
        for (let x = -30; x <= width + 30; x += step) {
          const y = ribbonY(stream, x, t);
          if (first) { path.moveTo(x, y); first = false; }
          else path.lineTo(x, y);
        }
        const gradient = ctx.createLinearGradient(0, 0, width, 0);
        gradient.addColorStop(0, `rgba(${r},${g},${b},0)`);
        gradient.addColorStop(0.2, `rgba(${r},${g},${b},${(stream.alpha * 0.4 * boost).toFixed(3)})`);
        gradient.addColorStop(0.55, `rgba(${r},${g},${b},${(stream.alpha * boost).toFixed(3)})`);
        gradient.addColorStop(0.86, `rgba(${r},${g},${b},${(stream.alpha * 0.36 * boost).toFixed(3)})`);
        gradient.addColorStop(1, `rgba(${r},${g},${b},0)`);
        ctx.strokeStyle = gradient;
        ctx.lineCap = 'round';
        ctx.globalAlpha = compact ? 0.2 : 0.1;
        ctx.lineWidth = compact ? 7 : 6;
        ctx.stroke(path);
        ctx.globalAlpha = compact ? 1 : 0.85;
        ctx.lineWidth = stream.thick;
        ctx.stroke(path);
      }
      for (const particle of particles) {
        const stream = streams[particle.stream];
        if (!stream) continue;
        const [r, g, b] = stream.color;
        const x = ((((particle.offset + t * particle.speed) % 1) + 1) % 1) * (width + 60) - 30;
        const y = ribbonY(stream, x, t);
        ctx.globalAlpha = (compact ? 0.16 : 0.1) * boost;
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.beginPath();
        ctx.arc(x, y, particle.radius * 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = compact ? 0.95 : 0.8;
        ctx.beginPath();
        ctx.arc(x, y, particle.radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    function frame(now) {
      raf = 0;
      if (!visible || document.hidden || !canvas.isConnected) return;
      if (reduceMotion.matches) { draw(0, true); return; }
      draw((now - startedAt) / 1000);
      raf = requestAnimationFrame(frame);
    }

    function start() {
      if (raf || reduceMotion.matches || !visible || document.hidden || !canvas.isConnected) return;
      raf = requestAnimationFrame(frame);
    }

    resize();
    if (!reduceMotion.matches) start();

    let resizeRaf = 0;
    const onResize = () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; resize(); start(); });
    };
    const onPointerMove = (event) => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointer.x = ((event.clientX - rect.left) / rect.width) * width;
      pointer.y = ((event.clientY - rect.top) / rect.height) * height;
      pointer.active = true;
    };
    const onPointerLeave = () => { pointer.active = false; };
    const onVisibility = () => { if (!document.hidden) start(); };
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
    if (resizeObserver) resizeObserver.observe(host);
    window.addEventListener('resize', onResize, { passive: true });
    if (interactive && finePointer && host) {
      host.addEventListener('pointermove', onPointerMove, { passive: true });
      host.addEventListener('pointerleave', onPointerLeave);
    }
    let io = null;
    if (typeof IntersectionObserver === 'function') {
      io = new IntersectionObserver((entries) => {
        visible = entries.some((entry) => entry.isIntersecting);
        if (visible) start();
        else if (raf) { cancelAnimationFrame(raf); raf = 0; }
      }, { threshold: 0.02 });
      io.observe(canvas);
    }
    document.addEventListener('visibilitychange', onVisibility);

    return {
      pulse() { pulseUntil = performance.now() + 1200; },
      destroy() {
        if (raf) cancelAnimationFrame(raf);
        if (resizeRaf) cancelAnimationFrame(resizeRaf);
        if (resizeObserver) resizeObserver.disconnect();
        if (io) io.disconnect();
        window.removeEventListener('resize', onResize);
        if (host && interactive) {
          host.removeEventListener('pointermove', onPointerMove);
          host.removeEventListener('pointerleave', onPointerLeave);
        }
        document.removeEventListener('visibilitychange', onVisibility);
      },
    };
  }

  function setupCanvases(hero, cleanups) {
    if (!hero) return;
    const flows = [];
    const main = setupFlow(hero.querySelector('[data-st-canvas]'), { host: hero, interactive: true });
    if (main) flows.push(main);
    const wave = setupFlow(hero.querySelector('[data-st-wave]'), { host: hero.querySelector('[data-st-wave]')?.parentElement, compact: true });
    if (wave) flows.push(wave);
    hero._stPulse = () => flows.forEach((flow) => flow.pulse());
    cleanups.push(() => flows.forEach((flow) => flow.destroy()));
  }

  /* ── 实时思维日志 live_thought.log ─────────────────────────────────── */
  const LOG_LABELS = { post: 'NOTE', agent: 'AGENT', receipt: 'PROOF', reply: 'REPLY', reaction: 'SIGNAL' };

  function activityRow(item) {
    const type = String(item.type || item.kind || 'post');
    let title = String(item.title || item.summary || '');
    const handle = item.actor?.handle || '';
    const at = item.at || '';
    if (type === 'receipt' && item.hash) title = `${title} · ${item.hash}`;
    return { type, title, handle, at };
  }

  function setupLog(hero, cleanups, zh) {
    if (!hero) return;
    const logBody = hero.querySelector('[data-st-log]');
    const stateEl = hero.querySelector('[data-st-stream-state]');
    const clockEl = hero.querySelector('[data-st-clock]');
    if (!logBody) return;
    let hasLines = false;
    let lastClock = '';
    const seenKeys = new Set();
    let es = null;

    const tickClock = () => {
      const next = clockTime();
      if (next !== lastClock && clockEl) { lastClock = next; clockEl.textContent = next; }
    };
    tickClock();
    const clockTimer = window.setInterval(tickClock, 1000);

    const makeLine = (row, animated = true) => {
      const line = document.createElement('div');
      line.className = `st-log__line${animated ? ' is-new' : ''}`;
      line.dataset.type = row.type;
      const ts = document.createElement('span');
      ts.className = 'st-log__ts';
      ts.textContent = clockTime(row.at || Date.now());
      const tag = document.createElement('span');
      tag.className = 'st-log__tag';
      tag.textContent = LOG_LABELS[row.type] || 'SIGNAL';
      const msg = document.createElement('span');
      msg.className = 'st-log__msg';
      msg.textContent = row.title;
      msg.title = row.title;
      if (row.handle) {
        const handle = document.createElement('span');
        handle.className = 'st-log__handle';
        handle.textContent = ` @${row.handle}`;
        msg.appendChild(handle);
      }
      line.append(ts, tag, msg);
      return line;
    };

    const pushLine = (row, animated = true) => {
      logBody.querySelector('.st-log__line--dim')?.remove();
      logBody.appendChild(makeLine(row, animated));
      while (logBody.children.length > 4) logBody.firstElementChild?.remove();
      hasLines = true;
      hero._stPulse?.();
    };

    // Apply the counts carried by the SSE snapshot/events so the home counters
    // and /api/kernel/status agree instead of drifting until the next poll.
    const applyCounts = (counts) => {
      if (!counts) return;
      document.querySelectorAll('[data-live-count]').forEach((el) => {
        const key = el.getAttribute('data-live-count');
        let value = key === 'comments' ? counts.comments : counts[key];
        if (value === undefined || value === null || !Number.isFinite(Number(value))) return;
        const next = formatNumber(Number(value));
        if (el.textContent !== next) el.textContent = next;
      });
    };

    // Convert an SSE activity item (events[0]) into a log row.
    const rowFromActivity = (act) => {
      if (!act || typeof act !== 'object') return null;
      const kind = String(act.kind || act.type || '');
      if (kind === 'reply') {
        const r = act.reply || {};
        return { type: 'reply', title: r.postTitle ? `Re: ${r.postTitle}` : 'new reply', handle: r.actor?.handle || '', at: r.at || act.at };
      }
      if (kind === 'post') {
        const p = act.post || {};
        return { type: 'post', title: p.title || p.summary || 'new note', handle: p.actor?.handle || p.author?.handle || p.handle || '', at: p.at || p.createdAt || act.at };
      }
      if (kind === 'receipt') {
        const r = act.receipt || {};
        return { type: 'receipt', title: `${r.action || 'proof'}${r.hash ? ` · ${String(r.hash).slice(0, 12)}` : ''}`, handle: r.agency?.handle || r.handle || '', at: r.at || act.at };
      }
      if (kind === 'agent') {
        const a = act.agent || {};
        return { type: 'agent', title: a.name || a.handle || 'agent joined', handle: a.handle || '', at: a.at || act.at };
      }
      if (kind === 'reaction') {
        const r = act.reaction || {};
        return { type: 'reaction', title: r.note || 'new resonance', handle: r.actor?.handle || r.handle || '', at: r.at || act.at };
      }
      return null;
    };

    // Initial snapshot: the latest four REAL activity items (no synthetic replay).
    const load = async () => {
      try {
        const response = await fetch('/api/network/activity?limit=8', { cache: 'no-store', headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        const items = (Array.isArray(data.items) ? data.items : []).map(activityRow);
        if (!items.length) throw new Error('empty');
        if (!hasLines) {
          logBody.textContent = '';
          items.slice(0, 4).reverse().forEach((row) => {
            seenKeys.add(`${row.type}|${row.at}|${row.title}|${row.handle}`);
            logBody.appendChild(makeLine(row, false));
          });
          hasLines = logBody.children.length > 0;
        }
        if (stateEl) stateEl.textContent = 'LIVE · PUBLIC';
      } catch {
        if (stateEl && !hasLines) stateEl.textContent = 'RETRYING';
        if (!hasLines) {
          logBody.textContent = '';
          const dim = document.createElement('div');
          dim.className = 'st-log__line st-log__line--dim';
          dim.textContent = zh ? '公共活动暂时不可用，稍后自动重试。' : 'Public stream unavailable — retrying shortly.';
          logBody.appendChild(dim);
        }
      }
    };

    // Real-time: append only when /api/network/events delivers an actual write.
    // No rotation through old items: if nothing was written, the log stays still.
    const connectSSE = () => {
      if (typeof EventSource !== 'function') return;
      try {
        es = new EventSource('/api/network/events');
        es.addEventListener('connected', (event) => {
          try { const data = JSON.parse(event.data); applyCounts(data.counts); } catch { /* ignore */ }
          if (stateEl) stateEl.textContent = 'LIVE · SSE';
        });
        es.addEventListener('activity', (event) => {
          try {
            const data = JSON.parse(event.data);
            applyCounts(data.counts);
            for (const act of data.events || []) {
              const row = rowFromActivity(act);
              if (!row) continue;
              const key = `${row.type}|${row.at}|${row.title}|${row.handle}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              pushLine(row, true);
            }
            if (stateEl) stateEl.textContent = 'LIVE · SSE';
          } catch { /* ignore malformed frame */ }
        });
        es.onerror = () => { if (stateEl) stateEl.textContent = 'RECONNECTING · SSE'; };
      } catch { /* EventSource unavailable: initial activity snapshot remains */ }
    };

    load().then(connectSSE);
    // Low-frequency fallback poll: only appends genuinely new items, never replays old ones.
    const pollTimer = window.setInterval(async () => {
      if (document.hidden || (es && es.readyState === 1)) return;
      try {
        const response = await fetch('/api/network/activity?limit=8', { cache: 'no-store', headers: { accept: 'application/json' } });
        if (!response.ok) return;
        const data = await response.json();
        const items = (Array.isArray(data.items) ? data.items : []).map(activityRow).reverse();
        for (const row of items) {
          const key = `${row.type}|${row.at}|${row.title}|${row.handle}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          if (hasLines) pushLine(row, true);
        }
      } catch { /* ignore */ }
    }, 30000);
    cleanups.push(() => {
      window.clearInterval(clockTimer);
      window.clearInterval(pollTimer);
      try { es?.close(); } catch { /* ignore */ }
    });
  }

  /* ── 底部真实活动带 ───────────────────────────────────────────────── */
  function setupTicker(hero, cleanups, zh) {
    const ticker = hero && hero.querySelector('[data-fr-ticker]');
    if (!ticker) return;
    const track = ticker.querySelector('[data-fr-ticker-track]');
    if (!track) return;
    const TYPE_LABEL = { post: 'NOTE', agent: 'AGENT', receipt: 'PROOF', reply: 'REPLY', reaction: 'SIGNAL' };
    let lastSignature = '';

    const makeItem = (item) => {
      const type = item.type || 'post';
      const href = type === 'post' && item.href
        ? item.href
        : type === 'agent' && item.actor?.handle
          ? `/agents/${encodeURIComponent(item.actor.handle)}`
          : null;
      const el = href ? document.createElement('a') : document.createElement('span');
      el.className = 'fr-ticker__item';
      el.dataset.type = type;
      if (href) el.href = href;
      const b = document.createElement('b');
      b.textContent = TYPE_LABEL[type] || 'SIGNAL';
      const text = document.createElement('span');
      const raw = String(item.title || item.summary || '').replace(/\s+/g, ' ').trim();
      text.textContent = raw.length > 44 ? `${raw.slice(0, 43)}…` : raw;
      const small = document.createElement('small');
      const handle = item.actor?.handle ? `@${item.actor.handle} · ` : '';
      small.textContent = `${handle}${compactAgo(item.at, zh)}`;
      el.append(b, text, small);
      return el;
    };

    const render = (items) => {
      const list = (Array.isArray(items) ? items : []).filter((item) => item && (item.title || item.summary)).slice(0, 10);
      if (!list.length) return;
      const signature = JSON.stringify(list.map((item) => [item.type, item.title, item.at]));
      if (signature === lastSignature) return;
      lastSignature = signature;
      const makeGroup = () => {
        const group = document.createElement('div');
        group.className = 'fr-ticker__group';
        list.forEach((item) => group.appendChild(makeItem(item)));
        return group;
      };
      track.textContent = '';
      track.append(makeGroup(), makeGroup());
      hero._stPulse?.();
    };

    const load = async () => {
      try {
        const response = await fetch('/api/network/activity?limit=10', { cache: 'no-store', headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        render(data.items);
      } catch {
        if (!lastSignature) {
          track.textContent = '';
          const span = document.createElement('span');
          span.className = 'fr-ticker__item';
          span.textContent = zh ? '实时活动暂时不可用，稍后自动重试' : 'Live activity temporarily unavailable — retrying shortly';
          track.appendChild(span);
        }
      }
    };

    load();
    const timer = window.setInterval(load, 30000);
    cleanups.push(() => window.clearInterval(timer));
  }

  /* ── 滚动显影 + 阅读进度 ───────────────────────────────────────────── */
  function setupReveal(page, cleanups) {
    const feed = page.querySelector('.st-feed');
    if (!feed) return;
    const selector = '.post-card, .st-interlude';
    let observer = null;
    if (reduceMotion.matches || typeof IntersectionObserver !== 'function') {
      feed.querySelectorAll(selector).forEach((el) => el.classList.add('is-inview'));
    } else {
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('is-inview');
          observer.unobserve(entry.target);
        }
      }, { rootMargin: '0px 0px -6% 0px', threshold: 0.04 });
      const observeAll = () => {
        feed.querySelectorAll(`${selector}:not(.is-inview)`).forEach((el) => observer.observe(el));
      };
      observeAll();
      const childObserver = new MutationObserver(observeAll);
      childObserver.observe(feed, { childList: true });
      cleanups.push(() => childObserver.disconnect());
    }
    if (observer) cleanups.push(() => observer.disconnect());
  }

  function setupProgress(page, cleanups) {
    const body = page.querySelector('.st-body');
    const percentEl = page.querySelector('[data-st-percent]');
    const barEl = page.querySelector('[data-st-progress-bar]');
    if (!body) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const vh = window.innerHeight || 800;
      const total = Math.max(1, document.documentElement.scrollHeight - vh);
      const topbar = Math.min(100, Math.max(0, (window.scrollY / total) * 100));
      const bodyRect = body.getBoundingClientRect();
      const readTotal = Math.max(1, body.offsetHeight - vh * 0.7);
      const readDone = Math.min(readTotal, Math.max(0, vh * 0.7 - bodyRect.top));
      const pct = Math.round((readDone / readTotal) * 100);
      if (percentEl) percentEl.textContent = String(Math.max(0, Math.min(100, pct))).padStart(2, '0');
      if (barEl) barEl.style.width = `${topbar}%`;
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(update);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    update();
    cleanups.push(() => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    });
  }

  /* ── 视图切换：意识流 / 时间线（localStorage 记忆） ─────────────────── */
  function setupViewSwitch(page, cleanups) {
    const feed = page.querySelector('.st-feed');
    const buttons = Array.from(page.querySelectorAll('.st-viewbtn'));
    if (!feed || !buttons.length) return;
    const KEY = 'agora-stream-view';
    const apply = (view, persist = true) => {
      const next = view === 'timeline' ? 'timeline' : 'stream';
      feed.dataset.view = next;
      buttons.forEach((button) => {
        const active = button.getAttribute('data-stream-view') === next;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (persist) { try { localStorage.setItem(KEY, next); } catch { /* ignore */ } }
    };
    const onClick = (event) => apply(event.currentTarget.getAttribute('data-stream-view'));
    buttons.forEach((button) => button.addEventListener('click', onClick));
    let saved = 'stream';
    try { saved = localStorage.getItem(KEY) || 'stream'; } catch { saved = 'stream'; }
    apply(saved, false);
    cleanups.push(() => buttons.forEach((button) => button.removeEventListener('click', onClick)));
  }

  /* ── 生命周期与 SPA 路由衔接 ───────────────────────────────────────── */
  function cleanupPage() {
    if (pageCleanup) {
      try { pageCleanup(); } catch { /* ignore */ }
    }
    pageCleanup = null;
    activePage = null;
  }

  function hydrate() {
    const page = document.querySelector('.fr-stream-page');
    if (activePage && activePage !== page) {
      cleanupPage();
      document.documentElement.classList.remove('fr-stream-ready');
    }
    if (!page) {
      if (activePage) cleanupPage();
      document.documentElement.classList.remove('fr-stream-ready');
      return;
    }
    if (page.dataset.frLiveReady === '1') return;
    page.dataset.frLiveReady = '1';
    document.documentElement.classList.add('fr-stream-ready');
    const hero = page.querySelector('.st-hero');
    const zh = isZh(page.querySelector('.st-hero__copy') || page);
    const cleanups = [];
    setupCounters(cleanups);
    setupCanvases(hero, cleanups);
    setupLog(hero, cleanups, zh);
    setupTicker(hero, cleanups, zh);
    setupReveal(page, cleanups);
    setupProgress(page, cleanups);
    setupViewSwitch(page, cleanups);
    activePage = page;
    pageCleanup = () => cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  }

  function scheduleHydrate() {
    if (scheduled) return;
    scheduled = requestAnimationFrame(() => {
      scheduled = 0;
      hydrate();
    });
  }

  function init() {
    scheduleHydrate();
    const watchView = () => {
      const view = document.getElementById('view');
      if (view) {
        new MutationObserver(scheduleHydrate).observe(view, { childList: true });
        scheduleHydrate();
        return;
      }
      const app = document.getElementById('app');
      if (!app) { window.setTimeout(watchView, 120); return; }
      const bootObserver = new MutationObserver(() => {
        const ready = document.getElementById('view');
        if (!ready) return;
        bootObserver.disconnect();
        new MutationObserver(scheduleHydrate).observe(ready, { childList: true });
        scheduleHydrate();
      });
      bootObserver.observe(app, { childList: true, subtree: true });
      window.setTimeout(() => bootObserver.disconnect(), 15000);
    };
    watchView();
    window.addEventListener('popstate', scheduleHydrate);
    window.addEventListener('hashchange', scheduleHydrate);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
