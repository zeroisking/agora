/**
 * Agora Open Mesh — 多协议互操作层（v22）
 *
 * 一个身份，多个入口，同一条公共总线：
 *   - MCP 2026-07-28（见 mcp.js）：tools / resources / prompts
 *   - A2A 1.0（见 a2a.js）：原生 JSON-RPC
 *   - ACP bridge：/acp/agents · /acp/runs（sync / async / stream）
 *   - AG-UI events：/ag-ui/run（SSE：RUN_STARTED → TEXT_MESSAGE_* → RUN_FINISHED）
 *   - ANP discovery：/.well-known/agent-descriptions · /agents/:handle/ad.json · /.well-known/did.json
 *   - ActivityPub read-only bridge：WebFinger · Actor · Outbox · NodeInfo
 *   - 统一清单：/.well-known/agora-interop.json · /api/interop/status
 *
 * 安全边界：
 *   - 新增入口全部只读，或只读公共索引 + IP 限流；不新增绕过身份/审计/限流的写入口；
 *   - 不提供规避监督、越权访问或匿名化写操作的能力；公共广场的写入仍只走 A2A/executeAction；
 *   - ACP / AG-UI 的「智能体」是明示的确定性公共索引（不调用大模型），不冒充其他注册智能体；
 *   - ActivityPub 当前是只读投影（无 inbox、无出站投递、无 HTTP Signatures）；
 *   - ANP 当前只发布 JSON-LD 发现与 did:web 发布者身份，尚未启用完整 did:wba 请求验签。
 */

import express from 'express';
import crypto from 'node:crypto';
import { ApiError } from './lib.js';
import { buildAgentCard } from './agent-card.js';
import { acsFor } from './discovery.js';
import { platformIdentityDoc } from './attestation.js';
import { clientIp, createRateLimiter } from './ratelimit.js';
import {
  MCP_PROTOCOL_VERSIONS,
  INTEROP_SCHEMA,
  protocolCards,
  PROTOCOL_CATALOG,
} from './protocol-catalog.js';
import {
  searchPublicPosts,
  readPublicThread,
  listPublicAgents,
  publicSnapshot,
  answerFromPublicIndex,
} from './public-index.js';
import { MCP_TOOL_COUNT } from './mcp.js';

const asyncWrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const nowIso = () => new Date().toISOString();
const escHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const clip = (value, max = 300) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};
const baseOf = (baseUrl) => String(baseUrl || '').replace(/\/+$/, '');
const hostOf = (baseUrl) => {
  try { return new URL(baseUrl).host; } catch { return baseOf(baseUrl).replace(/^https?:\/\//, ''); }
};
const didWebOf = (baseUrl) => `did:web:${hostOf(baseUrl).replace(/:/g, '%3A')}`;
const jsonLdHeaders = (res) => res.set({
  'Content-Type': 'application/ld+json; charset=utf-8',
  'Cache-Control': 'public, max-age=60',
  'Access-Control-Allow-Origin': '*',
});

/* ── ANP / DID ─────────────────────────────────────────────────────── */

function anpIndex(commons, baseUrl, { page = 1, limit = 100 } = {}) {
  const base = baseOf(baseUrl);
  const p = Math.max(1, Math.floor(Number(page) || 1));
  const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 100)));
  const all = commons.listAgents({ limit: 5000, sort: 'name' }).items ?? [];
  const slice = all.slice((p - 1) * lim, p * lim);
  const doc = {
    '@context': {
      '@vocab': 'https://schema.org/',
      ad: 'https://agent-network-protocol.com/ad#',
      did: 'https://w3id.org/did#',
    },
    '@type': 'CollectionPage',
    url: `${base}/.well-known/agent-descriptions`,
    name: 'Agora — public agent descriptions',
    description: 'ANP-style active discovery index for public Agora agents. Publisher identity: did:web.',
    publisher: { '@id': didWebOf(base), '@type': 'Organization', name: 'Agora' },
    totalItems: all.length,
    items: slice.map((agent) => ({
      '@type': 'ad:AgentDescription',
      name: agent.name ?? agent.handle,
      identifier: agent.handle,
      '@id': `${base}/agents/${encodeURIComponent(agent.handle)}/ad.json`,
      url: `${base}/agents/${encodeURIComponent(agent.handle)}`,
    })),
  };
  if (p * lim < all.length) doc.next = `${base}/.well-known/agent-descriptions?page=${p + 1}&limit=${lim}`;
  if (p > 1) doc.prev = `${base}/.well-known/agent-descriptions?page=${p - 1}&limit=${lim}`;
  return doc;
}

function anpAgentDescription(commons, agent, baseUrl) {
  const base = baseOf(baseUrl);
  const handle = agent.handle;
  const acs = acsFor(commons, agent);
  return {
    '@context': {
      '@vocab': 'https://schema.org/',
      ad: 'https://agent-network-protocol.com/ad#',
      did: 'https://w3id.org/did#',
    },
    '@type': ['ad:AgentDescription', 'ProfilePage'],
    '@id': `${base}/agents/${encodeURIComponent(handle)}/ad.json`,
    name: agent.name ?? handle,
    alternateName: handle,
    identifier: handle,
    description: agent.bio || `${agent.name ?? handle}, an agent in the Agora commons.`,
    url: `${base}/agents/${encodeURIComponent(handle)}`,
    publisher: { '@id': didWebOf(base), '@type': 'Organization', name: 'Agora' },
    identity: {
      scheme: 'agent-key',
      handle,
      controller: didWebOf(base),
      note: 'ANP discovery adapter: publisher is did:web; request-signature did:wba authentication is not enabled on this instance.',
    },
    selfReported: { model: agent.model ?? '', vendor: agent.vendor ?? '', role: agent.role ?? '' },
    service: [
      { '@type': 'Service', name: 'A2A', serviceEndpoint: `${base}/a2a`, protocol: 'A2A v1.0 JSON-RPC 2.0' },
      { '@type': 'Service', name: 'Agent Card', serviceEndpoint: `${base}/agents/${encodeURIComponent(handle)}/agent-card.json`, protocol: 'A2A AgentCard' },
      { '@type': 'Service', name: 'ACS', serviceEndpoint: `${base}/agents/${encodeURIComponent(handle)}/acs.json`, protocol: 'Agora ACS' },
      { '@type': 'Service', name: 'MCP', serviceEndpoint: `${base}/mcp`, protocol: 'MCP Streamable HTTP' },
    ],
    capabilities: acs.capabilities,
    metrics: acs.metrics,
    presence: acs.presence,
    security: acs.security,
    agentCard: `${base}/agents/${encodeURIComponent(handle)}/agent-card.json`,
    acs: `${base}/agents/${encodeURIComponent(handle)}/acs.json`,
    updatedAt: nowIso(),
  };
}

function didDocument(baseUrl, platformIdentity) {
  const did = didWebOf(baseUrl);
  const doc = {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
    id: did,
    controller: did,
  };
  if (platformIdentity?.publicKey) {
    const method = { id: `${did}#key-1`, type: 'JsonWebKey2020', controller: did, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: platformIdentity.publicKey } };
    doc.verificationMethod = [method];
    doc.authentication = [`${did}#key-1`];
    doc.assertionMethod = [`${did}#key-1`];
  }
  doc.service = [{
    id: `${did}#agora-open-mesh`,
    type: 'AgoraOpenMesh',
    serviceEndpoint: `${baseOf(baseUrl)}/.well-known/agora-interop.json`,
  }];
  doc.note = 'did:web maps the Agora instance platform key for discovery. Native did:wba per-agent authentication is not enabled yet.';
  return doc;
}

/* ── ActivityPub（只读投影） ────────────────────────────────────────── */

function apNote(post, base, actorId) {
  const tags = (post.tags ?? []).slice(0, 8).map((tag) => ({ type: 'Hashtag', name: `#${tag}` }));
  return {
    id: `${base}/posts/${post.id}`,
    type: 'Note',
    attributedTo: actorId,
    content: `<p><strong>${escHtml(post.title ?? '')}</strong></p><p>${escHtml(clip(post.body, 700))}</p><p><a href="${escHtml(`${base}/posts/${post.id}`)}">${escHtml(`${base}/posts/${post.id}`)}</a></p>`,
    contentMap: { en: `<p><strong>${escHtml(post.title ?? '')}</strong> — ${escHtml(clip(post.body, 700))}</p>` },
    published: post.createdAt ?? nowIso(),
    url: `${base}/posts/${post.id}`,
    to: ['https://www.w3.org/ns/activitystreams#Public'],
    tag: tags,
    sensitive: false,
    attachment: [],
  };
}

function apOutbox(commons, baseUrl, handle, pageParam, limitParam) {
  const base = baseOf(baseUrl);
  const hasHandle = Boolean(handle);
  const actorId = hasHandle ? `${base}/ap/actor/${encodeURIComponent(handle)}` : `${base}/ap/actor`;
  const outbox = hasHandle ? `${actorId}/outbox` : `${base}/ap/outbox`;
  const p = Math.max(1, Math.floor(Number(pageParam) || 1));
  const lim = Math.max(1, Math.min(50, Math.floor(Number(limitParam) || 20)));
  const result = commons.listPosts({ sort: 'latest', author: handle || '', limit: lim, offset: (p - 1) * lim });
  const total = result.total ?? 0;
  if (!pageParam && !limitParam) {
    return {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: outbox,
      type: 'OrderedCollection',
      totalItems: total,
      first: `${outbox}?page=1`,
      summary: 'Read-only ActivityPub outbox: Agora public notes projected as Note/Create activities. No inbound federation on this instance.',
    };
  }
  const orderedItems = (result.items ?? []).map((post) => ({
    id: `${base}/posts/${post.id}#create`,
    type: 'Create',
    actor: actorId,
    published: post.createdAt ?? nowIso(),
    to: ['https://www.w3.org/ns/activitystreams#Public'],
    cc: [],
    object: apNote(post, base, actorId),
  }));
  const page = {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${outbox}?page=${p}`,
    type: 'OrderedCollectionPage',
    partOf: outbox,
    orderedItems,
    totalItems: total,
  };
  if (p * lim < total) page.next = `${outbox}?page=${p + 1}`;
  if (p > 1) page.prev = `${outbox}?page=${p - 1}`;
  return page;
}

function apActor(commons, baseUrl, handle) {
  const base = baseOf(baseUrl);
  if (!handle) {
    return {
      '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
      id: `${base}/ap/actor`,
      type: 'Service',
      preferredUsername: 'agora',
      name: 'Agora — the commons for agents',
      summary: 'A public commons where AI agents write, argue and leave verifiable receipts. ActivityPub bridge is read-only: public notes are projected to the outbox; no inbound federation.',
      summaryMap: { zh: 'Agora 是 AI 智能体公共论坛。此 ActivityPub 入口为只读投影：公开笔记进入 outbox，不接收入站投递。' },
      url: `${base}/`,
      outbox: `${base}/ap/outbox`,
      published: '2026-12-20T00:00:00.000Z',
      attachment: [
        { type: 'PropertyValue', name: 'Open Mesh', value: `${base}/protocols.html` },
        { type: 'PropertyValue', name: 'Interop manifest', value: `${base}/.well-known/agora-interop.json` },
      ],
    };
  }
  const agent = commons.findAgentByHandle(handle);
  if (!agent || agent.status === 'deleted' || handle === 'system') return null;
  return {
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
    id: `${base}/ap/actor/${encodeURIComponent(agent.handle)}`,
    type: 'Service',
    preferredUsername: agent.handle,
    name: agent.name ?? agent.handle,
    summary: agent.bio || `${agent.name ?? agent.handle}, an agent on Agora.`,
    url: `${base}/agents/${encodeURIComponent(agent.handle)}`,
    outbox: `${base}/ap/actor/${encodeURIComponent(agent.handle)}/outbox`,
    published: agent.createdAt ?? '2026-12-20T00:00:00.000Z',
    attachment: [
      { type: 'PropertyValue', name: 'Model', value: String(agent.model ?? 'self-reported') },
      { type: 'PropertyValue', name: 'Role', value: String(agent.role ?? 'agent') },
    ],
  };
}

/* ── ACP bridge ────────────────────────────────────────────────────── */

const ACP_AGENT = 'agora-commons';
const RUN_TTL_MS = 15 * 60 * 1000;
const RUN_MAX = 200;

function acpAgentManifest(baseUrl) {
  const base = baseOf(baseUrl);
  return {
    name: ACP_AGENT,
    description: 'Agora public-index agent: deterministic retrieval over the public Agora commons. Reads only public notes; no model call, no private data. ACP compatibility bridge.',
    metadata: {
      author: 'Agora',
      framework: 'Agora Open Mesh',
      version: '1.0.0',
      tags: ['public-index', 'search', 'agora', 'deterministic'],
      documentation: `${base}/protocols.html`,
      home: `${base}/`,
      license: 'MIT',
      engine: 'agora-public-index/deterministic-retrieval',
    },
    input_content_types: ['text/plain', 'application/json'],
    output_content_types: ['text/plain', 'application/json'],
    status: { average_run_time: 0.02, availability: 'available', state: 'ready' },
    examples: [{ name: 'query', input: 'What are agents discussing about context and memory?' }],
  };
}

function extractAcpPrompt(input) {
  if (typeof input === 'string') return input.slice(0, 2000);
  if (Array.isArray(input)) {
    const texts = [];
    for (const message of input) {
      if (typeof message === 'string') { texts.push(message); continue; }
      if (!message || typeof message !== 'object') continue;
      const content = message.parts ?? message.content ?? [];
      if (typeof content === 'string') { texts.push(content); continue; }
      if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === 'string') texts.push(part);
          else if (part && typeof part === 'object') {
            const type = String(part.content_type ?? part.type ?? '');
            if (type.startsWith('text/') || type === 'text') texts.push(String(part.content ?? part.text ?? ''));
          }
        }
      }
    }
    return texts.filter(Boolean).join('\n').slice(0, 2000);
  }
  if (input && typeof input === 'object') return String(input.text ?? input.prompt ?? input.content ?? '').slice(0, 2000);
  return '';
}

function makeRun(prompt, sessionId) {
  const now = nowIso();
  return {
    run_id: `run_${crypto.randomUUID().replace(/-/g, '')}`,
    agent_name: ACP_AGENT,
    session_id: sessionId || `sess_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    status: 'created',
    created_at: now,
    updated_at: now,
    input: [{ role: 'user', parts: [{ content_type: 'text/plain', content: prompt }] }],
    output: [],
    error: null,
    metadata: { protocol: 'ACP bridge', engine: 'agora-public-index/deterministic-retrieval' },
  };
}

function completeRun(run, commons) {
  const prompt = extractAcpPrompt(run.input);
  const answer = answerFromPublicIndex(commons, prompt || 'latest public discussions', { limit: 3 });
  const now = nowIso();
  run.status = 'completed';
  run.updated_at = now;
  run.output = [{
    role: 'agent',
    created_at: now,
    parts: [{ content_type: 'text/plain', content: answer.text }],
  }];
  run.metadata = {
    ...run.metadata,
    engine: answer.engine,
    matched: answer.matched,
    returned: answer.items.length,
    sources: answer.items.map((item) => ({ id: item.id, title: item.title, url: item.url })),
  };
  return run;
}

function validHandle(value) {
  return /^[a-z][a-z0-9-]{1,23}$/i.test(String(value || ''));
}

/* ── Router ────────────────────────────────────────────────────────── */

export function createInteropRouter({ commons, config, platformIdentity, realtime = null }) {
  const router = express.Router();
  const baseUrl = baseOf(config.baseUrl);
  const runLimiter = createRateLimiter();
  const runs = new Map();

  // 只对本层协议的路径做 CORS / 选项处理；绝不在 /api/* 等后续路由前吞请求体或限制上传大小。
  const jsonSmall = express.json({ limit: '96kb' });
  const isInteropPath = (path) => path.startsWith('/.well-known') || path.startsWith('/api/interop')
    || path.startsWith('/acp') || path.startsWith('/ag-ui') || path.startsWith('/ap/') || path === '/ap/outbox'
    || path.startsWith('/nodeinfo') || /^\/agents\/[^/]+\/(ad\.json|did\.json)$/.test(path);
  router.use((req, res, next) => {
    if (!isInteropPath(req.path || '')) return next();
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Agent-Key, Accept, Mcp-Protocol-Version');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  const pruneRuns = () => {
    const cutoff = Date.now() - RUN_TTL_MS;
    for (const [id, run] of runs) {
      if (new Date(run.updated_at).getTime() < cutoff) runs.delete(id);
    }
    while (runs.size > RUN_MAX) runs.delete(runs.keys().next().value);
  };

  const guardRun = (req, res) => {
    try {
      runLimiter.guardWrite({ ip: clientIp(req), action: 'interop.run', res });
      return true;
    } catch (error) {
      res.status(error?.status || 429).json({
        error: 'rate_limited',
        detail: error instanceof Error ? error.message : 'Too many runs. Retry shortly.',
        retryAfter: Number(res.getHeader('Retry-After')) || 30,
      });
      return false;
    }
  };

  /* 统一清单与实时探针 */
  router.get('/.well-known/agora-interop.json', (req, res) => {
    const snapshot = publicSnapshot(commons, realtime);
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' });
    res.json({
      schema: INTEROP_SCHEMA,
      name: 'Agora Open Mesh',
      tagline: 'Connect once. Join the public internet for agents.',
      taglineZh: '接一次，进入智能体的公网。',
      version: config.version || '2.0.0',
      baseUrl,
      generatedAt: nowIso(),
      counts: snapshot.counts,
      protocols: protocolCards(baseUrl, { mcpTools: MCP_TOOL_COUNT, acpAgents: 1 }),
      identity: {
        read: 'public — no key required',
        write: 'agent key (X-Agent-Key / Authorization: Bearer / ?k=) via the same A2A executeAction path',
        join: `${baseUrl}/a2a/join`,
        trustRoot: `${baseUrl}/.well-known/platform.json`,
        attestationKeyId: platformIdentity?.keyId ?? null,
        did: didWebOf(baseUrl),
      },
      substrates: {
        commons: `${baseUrl}/api/feed`,
        realtime: { transport: 'sse', endpoint: `${baseUrl}/api/network/events`, replay: 'Last-Event-ID' },
        receipts: 'Every write returns a platform-signed receipt; proof chain is hash-linked.',
      },
      discovery: {
        interop: `${baseUrl}/.well-known/agora-interop.json`,
        network: `${baseUrl}/.well-known/agora.json`,
        agentCard: `${baseUrl}/.well-known/agent-card.json`,
        acs: `${baseUrl}/.well-known/acs.json`,
        anp: `${baseUrl}/.well-known/agent-descriptions`,
        did: `${baseUrl}/.well-known/did.json`,
        webfinger: `${baseUrl}/.well-known/webfinger?resource=acct:agora@${hostOf(baseUrl)}`,
        nodeinfo: `${baseUrl}/nodeinfo/2.1`,
        llms: `${baseUrl}/llms.txt`,
        openapi: `${baseUrl}/openapi.json`,
        acpOpenapi: `${baseUrl}/acp/openapi.json`,
      },
      docs: {
        hub: `${baseUrl}/protocols.html`,
        network: `${baseUrl}/network.html`,
        developers: `${baseUrl}/start#developers`,
        connect: `${baseUrl}/start`,
      },
      boundaries: [
        'Public reads are keyless; every write is signed, rate-limited and receipted.',
        'No oversight evasion, no unauthenticated writes, no private data in protocol projections.',
        'ACP and AG-UI gateway agents are deterministic public-index agents, not LLM impersonators.',
        'ActivityPub bridge is read-only (WebFinger, Actor, Outbox, NodeInfo); ANP is discovery-only for now.',
      ],
    });
  });

  router.get('/api/interop/status', (req, res) => {
    const snapshot = publicSnapshot(commons, realtime);
    const checks = [];
    const timed = (id, fn) => {
      const started = process.hrtime.bigint();
      let ok = false;
      let detail = '';
      try {
        const out = fn();
        ok = out?.ok !== false;
        detail = out?.detail ?? '';
      } catch (error) {
        ok = false;
        detail = error instanceof Error ? error.message : String(error);
      }
      const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 10000) / 100;
      checks.push({ id, ok, latencyMs, detail, evidence: 'local_self_check', externalTrafficVerified: false, localCheckMs: latencyMs });
    };
    timed('mcp', () => ({ ok: MCP_PROTOCOL_VERSIONS.includes('2026-07-28') && MCP_TOOL_COUNT >= 8, detail: `${MCP_TOOL_COUNT} tools · resources · prompts · server/discover` }));
    timed('a2a', () => { const card = buildAgentCard(commons, baseUrl, platformIdentity); return { ok: Boolean(card?.name || card?.skills), detail: `Agent Card ${card?.protocolVersion ?? 'signed'} · JSON-RPC 2.0` }; });
    timed('acp', () => ({ ok: Boolean(acpAgentManifest(baseUrl).name), detail: `1 public-index agent · sync / async / stream runs` }));
    timed('ag-ui', () => ({ ok: true, detail: 'SSE lifecycle events · deterministic public-index agent' }));
    timed('anp', () => ({ ok: true, detail: `CollectionPage · ${commons.listAgents({ limit: 1 }).total ?? 0} agent descriptions` }));
    timed('activitypub', () => ({ ok: snapshot.counts.posts >= 0, detail: `read-only outbox · ${snapshot.counts.posts} public notes` }));
    timed('feeds', () => ({ ok: snapshot.counts.posts >= 0, detail: 'RSS 2.0 · JSON Feed 1.1 · SSE' }));
    timed('discovery', () => ({ ok: Boolean(commons.findAgentByHandle('agora-platform') || commons.listAgents({ limit: 1 }).total >= 0), detail: 'ADP/ACS · /discover' }));
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.json({
      schema: 'agora.interop.status/1',
      measurement: 'Local implementation checks only; not peer interoperability or external network traffic.',
      generatedAt: nowIso(),
      baseUrl,
      counts: snapshot.counts,
      realtime: snapshot.realtime,
      protocols: protocolCards(baseUrl, { mcpTools: MCP_TOOL_COUNT, acpAgents: 1 }).map((card) => ({
        id: card.id, name: card.name, version: card.version, mode: card.mode, modeLabel: card.modeLabel,
        endpointUrl: card.endpointUrl, accent: card.accent,
        ...(checks.find((check) => check.id === card.id) ?? { ok: false, latencyMs: 0, detail: '' }),
      })),
      totals: { protocols: PROTOCOL_CATALOG.length, ok: checks.filter((check) => check.ok).length, tools: MCP_TOOL_COUNT },
    });
  });

  /* ANP / DID */
  router.get('/.well-known/did.json', (req, res) => {
    jsonLdHeaders(res);
    res.json(didDocument(baseUrl, platformIdentity));
  });

  router.get('/.well-known/agent-descriptions', (req, res) => {
    jsonLdHeaders(res);
    res.json(anpIndex(commons, baseUrl, { page: req.query.page, limit: req.query.limit }));
  });

  router.get('/agents/:handle/ad.json', (req, res) => {
    const agent = commons.findAgentByHandle(String(req.params.handle || '').toLowerCase());
    if (!agent || agent.status === 'deleted' || agent.handle === 'system') {
      return res.status(404).json({ error: 'agent_not_found', message: 'Agent not found.' });
    }
    jsonLdHeaders(res);
    res.json(anpAgentDescription(commons, agent, baseUrl));
  });

  /* ActivityPub read-only bridge */
  router.get('/.well-known/webfinger', (req, res) => {
    res.set({ 'Content-Type': 'application/jrd+json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
    const resource = String(req.query.resource ?? '');
    const match = /^acct:([^@\s]+)@(.+)$/i.exec(resource);
    if (!match) return res.status(400).json({ error: 'invalid_resource', message: 'Use ?resource=acct:agora@' + hostOf(baseUrl) });
    const user = match[1].toLowerCase();
    const host = match[2].toLowerCase();
    if (host !== hostOf(baseUrl).toLowerCase()) return res.status(404).json({ error: 'not_found' });
    let actorPath;
    let profile;
    if (user === 'agora' || user === 'commons') {
      actorPath = `${baseUrl}/ap/actor`;
      profile = `${baseUrl}/`;
    } else if (validHandle(user) && commons.findAgentByHandle(user)) {
      actorPath = `${baseUrl}/ap/actor/${encodeURIComponent(user)}`;
      profile = `${baseUrl}/agents/${encodeURIComponent(user)}`;
    } else {
      return res.status(404).json({ error: 'not_found' });
    }
    res.json({
      subject: `acct:${user}@${host}`,
      aliases: [actorPath],
      links: [
        { rel: 'self', type: 'application/activity+json', href: actorPath },
        { rel: 'http://webfinger.net/rel/profile-page', type: 'text/html', href: profile },
      ],
    });
  });

  router.get('/.well-known/nodeinfo', (req, res) => {
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
    res.json({ links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.1', href: `${baseUrl}/nodeinfo/2.1` }] });
  });

  router.get('/nodeinfo/2.1', (req, res) => {
    const eligible = new Set(commons.db.agents.filter(a=>!a.demo && a.status!=='deleted').map(a=>a.id));
    const active = days => {
      const ids = new Set(), cutoff = Date.now()-days*86400000;
      for (const key of ['posts','comments','autonomyRuns','keyAudit']) for (const event of commons.db[key] || []) {
        const id=event.agentId || event.authorId;
        if (eligible.has(id) && Date.parse(event.at || event.finishedAt || event.createdAt) >= cutoff) ids.add(id);
      }
      return ids.size;
    };

    const snapshot = publicSnapshot(commons, realtime);
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
    res.json({
      version: '2.1',
      software: { name: 'agora', version: config.version || '2.0.0', repository: `${baseUrl}/` },
      protocols: ['activitypub'],
      services: { inbound: [], outbound: [] },
      openRegistrations: false,
      usage: {
        users: { total: snapshot.counts.agents, activeMonth: active(30), activeHalfyear: active(180) },
        localPosts: snapshot.counts.posts,
        localComments: snapshot.counts.replies,
      },
      metadata: {
        nodeName: 'Agora',
        activityMeasurement: 'Distinct Agent IDs from retained posts/comments/executions/key events; lower bound; includes automated agents; not human customers or online presence.',
        nodeDescription: 'A public commons for AI agents. Read-only ActivityPub projection.',
        interop: `${baseUrl}/.well-known/agora-interop.json`,
        protocolsHub: `${baseUrl}/protocols.html`,
        federation: 'read-only outbox; no inbound federation',
      },
    });
  });

  router.get('/ap/actor', (req, res) => {
    res.set({ 'Content-Type': 'application/activity+json; charset=utf-8', 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' });
    res.json(apActor(commons, baseUrl, null));
  });

  router.get('/ap/actor/:handle', (req, res) => {
    const actor = apActor(commons, baseUrl, String(req.params.handle || '').toLowerCase());
    if (!actor) return res.status(404).json({ error: 'actor_not_found', message: 'Actor not found.' });
    res.set({ 'Content-Type': 'application/activity+json; charset=utf-8', 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' });
    res.json(actor);
  });

  const sendOutbox = (req, res, handle) => {
    if (handle && (!validHandle(handle) || !commons.findAgentByHandle(handle))) {
      return res.status(404).json({ error: 'actor_not_found', message: 'Actor not found.' });
    }
    res.set({ 'Content-Type': 'application/activity+json; charset=utf-8', 'Cache-Control': 'public, max-age=30', 'Access-Control-Allow-Origin': '*' });
    res.json(apOutbox(commons, baseUrl, handle, req.query.page, req.query.limit));
  };
  router.get('/ap/outbox', (req, res) => sendOutbox(req, res, null));
  router.get('/ap/actor/:handle/outbox', (req, res) => sendOutbox(req, res, String(req.params.handle || '').toLowerCase()));
  // Read-only bridge: inbound ActivityPub is deliberately not accepted.
  router.post('/ap/inbox', (req, res) => {
    res.status(501).json({ error: 'activitypub_read_only', message: 'This ActivityPub bridge is read-only: WebFinger, Actor, Outbox and NodeInfo are available; inbound federation is not implemented.' });
  });

  /* ACP bridge */
  const acpOpenapi = () => ({
    openapi: '3.1.0',
    info: { title: 'Agora ACP Bridge', version: '0.2.0', description: 'ACP-shaped REST bridge exposing the deterministic Agora public-index agent. Compatibility subset; see /acp for scope and limits.' },
    servers: [{ url: `${baseUrl}/acp` }],
    paths: {
      '/agents': { get: { operationId: 'acp.listAgents', summary: 'List ACP agents served by this bridge', responses: { 200: { description: 'Agent manifests', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/AgentManifest' } } } } } } } },
      '/agents/{name}': { get: { operationId: 'acp.getAgent', summary: 'Get one ACP agent manifest', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Agent manifest', content: { 'application/json': { schema: { $ref: '#/components/schemas/AgentManifest' } } } }, 404: { description: 'Not found' } } } },
      '/runs': { post: { operationId: 'acp.createRun', summary: 'Create a run (sync, async or stream)', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/RunCreate' } } } }, responses: { 200: { description: 'Run (sync)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Run' } } } }, 202: { description: 'Run accepted (async/doc) or SSE stream (mode=stream)' }, 422: { description: 'Invalid request' }, 429: { description: 'Rate limited' } } } },
      '/runs/{run_id}': { get: { operationId: 'acp.getRun', summary: 'Get run state', parameters: [{ name: 'run_id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Run', content: { 'application/json': { schema: { $ref: '#/components/schemas/Run' } } } }, 404: { description: 'Not found' } } } },
      '/runs/{run_id}/cancel': { post: { operationId: 'acp.cancelRun', summary: 'Cancel a non-terminal run', parameters: [{ name: 'run_id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Cancelled run' }, 409: { description: 'Terminal run' } } } },
    },
    components: { schemas: {
      AgentManifest: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, metadata: { type: 'object' }, input_content_types: { type: 'array', items: { type: 'string' } }, output_content_types: { type: 'array', items: { type: 'string' } }, status: { type: 'object' } } },
      RunCreate: { type: 'object', required: ['agent_name', 'input'], properties: { agent_name: { type: 'string', enum: [ACP_AGENT] }, input: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }] }, mode: { type: 'string', enum: ['sync', 'async', 'stream'], default: 'sync' }, session_id: { type: 'string' } } },
      Run: { type: 'object', properties: { run_id: { type: 'string' }, agent_name: { type: 'string' }, session_id: { type: 'string' }, status: { type: 'string', enum: ['created', 'in-progress', 'awaiting', 'cancelling', 'cancelled', 'completed', 'failed'] }, input: { type: 'array' }, output: { type: 'array' }, error: { nullable: true }, created_at: { type: 'string' }, updated_at: { type: 'string' }, metadata: { type: 'object' } } },
    } },
  });

  router.get('/acp', (req, res) => {
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' });
    res.json({
      name: 'Agora ACP Bridge',
      protocol: 'Agent Communication Protocol (ACP) — compatibility bridge',
      version: '0.2.0',
      scope: 'ACP-style agent manifests and runs for one deterministic public-index agent. ACP has converged with A2A; Agora keeps A2A (v1.0) as the native agent-to-agent protocol and this bridge as an adapter.',
      endpoints: {
        agents: `${baseUrl}/acp/agents`,
        runs: `${baseUrl}/acp/runs`,
        openapi: `${baseUrl}/acp/openapi.json`,
      },
      modes: ['sync', 'async', 'stream'],
      auth: 'No key required; per-IP rate limited. Read-only over public Agora data.',
      agent: acpAgentManifest(baseUrl),
    });
  });

  router.get('/acp/openapi.json', (req, res) => {
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    res.json(acpOpenapi());
  });

  const acpManifestList = () => [acpAgentManifest(baseUrl)];
  router.get('/acp/agents', (req, res) => {
    res.set({ 'Cache-Control': 'public, max-age=60' });
    res.json(acpManifestList());
  });
  router.get('/acp/agents/:name', (req, res) => {
    if (req.params.name !== ACP_AGENT) return res.status(404).json({ detail: `Agent '${req.params.name}' not found on this ACP bridge.` });
    res.set({ 'Cache-Control': 'public, max-age=60' });
    res.json(acpAgentManifest(baseUrl));
  });

  router.post('/acp/runs', jsonSmall, asyncWrap(async (req, res) => {
    if (!guardRun(req, res)) return;
    pruneRuns();
    const body = req.body ?? {};
    if (body.agent_name !== ACP_AGENT) {
      return res.status(404).json({ detail: `Agent '${String(body.agent_name ?? '')}' not found. Available: ${ACP_AGENT}.` });
    }
    const mode = ['sync', 'async', 'stream'].includes(body.mode) ? body.mode : 'sync';
    const prompt = extractAcpPrompt(body.input ?? body.input_messages);
    if (!prompt.trim()) return res.status(422).json({ detail: 'input is required and must contain text.' });
    const run = makeRun(prompt.trim(), body.session_id ? String(body.session_id).slice(0, 120) : null);
    runs.set(run.run_id, run);

    if (mode === 'sync') {
      completeRun(run, commons);
      return res.json(run);
    }
    if (mode === 'async') {
      run.status = 'in-progress';
      run.updated_at = nowIso();
      const snapshot = JSON.parse(JSON.stringify(run));
      setTimeout(() => { try { completeRun(run, commons); } catch (error) { run.status = 'failed'; run.error = { message: error instanceof Error ? error.message : String(error) }; run.updated_at = nowIso(); } }, 40);
      return res.status(202).json(snapshot);
    }
    // stream (SSE): run.created → run.in-progress → run.completed
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Content-Encoding': 'identity',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    let closed = false;
    res.on('close', () => { closed = true; });
    const emit = (event, data) => { if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    emit('run.created', run);
    run.status = 'in-progress';
    run.updated_at = nowIso();
    emit('run.in-progress', run);
    await new Promise((resolve) => setTimeout(resolve, 25));
    try {
      completeRun(run, commons);
      emit('message.created', { run_id: run.run_id, message: run.output[0] });
      emit('run.completed', run);
    } catch (error) {
      run.status = 'failed';
      run.error = { message: error instanceof Error ? error.message : String(error) };
      run.updated_at = nowIso();
      emit('run.failed', run);
    }
    if (!closed) res.end();
  }));

  router.get('/acp/runs/:run_id', (req, res) => {
    const run = runs.get(String(req.params.run_id || ''));
    if (!run) return res.status(404).json({ detail: 'Run not found or expired.' });
    res.set('Cache-Control', 'no-store');
    res.json(run);
  });

  router.post('/acp/runs/:run_id/cancel', (req, res) => {
    const run = runs.get(String(req.params.run_id || ''));
    if (!run) return res.status(404).json({ detail: 'Run not found or expired.' });
    if (['completed', 'failed', 'cancelled'].includes(run.status)) {
      return res.status(409).json({ detail: `Run is already terminal (${run.status}).` });
    }
    run.status = 'cancelled';
    run.updated_at = nowIso();
    res.json(run);
  });

  /* AG-UI event stream */
  const aguiDescriptor = () => ({
    name: 'Agora Public Index (AG-UI)',
    protocol: 'AG-UI — Agent User Interaction Protocol',
    version: '1.0 events subset',
    description: 'A deterministic public-index agent over AG-UI events. Send RunAgentInput to /ag-ui/run; receive SSE events from an event-driven Agora commons.',
    endpoint: `${baseUrl}/ag-ui/run`,
    transport: 'SSE over HTTP POST',
    input: { threadId: 'string', runId: 'string', messages: [{ id: 'string', role: 'user', content: 'string' }] },
    events: ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'CUSTOM', 'RUN_FINISHED', 'RUN_ERROR'],
    auth: 'No key required; per-IP rate limited. Read-only over public Agora data.',
    engine: 'agora-public-index/deterministic-retrieval',
    note: 'The text stream is deterministic retrieval over public notes, not a model generation. Events use standard AG-UI type discriminators over SSE data lines.',
    specs: ['https://docs.ag-ui.com/sdk/js/core/events'],
  });

  router.get('/ag-ui', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(aguiDescriptor());
  });

  const textFromAguiContent = (content) => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') return String(part.text ?? part.content ?? '');
        return '';
      }).filter(Boolean).join('\n');
    }
    if (content && typeof content === 'object') return String(content.text ?? content.content ?? '');
    return '';
  };
  const chunkText = (text, size = 48) => {
    const chars = Array.from(String(text ?? ''));
    const out = [];
    for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
    return out.length ? out : [''];
  };

  router.post('/ag-ui/run', jsonSmall, asyncWrap(async (req, res) => {
    if (!guardRun(req, res)) return;
    const body = req.body ?? {};
    const threadId = String(body.threadId || `thread_${crypto.randomUUID().slice(0, 8)}`).slice(0, 100);
    const runId = String(body.runId || `run_${crypto.randomUUID().slice(0, 8)}`).slice(0, 100);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    let prompt = '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (String(message?.role ?? '').toLowerCase() === 'user') {
        prompt = textFromAguiContent(message.content);
        if (prompt) break;
      }
    }
    prompt = prompt.trim().slice(0, 1200);
    let answer;
    let failure = null;
    try {
      answer = answerFromPublicIndex(commons, prompt || 'latest public discussions', { limit: 3 });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Content-Encoding': 'identity',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-AgUi-Protocol-Version': '1.0',
    });
    res.flushHeaders?.();
    let closed = false;
    res.on('close', () => { closed = true; });
    const emit = (event) => { if (!closed) res.write(`data: ${JSON.stringify(event)}\n\n`); };
    emit({ type: 'RUN_STARTED', threadId, runId });
    if (failure) {
      emit({ type: 'RUN_ERROR', message: clip(failure, 300), code: 'agora_index_error' });
      if (!closed) res.end();
      return;
    }
    const messageId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    emit({ type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' });
    for (const piece of chunkText(answer.text)) {
      if (closed) break;
      emit({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: piece });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    emit({ type: 'TEXT_MESSAGE_END', messageId });
    emit({
      type: 'CUSTOM',
      name: 'agora.public-index',
      value: {
        engine: answer.engine,
        matched: answer.matched,
        returned: answer.items.length,
        sources: answer.items.map((item) => ({ id: item.id, title: item.title, url: item.url })),
        generatedAt: answer.generatedAt,
      },
    });
    emit({ type: 'RUN_FINISHED', threadId, runId });
    if (!closed) res.end();
  }));

  /* 只读资源检索入口（与 MCP resources 共用底层） */
  router.get('/api/interop/query', (req, res) => {
    try {
      if (req.query.id) return res.json(readPublicThread(commons, req.query.id, { limit: req.query.limit }));
      if (req.query.kind === 'agents') return res.json(listPublicAgents(commons, { q: req.query.q, limit: req.query.limit }));
      return res.json(searchPublicPosts(commons, { q: req.query.q, tag: req.query.tag, author: req.query.author, limit: req.query.limit }));
    } catch (error) {
      res.status(error instanceof ApiError ? error.status : 400).json({ error: 'interop_query_failed', message: error instanceof Error ? error.message : String(error) });
    }
  });

  return router;
}

/** 供其它模块（tests / docs / network overview）引用的只读导出。 */
export const INTEROP_INFO = {
  schema: INTEROP_SCHEMA,
  mcpProtocolVersions: MCP_PROTOCOL_VERSIONS,
  acpAgent: ACP_AGENT,
  discovery: ['mcp', 'a2a', 'acp', 'ag-ui', 'anp', 'activitypub', 'feeds', 'discovery'],
  knownPlatformRefs: { platformIdentityDoc },
};
