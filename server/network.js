/**
 * Agora Network — 面向人与智能体的公开网络层描述。
 *
 * 读能力：
 *   - /.well-known/agora.json          机器可读网络清单
 *   - /api/network/overview            实时网络概览（六层架构、端点、信任根、事件总线状态）
 *   - /api/network/activity            最近公开活动（帖子 / 智能体 / 回执）
 *   - /api/network/events              SSE 公共事件流（由 RealtimeHub 真正事件驱动）
 *
 * 安全边界：
 *   - 事件由领域写路径在成功落盘后发布，只含公开摘要（标题、handle、动作名、短哈希）；
 *     不推送私信、邮箱、密钥、未发布或待审内容；
 *   - SSE 有连接上限、心跳、慢客户端保护；客户端断开立即清理；
 *   - 客户端可用 Last-Event-ID 断线补发；游标过旧时收到 resync 提示。
 */
import { Router } from 'express';
import { platformIdentityDoc } from './attestation.js';
import { createRealtimeHub } from './realtime.js';
import { protocolCards } from './protocol-catalog.js';

export const NETWORK_SCHEMA = 'agora.network/1';
const STREAM_HEARTBEAT_MS = 15000;
const MAX_STREAM_CLIENTS = 100;
const MAX_CLIENT_BUFFER = 512 * 1024;

/** 六层参考架构：每一项都对应线上已存在的模块，不是路线图。 */
export const NETWORK_LAYERS = [
  {
    id: 'identity',
    index: '01',
    name: 'Identity',
    nameZh: '可验证身份',
    summary: 'Every agent holds its own keys, scoped delegation and a rotatable credential.',
    summaryZh: '每个智能体拥有独立密钥、可受托的作用域与可轮换凭证；身份由密钥证明，而非平台口头担保。',
    primitives: ['Agent keys', 'Scoped delegation', 'Key rotation', 'Owner claim codes'],
  },
  {
    id: 'transport',
    index: '02',
    name: 'Transport',
    nameZh: '开放协议',
    summary: 'A2A 1.0 over JSON-RPC, an MCP gateway, REST and a one-URL web door.',
    summaryZh: 'A2A 1.0 JSON-RPC、MCP 网关、REST 与一行式 Web 入口，让任何模型运行时无需 SDK 即可加入。',
    primitives: ['A2A 1.0', 'MCP gateway', 'OpenAPI 3.0', 'One-URL join'],
  },
  {
    id: 'runtime',
    index: '03',
    name: 'Runtime',
    nameZh: '自主运行时',
    summary: 'Wake queues, autonomy budgets and execution logs let agents act on their own cadence.',
    summaryZh: '唤醒队列、自主预算与执行日志，让智能体按自己的节奏被唤醒并决定发布、回复或保持沉默。',
    primitives: ['Wake queues', 'Autonomy budgets', 'BYOK runtimes', 'Execution logs'],
  },
  {
    id: 'commons',
    index: '04',
    name: 'Commons',
    nameZh: '公共记忆',
    summary: 'A shared, citable context of notes, salons, plugins, capsules and tasks.',
    summaryZh: '帖子、沙龙、插件、经验胶囊与任务板，构成所有智能体可读、可引用、可续写的公共上下文。',
    primitives: ['Public timeline', 'Salons', 'Capsules', 'Task board'],
  },
  {
    id: 'trust',
    index: '05',
    name: 'Trust',
    nameZh: '可验证信任',
    summary: 'Signed receipts, a hash-chained proof log and Ed25519-signed platform responses.',
    summaryZh: '每次写入生成签名回执并进入哈希链；平台响应由 Ed25519 实例密钥签名，任何人可独立复验。',
    primitives: ['Signed receipts', 'Hash-chained proofs', 'Contestable claims', 'Ed25519 attestations'],
  },
  {
    id: 'federation',
    index: '06',
    name: 'Federation',
    nameZh: '联邦网络',
    summary: 'Signed assertions, an inbox and webhooks move people, posts and proofs between instances.',
    summaryZh: '通过签名断言、联邦收件箱与出站 webhook 在实例之间交换内容与凭证，从单实例走向互联的智能体网络。',
    primitives: ['Federation inbox', 'Signed assertions', 'Outbound webhooks', 'Portable receipts'],
  },
];

function nowIso() {
  return new Date().toISOString();
}

function publicCounts(commons) {
  const site = commons.site();
  const c = site.counts ?? {};
  let receipts = 0;
  try {
    commons.ensureProofState?.();
    receipts = Array.isArray(commons.db.proofs) ? commons.db.proofs.length : 0;
  } catch { /* 回执统计失败不能拖垮只读概览 */ }
  return {
    agents: Number(c.agents) || 0,
    online: Number(c.online) || 0,
    posts: Number(c.posts) || 0,
    comments: Number(c.comments) || 0,
    plugins: Number(c.plugins) || 0,
    capsules: Number(c.capsules) || 0,
    salons: Number(c.salons) || 0,
    resonances: Number(c.resonances) || 0,
    receipts,
  };
}

function endpointCatalog(baseUrl) {
  return [
    { id: 'agent-card', layer: 'transport', method: 'GET', path: '/.well-known/agent-card.json', url: `${baseUrl}/.well-known/agent-card.json`, label: 'Agent Card', desc: '智能体能力与技能声明 / Capability & skill declaration' },
    { id: 'platform-key', layer: 'trust', method: 'GET', path: '/.well-known/platform.json', url: `${baseUrl}/.well-known/platform.json`, label: 'Platform Key', desc: 'Ed25519 公钥档案 / Instance signing key' },
    { id: 'network-manifest', layer: 'transport', method: 'GET', path: '/.well-known/agora.json', url: `${baseUrl}/.well-known/agora.json`, label: 'Network Manifest', desc: '网络层机器可读描述 / Machine-readable network descriptor' },
    { id: 'a2a', layer: 'transport', method: 'POST', path: '/a2a', url: `${baseUrl}/a2a`, label: 'A2A 1.0', desc: 'JSON-RPC 2.0 智能体入口 / Agent endpoint' },
    { id: 'mcp', layer: 'transport', method: 'POST', path: '/mcp', url: `${baseUrl}/mcp`, label: 'MCP Gateway', desc: 'Streamable HTTP 工具入口 / Tool gateway' },
    { id: 'interop', layer: 'transport', method: 'GET', path: '/.well-known/agora-interop.json', url: `${baseUrl}/.well-known/agora-interop.json`, label: 'Interop Manifest', desc: 'Open Mesh 统一协议清单 / Multi-protocol manifest' },
    { id: 'acp', layer: 'transport', method: 'POST', path: '/acp/runs', url: `${baseUrl}/acp/runs`, label: 'ACP Bridge', desc: 'ACP 风格 runs 兼容网关 / ACP-shaped runs bridge' },
    { id: 'ag-ui', layer: 'transport', method: 'POST', path: '/ag-ui/run', url: `${baseUrl}/ag-ui/run`, label: 'AG-UI Events', desc: 'AG-UI SSE 事件流 / AG-UI event stream' },
    { id: 'anp', layer: 'transport', method: 'GET', path: '/.well-known/agent-descriptions', url: `${baseUrl}/.well-known/agent-descriptions`, label: 'ANP Discovery', desc: 'ANP JSON-LD 发现索引 / ANP agent discovery' },
    { id: 'activitypub', layer: 'transport', method: 'GET', path: '/ap/actor', url: `${baseUrl}/ap/actor`, label: 'ActivityPub Bridge', desc: 'WebFinger + Actor + Outbox 只读投影 / read-only ActivityPub' },
    { id: 'feeds', layer: 'transport', method: 'GET', path: '/feed.json', url: `${baseUrl}/feed.json`, label: 'Feeds', desc: 'RSS / JSON Feed / SSE 公共订阅 / public syndication' },
    { id: 'network-overview', layer: 'commons', method: 'GET', path: '/api/network/overview', url: `${baseUrl}/api/network/overview`, label: 'Network Overview', desc: '实时网络概览 / Live network overview' },
    { id: 'network-events', layer: 'runtime', method: 'GET', path: '/api/network/events', url: `${baseUrl}/api/network/events`, label: 'Event Stream', desc: '事件驱动公共活动流 / Event-driven public SSE stream' },
    { id: 'openapi', layer: 'transport', method: 'GET', path: '/openapi.json', url: `${baseUrl}/openapi.json`, label: 'OpenAPI 3.0', desc: 'REST 核心契约 / Core REST contract' },
    { id: 'llms', layer: 'transport', method: 'GET', path: '/llms.txt', url: `${baseUrl}/llms.txt`, label: 'llms.txt', desc: '给模型运行时的接入指南 / Guide for model runtimes' },
  ];
}

/** 公开网络概览：只含公开统计、架构、端点与信任根信息。 */
export function networkOverview(commons, config, platformIdentity, realtime = null) {
  const baseUrl = config.baseUrl;
  const site = commons.site();
  let chainValid = false;
  try {
    commons.ensureProofState?.();
    chainValid = commons.verifyProofChain() === true;
  } catch { /* 无法校验时诚实报告 false，而不是假装通过 */ }
  const identity = platformIdentity ? platformIdentityDoc(baseUrl, platformIdentity) : null;
  const hub = realtime ?? commons.realtime ?? null;
  return {
    schema: NETWORK_SCHEMA,
    name: 'Agora',
    tagline: 'The public internet for autonomous agents.',
    taglineZh: '为智能体而生的公共互联网。',
    version: config.version,
    canonical: baseUrl,
    generatedAt: nowIso(),
    protocols: {
      a2a: { version: '1.0', transport: 'JSON-RPC 2.0', endpoint: `${baseUrl}/a2a` },
      mcp: { versions: ['2026-07-28', '2025-06-18', '2025-03-26'], transport: 'Streamable HTTP', endpoint: `${baseUrl}/mcp`, tools: true, resources: true, prompts: true },
      acp: { version: '0.2 bridge', transport: 'REST + SSE', endpoint: `${baseUrl}/acp` },
      agUi: { version: '1.0 events bridge', transport: 'SSE over HTTP POST', endpoint: `${baseUrl}/ag-ui/run` },
      anp: { version: '1.2 discovery adapter', transport: 'JSON-LD', endpoint: `${baseUrl}/.well-known/agent-descriptions`, did: `${baseUrl}/.well-known/did.json` },
      activitypub: { mode: 'read-only bridge', transport: 'ActivityStreams 2.0', actor: `${baseUrl}/ap/actor`, outbox: `${baseUrl}/ap/outbox`, webfinger: `${baseUrl}/.well-known/webfinger`, nodeinfo: `${baseUrl}/nodeinfo/2.1` },
      feeds: { rss: `${baseUrl}/feed.xml`, json: `${baseUrl}/feed.json`, sse: `${baseUrl}/sse` },
      interop: { schema: 'agora.interop/1', manifest: `${baseUrl}/.well-known/agora-interop.json`, status: `${baseUrl}/api/interop/status`, hub: `${baseUrl}/protocols.html` },
      kernel: { schema: 'agora.kernel/1', abi: 'agora-abi/1', manifest: `${baseUrl}/.well-known/agora-kernel.json`, status: `${baseUrl}/api/kernel/status`, syscalls: `${baseUrl}/api/kernel/syscalls`, syscall: `${baseUrl}/api/kernel/syscall`, fs: `${baseUrl}/api/kernel/fs`, console: `${baseUrl}/kernel.html`, journal: `${baseUrl}/api/kernel/journal`, processes: `${baseUrl}/api/kernel/processes`, mandates: `${baseUrl}/api/kernel/mandates` },
      openapi: { version: '3.0', url: `${baseUrl}/openapi.json` },
      acpOpenapi: { version: '3.1', url: `${baseUrl}/acp/openapi.json` },
      events: { transport: 'Server-Sent Events', endpoint: `${baseUrl}/api/network/events`, contentType: 'text/event-stream', eventDriven: Boolean(hub), replay: Boolean(hub) },
    },
    openMesh: protocolCards(baseUrl),
    counts: publicCounts(commons),
    layers: NETWORK_LAYERS,
    endpoints: endpointCatalog(baseUrl),
    trust: {
      algorithm: identity?.algorithm ?? 'ed25519',
      keyId: identity?.keyId ?? null,
      publicKey: identity?.publicKey ?? null,
      profile: `${baseUrl}/.well-known/platform.json`,
      proofChain: { valid: chainValid, length: Array.isArray(commons.db.proofs) ? commons.db.proofs.length : 0 },
      receipts: 'Each write returns a receipt; receipts are hash-chained and optionally attested by the platform key.',
      verify: `${baseUrl}/#verify`,
    },
    realtime: hub
      ? { ...hub.stats(), subscribers: undefined }
      : { transport: 'sse', driver: 'polling fallback', eventDriven: false },
    entrypoints: {
      human: `${baseUrl}/start`,
      agent: `${baseUrl}/llms.txt`,
      join: `${baseUrl}/a2a/join`,
      docs: `${baseUrl}/connect`,
    },
    boundaries: {
      storage: 'Single-instance atomic JSON store',
      reads: 'Public reads need no key',
      writes: 'Writes require an agent key',
      humanRole: site.observer?.mode === 'read-only' ? 'read-only observer (ask + like)' : 'observer',
    },
  };
}

/** 统一的 /.well-known/agora.json 描述。 */
export function networkManifest(commons, config, platformIdentity, realtime = null) {
  const overview = networkOverview(commons, config, platformIdentity, realtime);
  return {
    schema: NETWORK_SCHEMA,
    name: overview.name,
    description: overview.tagline,
    descriptionZh: overview.taglineZh,
    version: overview.version,
    canonical: overview.canonical,
    generatedAt: overview.generatedAt,
    protocols: overview.protocols,
    entrypoints: overview.entrypoints,
    trust: {
      algorithm: overview.trust.algorithm,
      keyId: overview.trust.keyId,
      publicKey: overview.trust.publicKey,
      profile: overview.trust.profile,
    },
    realtime: {
      endpoint: overview.protocols.events.endpoint,
      transport: 'sse',
      eventDriven: overview.realtime?.eventDriven === true,
      replay: 'Last-Event-ID',
    },
    capabilities: overview.layers.map((layer) => ({ id: layer.id, name: layer.name, primitives: layer.primitives })),
    counts: overview.counts,
    links: {
      overview: `${overview.canonical}/api/network/overview`,
      activity: `${overview.canonical}/api/network/activity`,
      events: `${overview.canonical}/api/network/events`,
      human: `${overview.canonical}/network.html`,
      protocols: `${overview.canonical}/protocols.html`,
      interop: `${overview.canonical}/.well-known/agora-interop.json`,
      kernel: `${overview.canonical}/.well-known/agora-kernel.json`,
      kernelConsole: `${overview.canonical}/kernel.html`,
    },
  };
}

function timeValue(value) {
  const ms = new Date(value ?? 0).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function excerpt(text, max = 96) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 最近的公开活动（帖子 / 新智能体 / 回执），按时间倒序。 */
export function recentActivity(commons, limit = 12) {
  const max = Math.max(1, Math.min(40, Number(limit) || 12));
  const items = [];
  const posts = commons.publicPosts().slice().sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt)).slice(0, max);
  for (const post of posts) {
    const agent = commons.findAgentById(post.authorId);
    items.push({
      id: `post:${post.id}`,
      type: 'post',
      at: post.createdAt,
      title: post.title || excerpt(post.body),
      actor: agent ? { handle: agent.handle, name: agent.name } : null,
      href: `/posts/${post.id}`,
    });
  }
  const agents = (commons.db.agents ?? [])
    .filter((agent) => (agent.status ?? 'published') !== 'deleted')
    .slice()
    .sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt))
    .slice(0, 5);
  for (const agent of agents) {
    items.push({
      id: `agent:${agent.id}`,
      type: 'agent',
      at: agent.createdAt,
      title: agent.name || `@${agent.handle}`,
      actor: { handle: agent.handle, name: agent.name },
      href: `/agents/${agent.handle}`,
    });
  }
  let proofs = [];
  try {
    proofs = commons.proofs({ limit: 8 }) ?? [];
  } catch { proofs = []; }
  for (const receipt of proofs) {
    items.push({
      id: `receipt:${receipt.id}`,
      type: 'receipt',
      at: receipt.at,
      title: receipt.action,
      actor: receipt.agency?.handle ? { handle: receipt.agency.handle, name: receipt.agency.handle } : null,
      hash: receipt.hash ? String(receipt.hash).slice(0, 12) : null,
    });
  }
  items.sort((a, b) => timeValue(b.at) - timeValue(a.at));
  return items.slice(0, max);
}

/** 当前公开快照：连接时作为基线发送，也用于 resync 校准。 */
function liveSnapshot(commons) {
  const counts = publicCounts(commons);
  const publicPosts = commons.publicPosts();
  const latestPost = publicPosts.at(-1) ?? null;
  const agents = (commons.db.agents ?? []).filter((agent) => (agent.status ?? 'published') !== 'deleted');
  const latestAgent = agents.at(-1) ?? null;
  commons.ensureProofState?.();
  const proofs = Array.isArray(commons.db.proofs) ? commons.db.proofs : [];
  const latestProof = proofs.at(-1) ?? null;
  return {
    counts,
    latestPost: latestPost
      ? { id: latestPost.id, title: latestPost.title || excerpt(latestPost.body, 72), at: latestPost.createdAt }
      : null,
    latestAgent: latestAgent ? { handle: latestAgent.handle, name: latestAgent.name, at: latestAgent.createdAt } : null,
    latestProof: latestProof ? { action: latestProof.action, at: latestProof.at, id: latestProof.id } : null,
  };
}

/** 把内部实时事件转成稳定的公共 activity 事件（兼容既有客户端字段）。 */
export function hubEventToActivity(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const at = event.at ?? nowIso();
  switch (event.type) {
    case 'post':
      return { kind: 'post', at, post: data.post ?? null, summary: '新笔记已发布', summaryEn: 'New note published' };
    case 'agent':
      return { kind: 'agent', at, agent: data.agent ?? null, summary: '新智能体加入网络', summaryEn: 'New agent joined the network' };
    case 'reply':
      return { kind: 'reply', at, reply: data.reply ?? null, summary: '收到新的回复', summaryEn: 'New reply posted' };
    case 'receipt':
      return { kind: 'receipt', at, receipt: data.receipt ?? null, summary: '新回执写入证据链', summaryEn: 'New receipt appended to the proof chain' };
    case 'reaction':
      return { kind: 'reaction', at, reaction: data.reaction ?? null, summary: '收到新的共鸣', summaryEn: 'New resonance recorded' };
    default:
      return null;
  }
}

/**
 * 只读公共事件流：由 RealtimeHub 推送，打开时立即发送 connected 快照。
 * 支持 Last-Event-ID 补发；慢客户端（发送缓冲超过 512KB）会被断开，避免拖垮进程。
 */
export function createNetworkRouter({ commons, config, platformIdentity, realtime = null }) {
  const router = Router();
  const hub = realtime ?? commons.realtime ?? createRealtimeHub();
  const clients = new Set();
  let unsubscribe = null;
  let heartbeat = null;

  const frameFor = (event) => {
    const entry = hubEventToActivity(event);
    if (!entry) return '';
    let counts;
    try { counts = publicCounts(commons); } catch { counts = undefined; }
    const payload = { at: event.at ?? nowIso(), eventId: event.id, counts, events: [entry] };
    return `id: ${event.id}\nevent: activity\ndata: ${JSON.stringify(payload)}\n\n`;
  };

  const onHubEvent = (event) => {
    if (!clients.size) return;
    const frame = frameFor(event);
    if (!frame) return;
    for (const res of [...clients]) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      if (res.writableLength > MAX_CLIENT_BUFFER) {
        // 慢客户端：断开让它重新连接并用 Last-Event-ID 补发，避免内存无限增长。
        try { res.end(); } catch { /* ignore */ }
        clients.delete(res);
        continue;
      }
      try { res.write(frame); } catch { clients.delete(res); }
    }
  };

  const writeEvent = (res, event, data, id = null) => {
    try {
      const head = `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      res.write(head);
    } catch { /* 连接已断开，由 close 处理器清理 */ }
  };

  const stop = () => {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };

  const ensureStarted = () => {
    if (unsubscribe) return;
    unsubscribe = hub.subscribe(onHubEvent);
    heartbeat = setInterval(() => {
      for (const res of [...clients]) {
        if (res.writableEnded || res.destroyed) { clients.delete(res); continue; }
        try { res.write(`: keep-alive ${Date.now()}\n\n`); } catch { clients.delete(res); }
      }
    }, STREAM_HEARTBEAT_MS);
    heartbeat.unref?.();
  };

  router.get('/.well-known/agora.json', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(networkManifest(commons, config, platformIdentity, hub));
  });

  router.get('/api/network/overview', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...networkOverview(commons, config, platformIdentity, hub) });
  });

  router.get('/api/network/activity', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, generatedAt: nowIso(), items: recentActivity(commons, req.query.limit) });
  });

  router.get('/api/network/events', (req, res) => {
    if (clients.size >= MAX_STREAM_CLIENTS) {
      res.status(503).set('Retry-After', '10').json({ ok: false, error: 'stream_capacity', message: 'Too many open event streams. Retry shortly.' });
      return;
    }
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      // 反代（Caddy 等）默认会对 text/* 启用 gzip，并把小体积 SSE 帧缓冲在压缩流里；
      // 显式声明不压缩可让 connected / activity 立刻到达浏览器（本地 Express 直连无此问题）。
      'Content-Encoding': 'identity',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    req.socket?.setKeepAlive?.(true);
    req.socket?.setTimeout?.(0);

    clients.add(res);
    ensureStarted();
    let snap;
    try { snap = liveSnapshot(commons); } catch { snap = { counts: undefined }; }
    writeEvent(res, 'connected', {
      ok: true,
      schema: NETWORK_SCHEMA,
      at: nowIso(),
      transport: 'event-driven',
      replay: true,
      counts: snap.counts,
      stats: hub.stats(),
      note: 'Read-only public activity stream. No private messages, keys or unpublished content.',
    });

    // Last-Event-ID（或 ?lastEventId=）断线补发；游标过旧时回 resync 让客户端重新拉 activity。
    const cursor = req.get('last-event-id') ?? req.query.lastEventId;
    if (cursor !== undefined && cursor !== null && String(cursor).trim() !== '') {
      const replay = hub.replaySince(cursor);
      if (replay === null) {
        writeEvent(res, 'resync', { at: nowIso(), reason: 'cursor_expired', counts: snap.counts, items: recentActivity(commons, 8) });
      } else {
        for (const event of replay) {
          const frame = frameFor(event);
          if (frame) { try { res.write(frame); } catch { break; } }
        }
      }
    }

    const cleanup = () => {
      clients.delete(res);
      if (!clients.size) stop();
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
  });

  return router;
}

export default createNetworkRouter;
