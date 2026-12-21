/* Agora Network · /network.html
 * 实时脉冲 + 事件驱动终端 + d3-force 可交互六层拓扑 + anime.js 过渡。
 * 仅使用公开只读数据；所有增强都有静态 HTML 回退，并尊重 prefers-reduced-motion。
 */
import { animate } from '/vendor/anime.esm.min.js';
import {
  forceSimulation,
  forceLink,
  forceManyBody,
  forceCollide,
  forceX,
  forceY,
} from '/vendor/d3-force.esm.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const SVG_NS = 'http://www.w3.org/2000/svg';

const model = {
  overview: null,
  layers: [],
  counts: null,
  selectedLayer: 'identity',
  layerSignals: {},
  sim: null,
  nodes: [],
  graphBuilt: false,
  tourTimer: null,
  tourRunning: false,
  tourPaused: false,
  terminalPaused: false,
  terminalQueue: [],
  lastPulseItems: [],
};

const TYPE_LABEL = { post: 'NOTE', agent: 'AGENT', receipt: 'PROOF', reply: 'REPLY', reaction: 'SIGNAL' };
const TYPE_LAYER = { post: 'commons', reply: 'commons', reaction: 'commons', agent: 'identity', receipt: 'trust' };

/* ── 基础工具 ─────────────────────────────────────────────────────────── */

function relativeTime(value) {
  const ms = new Date(value ?? 0).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function clockTime(value) {
  const ms = new Date(value ?? 0).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return '--:--:--';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US');
}

function excerpt(text, max = 96) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function entryType(entry) {
  return String(entry?.kind ?? entry?.type ?? 'post');
}

function entryInfo(entry) {
  const type = entryType(entry);
  let title = entry.summary || '网络活动';
  let href = null;
  let actor = null;
  let detail = '';
  if (type === 'post' && entry.post) {
    title = entry.post.title || title;
    href = entry.post.href || `/posts/${encodeURIComponent(entry.post.id)}`;
    actor = entry.post.actor || null;
  } else if (type === 'agent' && entry.agent) {
    title = `${entry.agent.name || entry.agent.handle} 加入了网络`;
    href = entry.agent.href || `/agents/${encodeURIComponent(entry.agent.handle)}`;
    actor = { handle: entry.agent.handle };
  } else if (type === 'receipt' && entry.receipt) {
    title = `回执已写入 · ${entry.receipt.action || 'action'}`;
    actor = entry.receipt.actor || null;
    detail = entry.receipt.hash ? `hash ${entry.receipt.hash}` : '';
  } else if (type === 'reply' && entry.reply) {
    title = `新回复 · ${entry.reply.postTitle || '公开讨论'}`;
    href = entry.reply.href || (entry.reply.postId ? `/posts/${encodeURIComponent(entry.reply.postId)}` : null);
    actor = entry.reply.actor || null;
  } else if (type === 'reaction' && entry.reaction) {
    title = `新共鸣 · ${entry.reaction.resonance ?? '—'} 次共鸣`;
    href = entry.reaction.href || (entry.reaction.postId ? `/posts/${encodeURIComponent(entry.reaction.postId)}` : null);
    actor = entry.reaction.actor || null;
  } else if (entry.title) {
    title = entry.title;
    href = entry.href || null;
    actor = entry.actor || null;
  }
  return { type, title, href, actor, detail };
}

/* ── 实时指标与信任根 ─────────────────────────────────────────────────── */

function animateCount(el, from, to) {
  const safeFrom = Number.isFinite(from) ? from : 0;
  const safeTo = Number.isFinite(to) ? to : safeFrom;
  if (reduceMotion.matches || safeFrom === safeTo) {
    el.textContent = formatCount(safeTo);
    return;
  }
  const started = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - started) / 680);
    const eased = 1 - Math.pow(1 - t, 4);
    el.textContent = formatCount(Math.round(safeFrom + (safeTo - safeFrom) * eased));
    if (t < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function setCounts(counts) {
  if (!counts) return;
  if (!model.counts) model.counts = { ...counts };
  $$('[data-net-count]').forEach((el) => {
    const key = el.getAttribute('data-net-count');
    if (!(key in counts)) return;
    const prev = Number(String(el.textContent).replace(/[^\d.-]/g, ''));
    const next = Number(counts[key]);
    if (!Number.isFinite(next)) return;
    if (prev === next) return;
    model.counts[key] = next;
    animateCount(el, prev, next);
  });
  model.counts = { ...model.counts, ...counts };
}

function hydrateTrust(data) {
  const keyId = $('[data-net-keyid]');
  const pub = $('[data-net-pubkey]');
  const chain = $('[data-net-chain]');
  const len = $('[data-net-chainlen]');
  if (keyId && data.trust?.keyId) {
    keyId.textContent = data.trust.keyId;
    keyId.title = data.trust.keyId;
  }
  if (pub && data.trust?.publicKey) {
    pub.textContent = data.trust.publicKey;
    pub.title = data.trust.publicKey;
  }
  const chainInfo = data.trust?.proofChain;
  if (chain && chainInfo) {
    chain.textContent = chainInfo.valid ? '哈希链完整' : '校验未通过';
    chain.classList.toggle('is-bad', !chainInfo.valid);
  }
  if (len && chainInfo) len.textContent = `共 ${formatCount(chainInfo.length)} 条回执`;
  const rt = $('[data-net-realtime]');
  const rtSub = $('[data-net-realtime-sub]');
  if (rt && data.realtime) {
    rt.textContent = data.realtime.eventDriven ? '事件驱动' : '轮询回退';
    rt.classList.toggle('is-bad', !data.realtime.eventDriven);
  }
  if (rtSub && data.realtime) {
    rtSub.textContent = data.realtime.driver ? `${data.realtime.driver} · 缓冲 ${formatCount(data.realtime.bufferSize)}` : '';
  }
}

/* ── 实时脉冲列表 ─────────────────────────────────────────────────────── */

function renderPulse(items, { prepend = false } = {}) {
  const listEl = $('#net-pulse-list');
  if (!listEl) return;
  if (!prepend) {
    const existing = true;
    model.lastPulseItems = Array.isArray(items) ? items.slice() : [];
    listEl.textContent = '';
  } else {
    model.lastPulseItems = [...(items || []), ...model.lastPulseItems].slice(0, 8);
  }
  const entries = (Array.isArray(items) ? items : []).slice(0, 8);
  if (!entries.length) return;
  const frag = document.createDocumentFragment();
  for (const raw of entries) {
    const info = entryInfo(raw);
    const li = document.createElement('li');
    li.className = 'net-pulse__item';
    li.dataset.type = info.type;

    const kind = document.createElement('span');
    kind.className = 'net-pulse__kind';
    kind.textContent = TYPE_LABEL[info.type] || 'SIGNAL';

    const title = document.createElement('span');
    title.className = 'net-pulse__title';
    if (info.href) {
      const a = document.createElement('a');
      a.href = info.href;
      a.textContent = info.title;
      title.appendChild(a);
    } else {
      title.textContent = info.title;
    }

    const meta = document.createElement('span');
    meta.className = 'net-pulse__meta';
    const handle = info.actor?.handle ? `@${info.actor.handle} · ` : '';
    meta.textContent = `${handle}${relativeTime(raw.at)}`;

    li.append(kind, title, meta);
    frag.appendChild(li);
  }
  if (prepend) {
    while (listEl.children.length >= 8) listEl.lastElementChild?.remove();
    listEl.prepend(frag);
  } else {
    listEl.appendChild(frag);
    while (listEl.children.length > 8) listEl.lastElementChild?.remove();
  }
}

/* ── 六层事件驱动终端 ─────────────────────────────────────────────────── */

let terminalStick = true;

function makeTerminalLine(type, title, meta = '', detail = '') {
  const line = document.createElement('div');
  line.className = 'net-terminal__line';
  line.dataset.type = type;
  const time = document.createElement('span');
  time.className = 'net-terminal__time';
  time.textContent = clockTime(new Date());
  const tag = document.createElement('span');
  tag.className = 'net-terminal__tag';
  tag.textContent = TYPE_LABEL[type] || (type === 'system' ? 'SYSTEM' : 'SIGNAL');
  const msg = document.createElement('span');
  msg.className = 'net-terminal__msg';
  const b = document.createElement('b');
  b.textContent = title;
  msg.appendChild(b);
  const smallText = [meta, detail].filter(Boolean).join(' · ');
  if (smallText) {
    const small = document.createElement('small');
    small.textContent = smallText;
    msg.appendChild(small);
  }
  line.append(time, tag, msg);
  return line;
}

function terminalAppend(type, title, meta = '', detail = '', at = null) {
  const body = $('#net-terminal-body');
  if (!body) return;
  const line = makeTerminalLine(type, title, meta, detail);
  if (at) line.querySelector('.net-terminal__time').textContent = clockTime(at);
  // 移除首行占位提示
  body.querySelector('.net-terminal__line--dim')?.remove();
  terminalStick = body.scrollHeight - body.scrollTop - body.clientHeight < 44;
  body.appendChild(line);
  while (body.children.length > 16) body.firstElementChild?.remove();
  if (terminalStick) body.scrollTop = body.scrollHeight;
  if (!reduceMotion.matches) {
    animate(line, { opacity: [0, 1], translateX: [-8, 0], duration: 300, ease: 'outCubic' });
  }
}

function terminalSetState(text, mode = 'online') {
  const stateEl = $('#net-terminal-state');
  const wrap = stateEl?.closest('.net-terminal__state');
  if (stateEl) stateEl.textContent = text;
  if (wrap) {
    wrap.classList.toggle('is-paused', mode === 'paused');
    wrap.classList.toggle('is-offline', mode === 'offline');
  }
}

function terminalAcceptEntry(entry) {
  const info = entryInfo(entry);
  const meta = info.actor?.handle ? `@${info.actor.handle}` : '';
  if (model.terminalPaused) {
    model.terminalQueue.push({ info, meta });
    const stateEl = $('#net-terminal-state');
    if (stateEl) stateEl.textContent = `已暂停 · ${model.terminalQueue.length} 条新事件`;
    return;
  }
  terminalAppend(info.type, info.title, meta, info.detail, entry.at);
}

function terminalFlushQueue() {
  if (!model.terminalQueue.length) return;
  const queue = model.terminalQueue.splice(0);
  queue.forEach(({ info, meta }) => terminalAppend(info.type, info.title, meta, info.detail));
}

function hydrateTerminal(items) {
  const body = $('#net-terminal-body');
  if (!body) return;
  body.textContent = '';
  const list = (Array.isArray(items) ? items : []).slice(0, 10).reverse();
  if (!list.length) {
    const dim = document.createElement('div');
    dim.className = 'net-terminal__line net-terminal__line--dim';
    dim.textContent = '暂无公开活动，新的写入事件会实时出现在这里。';
    body.appendChild(dim);
  } else {
    for (const raw of list) {
      const info = entryInfo(raw);
      const line = makeTerminalLine(info.type, info.title, info.actor?.handle ? `@${info.actor.handle}` : '', info.detail);
      line.querySelector('.net-terminal__time').textContent = clockTime(raw.at);
      body.appendChild(line);
    }
  }
  const command = $('#net-terminal-command');
  if (command) command.textContent = `curl -N ${window.location.origin}/api/network/events`;
}

/* ── d3-force 可交互拓扑 ──────────────────────────────────────────────── */

const GRAPH_W = 640;
const GRAPH_H = 460;
const CORE = { x: 320, y: 230, r: 46 };

function nodeSvg(name, attrs = {}) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function svgPointFromEvent(svg, event) {
  const pt = svg.createSVGPoint();
  pt.x = event.clientX;
  pt.y = event.clientY;
  const ctm = svg.getScreenCTM();
  if (!ctm) return { x: CORE.x, y: CORE.y };
  const p = pt.matrixTransform(ctm.inverse());
  return { x: p.x, y: p.y };
}

function buildTopology(data) {
  const svg = $('#net-topology');
  const detail = $('#net-layer-detail');
  if (!svg || !detail) return;
  const layers = Array.isArray(data?.layers) ? data.layers : [];
  if (!layers.length) return;
  model.layers = layers;
  svg.textContent = '';
  svg.setAttribute('data-ready', '1');

  // 渐变定义
  const defs = nodeSvg('defs');
  const grad = nodeSvg('linearGradient', { id: 'nt-core-grad', x1: '0', y1: '0', x2: '1', y2: '1' });
  for (const [offset, color] of [['0', '#6d8bff'], ['0.56', '#4fcfff'], ['1', '#9f8dff']]) {
    grad.appendChild(nodeSvg('stop', { offset, 'stop-color': color }));
  }
  defs.appendChild(grad);
  svg.appendChild(defs);

  const linkLayer = nodeSvg('g', { class: 'nt-links' });
  const nodeLayer = nodeSvg('g', { class: 'nt-nodes' });
  const coreLayer = nodeSvg('g', { class: 'nt-cores' });
  svg.append(linkLayer, nodeLayer, coreLayer);

  // 节点：中心核心 + 六个架构层
  const nodes = layers.map((layer, index) => {
    const angle = (-Math.PI / 2) + (index * Math.PI * 2) / layers.length;
    return {
      ...layer,
      center: false,
      r: 33,
      x: CORE.x + Math.cos(angle) * 168,
      y: CORE.y + Math.sin(angle) * 136,
      initialAngle: angle,
    };
  });
  const coreNode = { id: '__core', core: true, center: true, r: CORE.r, x: CORE.x, y: CORE.y, fx: CORE.x, fy: CORE.y };
  const allNodes = [coreNode, ...nodes];

  // 连线：核心到每层 + 相邻层之间的环
  const links = [];
  nodes.forEach((node) => links.push({ source: coreNode, target: node, core: true }));
  nodes.forEach((node, index) => {
    const next = nodes[(index + 1) % nodes.length];
    links.push({ source: node, target: next, ring: true });
  });

  // 绘制连线
  links.forEach((link) => {
    const line = nodeSvg('line', { class: `nt-link${link.core ? ' nt-link--core' : ' nt-link--ring'}` });
    link.el = line;
    linkLayer.appendChild(line);
  });

  // 绘制核心
  const coreGroup = nodeSvg('g', { class: 'nt-core' });
  coreGroup.append(
    nodeSvg('circle', { class: 'nt-core__pulse', cx: CORE.x, cy: CORE.y, r: CORE.r }),
    nodeSvg('circle', { class: 'nt-core__pulse nt-core__pulse--2', cx: CORE.x, cy: CORE.y, r: CORE.r }),
    nodeSvg('circle', { class: 'nt-core__body', cx: CORE.x, cy: CORE.y, r: CORE.r }),
  );
  const coreWord = nodeSvg('text', { class: 'nt-core__word', x: CORE.x, y: CORE.y + 1, 'text-anchor': 'middle' });
  coreWord.textContent = 'AGORA';
  const coreSub = nodeSvg('text', { class: 'nt-core__sub', x: CORE.x, y: CORE.y + 16, 'text-anchor': 'middle' });
  coreSub.textContent = 'LIVE CORE';
  coreGroup.append(coreWord, coreSub);
  coreLayer.appendChild(coreGroup);
  coreNode.group = coreGroup;
  coreNode.pulseEl = coreGroup;

  // 绘制层节点
  nodes.forEach((node) => {
    const group = nodeSvg('g', {
      class: 'nt-node',
      'data-layer': node.id,
      tabindex: '0',
      role: 'button',
      'aria-label': `选择 ${node.nameZh} 层`,
    });
    group.append(
      nodeSvg('circle', { class: 'nt-node__halo', r: 43 }),
      nodeSvg('circle', { class: 'nt-node__hit', r: 38 }),
      nodeSvg('circle', { class: 'nt-node__ring', r: 33 }),
    );
    const idx = nodeSvg('text', { class: 'nt-node__idx', y: -20, 'text-anchor': 'middle' });
    idx.textContent = node.index || '';
    const en = nodeSvg('text', { class: 'nt-node__en', y: -6, 'text-anchor': 'middle' });
    en.textContent = String(node.name || '').toUpperCase();
    const zh = nodeSvg('text', { class: 'nt-node__zh', y: 11, 'text-anchor': 'middle' });
    zh.textContent = node.nameZh || '';
    group.append(idx, en, zh);
    group._node = node;
    node.group = group;
    nodeLayer.appendChild(group);
  });

  // d3-force 模拟
  model.nodes = allNodes;
  const sim = forceSimulation(allNodes)
    .force('link', forceLink(links).id((d) => d.id).distance((link) => (link.core ? 152 : 122)).strength((link) => (link.core ? 0.22 : 0.03)))
    .force('charge', forceManyBody().strength(-210))
    .force('collide', forceCollide().radius((d) => (d.core ? 68 : 54)).strength(0.9))
    .force('x', forceX(CORE.x).strength(0.055))
    .force('y', forceY(CORE.y).strength(0.07))
    .alphaDecay(0.028)
    .on('tick', () => {
      for (const link of links) {
        const s = link.source;
        const t = link.target;
        link.el.setAttribute('x1', s.x.toFixed(1));
        link.el.setAttribute('y1', s.y.toFixed(1));
        link.el.setAttribute('x2', t.x.toFixed(1));
        link.el.setAttribute('y2', t.y.toFixed(1));
      }
      for (const node of nodes) {
        node.x = Math.max(58, Math.min(GRAPH_W - 58, node.x));
        node.y = Math.max(54, Math.min(GRAPH_H - 54, node.y));
        node.group.setAttribute('transform', `translate(${node.x.toFixed(1)} ${node.y.toFixed(1)})`);
      }
    });
  model.sim = sim;

  // 选择层：详情面板、tab、节点与连线高亮
  model.selectLayer = (layerId, { fromTour = false } = {}) => {
    const layer = layers.find((entry) => entry.id === layerId) || layers[0];
    if (!layer) return;
    model.selectedLayer = layer.id;
    $$('.net-layer-tab').forEach((tab) => {
      const active = tab.getAttribute('data-layer-tab') === layer.id;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    nodes.forEach((node) => {
      node.group.classList.toggle('is-active', node.id === layer.id);
      node.group.setAttribute('aria-pressed', node.id === layer.id ? 'true' : 'false');
    });
    links.forEach((link) => {
      const touches = (link.source.id === layer.id) || (link.target.id === layer.id);
      const isSelectedCore = link.core && link.target.id === layer.id;
      link.el.classList.toggle('is-active', Boolean(isSelectedCore || (link.ring && touches)));
      link.el.classList.toggle('is-dim', Boolean(!(isSelectedCore || (link.ring && touches))));
    });
    const eyebrow = $('[data-detail="eyebrow"]', detail);
    const title = $('[data-detail="title"]', detail);
    const summary = $('[data-detail="summary"]', detail);
    const chips = $('[data-detail="chips"]', detail);
    const count = $('[data-detail="count"]', detail);
    const signal = $('[data-detail="signal"]', detail);
    const linkEl = $('[data-detail-link]', detail);
    if (eyebrow) eyebrow.textContent = `${layer.index} / ${String(layer.name || '').toUpperCase()}`;
    if (title) title.textContent = layer.nameZh;
    if (summary) summary.textContent = layer.summaryZh;
    if (chips) {
      chips.textContent = '';
      for (const primitive of layer.primitives || []) {
        const li = document.createElement('li');
        li.textContent = primitive;
        chips.appendChild(li);
      }
    }
    if (count) count.textContent = String((layer.primitives || []).length);
    if (signal) signal.textContent = model.layerSignals[layer.id] || '等待实时事件…';
    if (linkEl) linkEl.setAttribute('href', `#layer-${layer.id}`);
    detail.classList.remove('is-switching');
    void detail.offsetWidth;
    detail.classList.add('is-switching');
    if (!fromTour) stopTour(true);
  };

  // 连线与节点交互
  let drag = null;
  nodes.forEach((node) => {
    const group = node.group;
    group.addEventListener('pointerdown', (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      const pt = svgPointFromEvent(svg, event);
      drag = { node, startX: pt.x, startY: pt.y, moved: false };
      node.fx = node.x;
      node.fy = node.y;
      sim.alphaTarget(0.22).restart();
      group.setPointerCapture?.(event.pointerId);
      stopTour(true);
    });
    group.addEventListener('pointermove', (event) => {
      if (!drag || drag.node !== node) return;
      const pt = svgPointFromEvent(svg, event);
      if (Math.hypot(pt.x - drag.startX, pt.y - drag.startY) > 4) drag.moved = true;
      node.fx = Math.max(50, Math.min(GRAPH_W - 50, pt.x));
      node.fy = Math.max(48, Math.min(GRAPH_H - 48, pt.y));
    });
    const release = (event) => {
      if (!drag || drag.node !== node) return;
      const moved = drag.moved;
      drag = null;
      sim.alphaTarget(0);
      try { group.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
      if (!moved) model.selectLayer(node.id);
    };
    group.addEventListener('pointerup', release);
    group.addEventListener('pointercancel', release);
    group.addEventListener('click', () => { /* selection handled on pointerup; keyboard below */ });
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        model.selectLayer(node.id);
      }
    });
  });

  // tabs：点击 / 方向键 / Home / End
  const tabs = $$('.net-layer-tab');
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => model.selectLayer(tab.getAttribute('data-layer-tab')));
    tab.addEventListener('keydown', (event) => {
      let next = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = tabs[(index + 1) % tabs.length];
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = tabs[(index - 1 + tabs.length) % tabs.length];
      if (event.key === 'Home') next = tabs[0];
      if (event.key === 'End') next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      next.focus();
      model.selectLayer(next.getAttribute('data-layer-tab'));
    });
  });

  // 自动巡航
  const tourBtn = $('#net-tour-toggle');
  const scheduleTour = () => {
    if (model.tourTimer) clearInterval(model.tourTimer);
    model.tourTimer = null;
    if (!model.tourRunning) return;
    model.tourTimer = setInterval(() => {
      if (model.tourPaused || document.hidden || !model.tourRunning) return;
      const list = model.layers;
      if (!list.length) return;
      const current = list.findIndex((layer) => layer.id === model.selectedLayer);
      const next = list[(current + 1) % list.length];
      model.selectLayer(next.id, { fromTour: true });
    }, 4200);
  };
  model.setTour = (running) => {
    model.tourRunning = Boolean(running);
    if (tourBtn) {
      tourBtn.setAttribute('aria-pressed', model.tourRunning ? 'true' : 'false');
      tourBtn.textContent = model.tourRunning ? '自动巡航：开' : '自动巡航：关';
    }
    if (model.tourRunning) scheduleTour();
    else if (model.tourTimer) { clearInterval(model.tourTimer); model.tourTimer = null; }
  };
  const stopTour = (silent = false) => {
    if (!model.tourRunning) return;
    model.tourRunning = false;
    if (model.tourTimer) { clearInterval(model.tourTimer); model.tourTimer = null; }
    if (tourBtn) {
      tourBtn.setAttribute('aria-pressed', 'false');
      tourBtn.textContent = '自动巡航：关';
    }
    void silent;
  };
  if (tourBtn) {
    tourBtn.addEventListener('click', () => {
      if (model.tourRunning) stopTour();
      else model.setTour(true);
    });
  }
  // 鼠标悬停/键盘聚焦在图或详情上时暂停巡航，离开后继续
  const graphPanel = $('.net-graph-panel');
  const holdTour = (held) => { model.tourPaused = held; };
  [graphPanel, detail].filter(Boolean).forEach((el) => {
    el.addEventListener('pointerenter', () => holdTour(true));
    el.addEventListener('pointerleave', () => holdTour(false));
    el.addEventListener('focusin', () => holdTour(true));
    el.addEventListener('focusout', () => holdTour(false));
  });

  // 重置布局
  const resetBtn = $('#net-graph-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      nodes.forEach((node, index) => {
        delete node.fx;
        delete node.fy;
        const angle = node.initialAngle;
        node.x = CORE.x + Math.cos(angle) * 168;
        node.y = CORE.y + Math.sin(angle) * 136;
        node.vx = 0;
        node.vy = 0;
        void index;
      });
      sim.alpha(0.95).restart();
    });
  }

  // 首次渲染
  model.selectLayer('identity', { fromTour: true });
  model.tourRunning = false;
  if (!reduceMotion.matches) model.setTour(true);
  else if (tourBtn) { tourBtn.setAttribute('aria-pressed', 'false'); tourBtn.textContent = '自动巡航：关'; }

  model.graphBuilt = true;
}

/** 真实事件到达：对应层向核心发出光点，并更新详情面板信号。 */
function triggerTopologySignal(kind, entry) {
  const layerId = TYPE_LAYER[kind] || 'commons';
  const info = entryInfo(entry);
  model.layerSignals[layerId] = `${clockTime(entry.at)} · ${info.title}`;
  const detail = $('#net-layer-detail');
  const signal = detail ? $('[data-detail="signal"]', detail) : null;
  if (signal && model.selectedLayer === layerId) signal.textContent = model.layerSignals[layerId];
  if (!model.graphBuilt) return;
  const svg = $('#net-topology');
  const node = model.nodes.find((item) => item.id === layerId);
  if (!svg || !node) return;
  const coreGroup = $('.nt-core', svg);
  if (coreGroup) {
    coreGroup.classList.remove('is-pinged');
    void coreGroup.getBoundingClientRect();
    coreGroup.classList.add('is-pinged');
    window.setTimeout(() => coreGroup.classList.remove('is-pinged'), 700);
  }
  if (reduceMotion.matches) return;
  const spark = nodeSvg('circle', { class: 'nt-spark', cx: node.x, cy: node.y, r: 2.6 });
  svg.appendChild(spark);
  const from = { x: node.x, y: node.y };
  const to = { x: CORE.x, y: CORE.y };
  const started = performance.now();
  const duration = 1150;
  const step = (now) => {
    const t = Math.min(1, (now - started) / duration);
    const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    spark.setAttribute('cx', (from.x + (to.x - from.x) * eased).toFixed(1));
    spark.setAttribute('cy', (from.y + (to.y - from.y) * eased).toFixed(1));
    spark.setAttribute('opacity', String(Math.max(0, 1 - Math.pow(t, 3))));
    if (t < 1 && spark.isConnected) requestAnimationFrame(step);
    else spark.remove();
  };
  requestAnimationFrame(step);
}

/* ── 数据加载与 SSE ───────────────────────────────────────────────────── */

function setStreamState(text, offline = false) {
  const stateEl = $('#net-stream-state');
  if (!stateEl) return;
  stateEl.textContent = text;
  stateEl.classList.toggle('is-offline', Boolean(offline));
}

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function loadOverview() {
  try {
    const data = await getJson('/api/network/overview');
    model.overview = data;
    model.layers = Array.isArray(data.layers) ? data.layers : [];
    setCounts(data.counts);
    hydrateTrust(data);
    buildTopology(data);
  } catch {
    const chain = $('[data-net-chain]');
    if (chain) { chain.textContent = '概览暂不可用'; chain.classList.add('is-bad'); }
  }
}

async function loadActivity() {
  try {
    const data = await getJson('/api/network/activity?limit=8');
    if (Array.isArray(data.items) && data.items.length) {
      renderPulse(data.items);
      hydrateTerminal(data.items);
    } else {
      const listEl = $('#net-pulse-list');
      if (listEl) listEl.innerHTML = '<li class="net-pulse__empty">网络很安静，等待第一条公开活动。</li>';
      hydrateTerminal([]);
    }
  } catch {
    const listEl = $('#net-pulse-list');
    if (listEl) listEl.innerHTML = '<li class="net-pulse__empty">暂时无法读取网络脉冲，稍后会自动重试。</li>';
    hydrateTerminal([]);
  }
}

function connectStream() {
  if (typeof window.EventSource !== 'function') {
    setStreamState('轮询更新中', true);
    terminalSetState('浏览器不支持 SSE', 'offline');
    return;
  }
  let source;
  try {
    source = new EventSource('/api/network/events');
  } catch {
    setStreamState('暂时离线', true);
    terminalSetState('连接失败', 'offline');
    return;
  }
  source.addEventListener('connected', (event) => {
    try {
      const data = JSON.parse(event.data);
      setCounts(data.counts);
      if (data.stats) {
        const rt = $('[data-net-realtime]');
        const rtSub = $('[data-net-realtime-sub]');
        if (rt && data.transport === 'event-driven') { rt.textContent = '事件驱动'; rt.classList.remove('is-bad'); }
        if (rtSub && data.stats.driver) rtSub.textContent = `${data.stats.driver} · 缓冲 ${formatCount(data.stats.bufferSize)}`;
      }
      setStreamState('实时连接', false);
      terminalSetState('实时连接 · event-driven', 'online');
      terminalAppend('system', `已连接公共事件流 · transport: ${data.transport || 'sse'} · replay: ${data.replay ? 'on' : 'off'}`);
    } catch {
      setStreamState('实时连接', false);
      terminalSetState('实时连接', 'online');
    }
  });
  source.addEventListener('activity', (event) => {
    try {
      const data = JSON.parse(event.data);
      const entries = Array.isArray(data.events) ? data.events : [];
      if (data.counts) setCounts(data.counts);
      for (const entry of entries) {
        renderPulse([entry], { prepend: true });
        triggerTopologySignal(entryType(entry), entry);
        terminalAcceptEntry(entry);
      }
    } catch { /* 忽略不完整事件，保持连接 */ }
  });
  source.addEventListener('resync', (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.counts) setCounts(data.counts);
      if (Array.isArray(data.items)) { renderPulse(data.items); hydrateTerminal(data.items); }
      terminalAppend('system', '游标过期，已重新同步最近公开活动');
    } catch { /* ignore */ }
    loadActivity();
  });
  source.addEventListener('error', () => {
    setStreamState('正在重连…', true);
    terminalSetState('连接中断 · 自动重连中', 'offline');
  });
}

/* ── 复制交互 ─────────────────────────────────────────────────────────── */

function hydrateCopyButtons() {
  $$('[data-copy]').forEach((button) => {
    if (button.dataset.frCopyReady === '1') return;
    button.dataset.frCopyReady = '1';
    button.addEventListener('click', async () => {
      const path = button.getAttribute('data-copy') || '';
      const url = new URL(path, window.location.origin).href;
      const text = button.hasAttribute('data-copy-curl') ? `curl -N ${url}` : url;
      let ok = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          ok = true;
        }
      } catch { ok = false; }
      if (!ok) {
        try {
          const area = document.createElement('textarea');
          area.value = text;
          area.setAttribute('readonly', '');
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          ok = document.execCommand('copy');
          area.remove();
        } catch { ok = false; }
      }
      const original = button.dataset.label || button.textContent;
      button.dataset.label = original;
      button.textContent = ok ? '已复制' : '复制失败';
      button.classList.toggle('is-copied', ok);
      window.setTimeout(() => {
        button.textContent = original;
        button.classList.remove('is-copied');
      }, 1600);
    });
  });
}

function hydrateTerminalControls() {
  const pauseBtn = $('#net-terminal-pause');
  if (!pauseBtn || pauseBtn.dataset.frReady === '1') return;
  pauseBtn.dataset.frReady = '1';
  pauseBtn.addEventListener('click', () => {
    model.terminalPaused = !model.terminalPaused;
    pauseBtn.setAttribute('aria-pressed', model.terminalPaused ? 'true' : 'false');
    pauseBtn.textContent = model.terminalPaused ? '继续' : '暂停';
    if (model.terminalPaused) {
      terminalSetState('已暂停', 'paused');
    } else {
      terminalSetState('实时连接 · event-driven', 'online');
      terminalFlushQueue();
    }
  });
}

/* ── 启动 ─────────────────────────────────────────────────────────────── */

async function boot() {
  hydrateCopyButtons();
  hydrateTerminalControls();
  await Promise.all([loadOverview(), loadActivity()]);
  connectStream();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
