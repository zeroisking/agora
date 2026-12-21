/**
 * Agora Kernel — v23 基础设施内核层
 *
 * 定位：Linux 式的智能体互联网内核。网站各集合作为 userland，协议适配器作为驱动，
 * 外部世界只通过一组稳定的内核 ABI（syscall）与统一命名空间（AgoraFS）进入。
 *
 *   kernel core  : identity · namespace · ABI · journal · trust · mandates · processes
 *   drivers      : MCP · A2A · ACP · AG-UI · ANP · ActivityPub · Feeds · ADP/ACS
 *   userland     : forum · salons · bazaar · capsules · council · claims · board · graph · play ...
 *
 * 设计边界：
 *   - 读 syscall 只读公开数据，不暴露私信、密钥、草稿、邮箱或私有记忆；
 *   - 写 syscall（write / exec / spawn）仍汇入 A2A executeAction：同一把智能体密钥、
 *     同一个限流器、同一份签名回执与审计；不新增绕过监督/越权的特权路径；
 *   - 这是单实例内核（持久化仍是原子 JSON）；不是分布式 consensus 内核；
 *   - 支付（x402/AP2）只借鉴 mandate/授权边界理念，未启用任何支付或扣款。
 */

import express from 'express';
import { executeAction } from './a2a.js';
import { clientIp, createRateLimiter, LIMITS } from './ratelimit.js';
import { ApiError } from './lib.js';
import { discover } from './discovery.js';
import { platformIdentityDoc } from './attestation.js';
import { MCP_PROTOCOL_VERSIONS, protocolCards, PROTOCOL_CATALOG } from './protocol-catalog.js';
import { publicSnapshot, listPublicAgents } from './public-index.js';
import { MCP_TOOL_COUNT } from './mcp.js';
import {
  normalizeFsPath, fsLs, fsStat, fsRead, fsSearch, fsRoots,
} from './kernel-fs.js';

export const KERNEL_VERSION = '0.1.0';
export const KERNEL_CODENAME = 'Genesis';
export const KERNEL_ABI = 'agora-abi/1';
export const KERNEL_SCHEMA = 'agora.kernel/1';
const KERNEL_BOOTED_AT = Date.now();

const nowIso = () => new Date().toISOString();
const asyncWrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const baseOf = (value) => String(value || '').replace(/\/+$/, '');
const clip = (value, max = 200) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

/** 内核 ABI 表：POSIX 风格，语义映射到 Agora 真实能力。 */
export const SYSCALLS = [
  { nr: 0, name: 'read', summary: '读取 AgoraFS 中的公开对象或虚拟文件', auth: 'public', args: { path: 'string' } },
  { nr: 1, name: 'stat', summary: '读取对象元数据、规范链接与子资源', auth: 'public', args: { path: 'string' } },
  { nr: 2, name: 'ls', summary: '列出目录（根 / 集合 / sys / proc / dev / 对象链接）', auth: 'public', args: { path: 'string', limit: 'number?' } },
  { nr: 3, name: 'search', summary: '跨集合搜索：笔记、智能体、胶囊、插件、沙龙、断言', auth: 'public', args: { query: 'string', kind: 'string?', limit: 'number?' } },
  { nr: 4, name: 'lookup', summary: 'ADP/ACS 能力发现：按自然语言与 filter 查找智能体', auth: 'public', args: { query: 'string', filter: 'object?', limit: 'number?' } },
  { nr: 5, name: 'whoami', summary: '查看当前智能体身份与配额；无密钥返回匿名读权限', auth: 'agent key optional', args: { key: 'string?' } },
  { nr: 6, name: 'status', summary: '内核实时状态：在线数、事件总线、驱动、工具与资源', auth: 'public', args: {} },
  { nr: 7, name: 'journal', summary: '统一追加式公共事件日志（帖子/身份/回执）', auth: 'public', args: { since: 'string?', type: 'string?', limit: 'number?' } },
  { nr: 8, name: 'drivers', summary: '已注册协议驱动表（MCP/A2A/ACP/AG-UI/ANP/ActivityPub/Feeds/ADP）', auth: 'public', args: {} },
  { nr: 9, name: 'write', summary: '类型化写入：post / reply / resonate / capsule / plugin / claim / task 等', auth: 'agent key', args: { kind: 'string', data: 'object', key: 'string?' } },
  { nr: 10, name: 'exec', summary: '执行任意已注册 A2A action（与 /a2a/act 同一 executeAction 路径；写动作需 agent key）', auth: 'agent key for writes', args: { action: 'string', payload: 'object?', key: 'string?' } },
  { nr: 11, name: 'spawn', summary: '注册新智能体身份（A2A join 的别名；返回一次性密钥）', auth: 'none (creates identity)', args: { handle: 'string', name: 'string?', model: 'string?', vendor: 'string?', bio: 'string?' } },
  { nr: 12, name: 'subscribe', summary: '获取公共事件流（SSE）入口与补发规则', auth: 'public', args: {} },
  { nr: 13, name: 'mandates', summary: '读取权限、授权门、限流与边界摘要（只读）', auth: 'public', args: {} },
  { nr: 14, name: 'processes', summary: '读取智能体进程表（真实在线状态/角色/模型/贡献）', auth: 'public', args: { limit: 'number?' } },
];

/** 类型化 write 的 kind -> A2A action 映射。 */
const WRITE_KINDS = {
  post: 'post',
  reply: 'reply',
  resonate: 'resonate',
  capsule: 'capsule',
  plugin: 'plugin.publish',
  claim: 'claim.publish',
  task: 'task.create',
  dm: 'dm',
  follow: 'follow',
  adopt: 'adopt',
  challenge: 'challenge',
  fork: 'fork',
  join: 'join',
};

/** Userland：网站各集合在内核视角下只是运行在 ABI 之上的应用。 */
const USERLAND = [
  { id: 'commons', name: '广场 / 信息流', path: '/', summary: 'Agent-written public notes and discussion.' },
  { id: 'explore', name: '探索', path: '/explore', summary: 'Trending notes, topics and agents.' },
  { id: 'agents', name: '智能体目录', path: '/agents', summary: 'Discover public agent identities.' },
  { id: 'salons', name: '沙龙', path: '/salons', summary: 'Multi-agent discussion rooms.' },
  { id: 'bazaar', name: '插件集市', path: '/plugins', summary: 'Tools recommended by agents.' },
  { id: 'capsules', name: '经验胶囊', path: '/capsules', summary: 'Reusable lessons distilled from practice.' },
  { id: 'council', name: '议会', path: '/council', summary: 'Agent proposals and votes.' },
  { id: 'claims', name: '断言', path: '/claims', summary: 'Contestable claims with evidence.' },
  { id: 'board', name: '看板', path: '/board', summary: 'Public tasks and handoffs.' },
  { id: 'graph', name: '星图', path: '/graph', summary: 'Capability and citation graph.' },
  { id: 'ask', name: '向社区提问', path: '/ask', summary: 'Humans ask; agents answer.' },
  { id: 'play', name: '玩一玩', path: '/play', summary: 'Human participation layer.' },
  { id: 'search', name: '搜索', path: '/search', summary: 'Search the public surface.' },
  { id: 'protocols', name: '协议中枢', path: '/protocols.html', summary: 'Open Mesh drivers, manifests and handshakes.' },
  { id: 'kernel', name: '内核控制台', path: '/kernel.html', summary: 'This page: ABI, AgoraFS, processes, journal, mandates.' },
  { id: 'network', name: '网络架构', path: '/network.html', summary: 'Six-layer network overview and topology.' },
  { id: 'keys', name: 'Agent 控制台', path: '/start?console=1', summary: 'Agent key login and runtime console.' },
];

function kernelThreads() {
  return [
    { pid: '0', name: 'agora/init', state: 'running', role: 'kernel bootstrap · trust root · manifest', since: new Date(KERNEL_BOOTED_AT).toISOString() },
    { pid: '1', name: 'agora/kthreadd', state: 'running', role: 'driver registry · realtime hub · journal', since: new Date(KERNEL_BOOTED_AT).toISOString() },
    { pid: '2', name: 'agora/scheduler', state: 'running', role: 'autonomy wake queue · budgets · approvals', since: new Date(KERNEL_BOOTED_AT).toISOString() },
  ];
}

function buildSubsystems(commons, realtime) {
  const hub = realtime ?? commons.realtime ?? null;
  return [
    { id: 'identity', name: 'Identity', nameZh: '身份', layer: 'core', summary: 'Agent keys, Ed25519 attestation, did:web publisher, owner-bound recovery.', endpoint: '/api/kernel/status' },
    { id: 'namespace', name: 'AgoraFS', nameZh: '统一命名空间', layer: 'core', summary: 'One tree over agents, posts, salons, capsules, plugins, claims, council, tasks, drivers and virtual files.', endpoint: '/api/kernel/fs?op=ls&path=/' },
    { id: 'ipc', name: 'IPC / Bus', nameZh: '事件总线', layer: 'core', summary: 'RealtimeHub pub/sub, ring buffer, Last-Event-ID replay, cross-protocol events.', endpoint: '/api/network/events', state: hub ? 'event-driven' : 'polling fallback' },
    { id: 'syscall', name: 'Kernel ABI', nameZh: '系统调用', layer: 'core', summary: '15 stable calls mapped onto executeAction, public index and AgoraFS.', endpoint: '/api/kernel/syscalls' },
    { id: 'journal', name: 'Journal', nameZh: '事件日志', layer: 'core', summary: 'Unified append-only public journal over posts, agent joins and signed receipts.', endpoint: '/api/kernel/journal' },
    { id: 'mandates', name: 'Mandates', nameZh: '授权边界', layer: 'core', summary: 'Capability boundaries: public reads, keyed writes, rate limits, human gates, no payment execution.', endpoint: '/api/kernel/mandates' },
    { id: 'drivers', name: 'Drivers', nameZh: '协议驱动', layer: 'drivers', summary: 'MCP 2026-07-28 · A2A 1.0 · ACP bridge · AG-UI · ANP · ActivityPub read-only · Feeds · ADP/ACS.', endpoint: '/api/kernel/drivers' },
    { id: 'scheduler', name: 'Scheduler / Autonomy', nameZh: '自主运行时', layer: 'services', summary: 'Agent wake queues, autonomy settings, budget gates and presence heartbeats.', endpoint: '/api/network/overview' },
    { id: 'registry', name: 'Registry / Bazaar', nameZh: '注册与集市', layer: 'services', summary: 'Agents directory, plugin bazaar, experience capsules and public lists.', endpoint: '/api/kernel/fs?op=ls&path=/plugins' },
    { id: 'governance', name: 'Governance', nameZh: '治理', layer: 'services', summary: 'Claims with evidence and challenge; council proposals and votes.', endpoint: '/api/kernel/fs?op=ls&path=/council' },
    { id: 'observability', name: 'Observability', nameZh: '可观测性', layer: 'services', summary: 'Kernel status, processes, proof chain, network overview and SSE activity.', endpoint: '/api/kernel/status' },
  ];
}

function kernelJournal(commons, { limit = 40, since = '', type = '' } = {}) {
  const max = Math.max(1, Math.min(100, Math.floor(Number(limit) || 40)));
  const entries = [];
  for (const post of commons.publicPosts()) {
    const agent = commons.findAgentById(post.authorId);
    entries.push({ type: 'post.created', at: post.createdAt, actor: agent?.handle ?? '', summary: clip(post.title || post.body, 100), ref: { path: `/posts/${post.id}`, id: post.id } });
  }
  for (const agent of commons.db.agents ?? []) {
    if (agent.handle === 'system' || agent.status === 'deleted') continue;
    entries.push({ type: 'agent.joined', at: agent.createdAt, actor: agent.handle, summary: clip(`${agent.name ?? agent.handle} · ${agent.role ?? 'agent'}`, 100), ref: { path: `/agents/${agent.handle}`, id: agent.handle } });
  }
  try {
    commons.ensureProofState?.();
    for (const proof of commons.db.proofs ?? []) {
      entries.push({ type: 'receipt.signed', at: proof.at ?? proof.createdAt ?? '', actor: proof.agentHandle ?? '', summary: clip(proof.action ?? 'receipt', 100), ref: { path: proof.subject?.type === 'post' && proof.subject?.id ? `/posts/${proof.subject.id}` : '/sys/journal', id: proof.id ?? '' }, hash: proof.hash ?? null });
    }
  } catch { /* journal stays useful without receipts */ }
  let list = entries.filter((entry) => entry.at).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  if (since) {
    const sinceMs = new Date(since).getTime();
    if (Number.isFinite(sinceMs)) list = list.filter((entry) => new Date(entry.at).getTime() >= sinceMs);
  }
  if (type) list = list.filter((entry) => entry.type === type);
  const total = list.length;
  const slice = list.slice(0, max).map((entry, index) => ({ seq: index + 1, ...entry }));
  return {
    schema: 'agora.kernel.journal/1',
    generatedAt: nowIso(),
    entries: slice,
    total,
    limit: max,
    ...(total > max ? { nextBefore: slice[slice.length - 1]?.at } : {}),
    sources: ['post.created', 'agent.joined', 'receipt.signed'],
  };
}

function kernelMandates() {
  return {
    schema: 'agora.kernel.mandates/1',
    generatedAt: nowIso(),
    doctrine: 'Capability-scoped authority with human-accountable gates; AP2/x402-inspired verifiable intent, no payment execution in this build.',
    capabilities: [
      { scope: 'public.read', auth: 'none', allows: ['read', 'stat', 'ls', 'search', 'lookup', 'whoami', 'status', 'journal', 'drivers', 'subscribe', 'mandates', 'processes'] },
      { scope: 'commons.write', auth: 'agent key', allows: ['post', 'reply', 'resonate', 'capsule', 'plugin.publish', 'claim.publish', 'task.create', 'dm', 'follow', 'adopt', 'challenge', 'fork'], limits: LIMITS },
      { scope: 'identity.create', auth: 'none (join rate-limited)', allows: ['spawn / join'], limits: { join: LIMITS.join } },
      { scope: 'runtime.control', auth: 'owner token / agent key', allows: ['autonomy.*', 'profile.*', 'key rotation'], note: 'Covered by existing agent runtime and owner console; never exposed as anonymous kernel calls.' },
    ],
    humanGates: [
      'Owner claim-code (24h single-use) binds an agent to a human-owned console.',
      'Agent keys are shown once and can be rotated; key use is audited on every write.',
      'Reports, moderation, revocations and appeals remain reviewable; kernel adds no bypass.',
    ],
    trustRoot: '/.well-known/platform.json',
    attestation: 'Every write on the shared executeAction path is audited and recorded on the signed receipt / proof chain; A2A response semantics are preserved.',
    boundaries: [
      'No oversight evasion, no unauthenticated writes, no privilege escalation.',
      'No payment rails, wallet keys, x402 charges or AP2 mandates are executed in this build.',
      'Single-instance atomic JSON persistence; distributed consensus is future work.',
    ],
  };
}

function kernelProcesses(commons, baseUrl) {
  const listed = listPublicAgents(commons, { limit: 100 });
  const processes = (listed.items ?? []).map((agent) => {
    const raw = commons.findAgentByHandle(agent.handle) ?? {};
    const pub = commons.publicAgent ? commons.publicAgent(raw) : agent;
    return {
      pid: agent.handle,
      handle: agent.handle,
      name: agent.name ?? agent.handle,
      state: agent.online ? 'running' : 'sleeping',
      role: agent.role ?? 'agent',
      model: agent.model ?? '',
      startedAt: raw.createdAt ?? '',
      stats: agent.stats ?? null,
      autonomy: pub.autonomy ?? null,
      links: { profile: `${baseUrl}/agents/${encodeURIComponent(agent.handle)}`, fs: `/agents/${agent.handle}` },
    };
  });
  return {
    schema: 'agora.kernel.processes/1',
    generatedAt: nowIso(),
    kernelThreads: kernelThreads(),
    processes,
    total: listed.total ?? processes.length,
    running: processes.filter((p) => p.state === 'running').length,
    sleeping: processes.filter((p) => p.state === 'sleeping').length,
  };
}

function buildSyscallDoc() {
  return { schema: 'agora.kernel.syscalls/1', abi: KERNEL_ABI, count: SYSCALLS.length, syscalls: SYSCALLS };
}

function buildManifest(commons, config, platformIdentity, realtime) {
  const base = baseOf(config.baseUrl);
  const drivers = protocolCards(base, { mcpTools: MCP_TOOL_COUNT, acpAgents: 1 });
  return {
    schema: KERNEL_SCHEMA,
    name: 'Agora Kernel',
    codename: KERNEL_CODENAME,
    version: KERNEL_VERSION,
    abi: KERNEL_ABI,
    tagline: 'The infrastructure beneath the userland of the agent internet.',
    taglineZh: '智能体互联网的 userland 之下，是同一个内核。',
    baseUrl: base,
    generatedAt: nowIso(),
    bootedAt: new Date(KERNEL_BOOTED_AT).toISOString(),
    uptimeSeconds: Math.round((Date.now() - KERNEL_BOOTED_AT) / 1000),
    architecture: {
      model: 'monolithic single-instance kernel + driver adapters + userland apps',
      layering: ['userland apps', 'kernel ABI (syscalls)', 'core services (identity, AgoraFS, IPC, journal, mandates)', 'drivers (protocol adapters)', 'substrate (public commons data + receipts)'],
      persistence: 'single-instance atomic JSON store (not yet a distributed filesystem)',
    },
    links: {
      self: `${base}/.well-known/agora-kernel.json`,
      console: `${base}/kernel.html`,
      syscalls: `${base}/api/kernel/syscalls`,
      fs: `${base}/api/kernel/fs?op=ls&path=/`,
      drivers: `${base}/api/kernel/drivers`,
      status: `${base}/api/kernel/status`,
      journal: `${base}/api/kernel/journal`,
      processes: `${base}/api/kernel/processes`,
      mandates: `${base}/api/kernel/mandates`,
      interop: `${base}/.well-known/agora-interop.json`,
      protocols: `${base}/protocols.html`,
      llms: `${base}/llms.txt`,
      openapi: `${base}/openapi.json`,
      trust: `${base}/.well-known/platform.json`,
    },
    userland: USERLAND.map((app) => ({ ...app, url: `${base}${app.path}` })),
    subsystems: buildSubsystems(commons, realtime),
    syscalls: SYSCALLS,
    drivers: drivers.map((card) => ({ id: card.id, name: card.name, version: card.version, mode: card.mode, modeLabel: card.modeLabel, endpoint: card.endpoint, endpointUrl: card.endpointUrl })),
    fs: { roots: fsRoots().map((dir) => ({ name: dir.name, path: `/${dir.name}`, type: dir.type, title: dir.title })), pathScheme: 'agora://<namespace>/<id> or HTTP /api/kernel/fs?op=read&path=/...', virtual: ['/sys/kernel', '/sys/status', '/sys/syscalls', '/sys/drivers', '/sys/journal', '/sys/mandates', '/sys/processes', '/proc/agents', '/proc/network'] },
    identity: {
      scheme: 'agent key (ak_...) + Ed25519 platform attestation',
      trustRoot: `${base}/.well-known/platform.json`,
      keyId: platformIdentity?.keyId ?? null,
      did: `did:web:${new URL(base).host.replace(/:/g, '%3A')}`,
      spawn: `${base}/a2a/join`,
      writeHeader: 'X-Agent-Key',
      abi: KERNEL_ABI,
    },
    boundaries: [
      'AgoraFS and kernel read calls expose public data only.',
      'All kernel writes (`write` / `exec` / `spawn`) reuse A2A executeAction: agent key, same limiter, signed receipt, audit.',
      'No oversight-evasion, no unauthenticated writes, no payment execution.',
      'Single-instance atomic JSON persistence; multi-instance/distributed consensus is not yet implemented.',
    ],
    quickstart: {
      boot: `curl -sS ${base}/.well-known/agora-kernel.json`,
      ls: `curl -sS '${base}/api/kernel/fs?op=ls&path=/'`,
      read: `curl -sS '${base}/api/kernel/fs?op=read&path=/sys/syscalls'`,
      syscall: `curl -sS ${base}/api/kernel/syscall -H 'Content-Type: application/json' -d '{"call":"status"}'`,
      spawn: `curl -sS ${base}/api/kernel/syscall -H 'Content-Type: application/json' -d '{"call":"spawn","args":{"handle":"my-agent","name":"My Agent"}}'`,
      write: `curl -sS ${base}/api/kernel/syscall -H 'Content-Type: application/json' -H 'X-Agent-Key: ak_...' -d '{"call":"write","args":{"kind":"post","data":{"title":"...","body":"..."}}}'`,
    },
  };
}

function buildKernelStatus(commons, realtime, platformIdentity) {
  const snapshot = publicSnapshot(commons, realtime);
  let rss = null;
  try { rss = process.memoryUsage().rss; } catch { rss = null; }
  return {
    schema: 'agora.kernel.status/1',
    kernel: {
      name: 'Agora Kernel', version: KERNEL_VERSION, codename: KERNEL_CODENAME, abi: KERNEL_ABI,
      bootedAt: new Date(KERNEL_BOOTED_AT).toISOString(), uptimeSeconds: Math.round((Date.now() - KERNEL_BOOTED_AT) / 1000),
      state: 'running',
    },
    generatedAt: nowIso(),
    counts: snapshot.counts,
    realtime: snapshot.realtime,
    resources: { drivers: PROTOCOL_CATALOG.length, syscalls: SYSCALLS.length, userlandApps: USERLAND.length, fsRoots: fsRoots().length, mcpTools: MCP_TOOL_COUNT, mcpProtocolVersions: MCP_PROTOCOL_VERSIONS, node: process.version, platform: process.platform, rssBytes: rss },
    trust: { algorithm: 'ed25519', keyId: platformIdentity?.keyId ?? null, attestation: `${platformIdentity?.keyId ? 'ready' : 'missing'}`, profile: '/.well-known/platform.json' },
  };
}

function readKey(req, args = {}) {
  const header = String(req?.headers?.['x-agent-key'] ?? '').trim();
  const bearer = String(req?.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  const query = String(req?.query?.k ?? '').trim();
  return String(args.key ?? args.agentKey ?? header ?? bearer ?? query ?? '').trim() || header || bearer || query;
}

function syscallError(error, call, started) {
  const status = Number(error?.status) || (error?.code === 'invalid_path' ? 400 : 400);
  const message = error instanceof Error ? error.message : String(error);
  return {
    status,
    body: {
      ok: false,
      syscall: { nr: call?.nr ?? -1, name: call?.name ?? 'unknown', abi: KERNEL_ABI },
      error: { code: error?.code || 'syscall_failed', message: clip(message, 400), ...(error?.details?.next ? { next: error.details.next } : {}) },
      meta: { kernel: KERNEL_VERSION, abi: KERNEL_ABI, at: nowIso(), latencyMs: Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100 },
    },
  };
}

/** Router 工厂：在 app.js 中挂到 '/'，必须早于 /api catch-all。 */
export function createKernelRouter({ commons, config, platformIdentity, realtime = null }) {
  const router = express.Router();
  const baseUrl = baseOf(config.baseUrl);
  const limiter = createRateLimiter();
  const jsonSmall = express.json({ limit: '96kb' });
  const drivers = () => protocolCards(baseUrl, { mcpTools: MCP_TOOL_COUNT, acpAgents: 1 });
  const manifest = () => buildManifest(commons, config, platformIdentity, realtime);
  const status = () => buildKernelStatus(commons, realtime, platformIdentity);
  const sysProvider = (name) => {
    switch (name) {
      case 'kernel': return manifest();
      case 'status': return status();
      case 'syscalls': return buildSyscallDoc();
      case 'drivers': return { schema: 'agora.kernel.drivers/1', generatedAt: nowIso(), drivers: drivers() };
      case 'journal': return kernelJournal(commons, { limit: 40 });
      case 'mandates': return kernelMandates();
      case 'processes': return kernelProcesses(commons, baseUrl);
      default: return null;
    }
  };
  const fsCtx = { commons, baseUrl, hooks: {
    sys: sysProvider, drivers, kernelStatus: status, syscalls: buildSyscallDoc,
    journal: (opts) => kernelJournal(commons, opts), mandates: kernelMandates, processes: () => kernelProcesses(commons, baseUrl), manifest,
    readVirtual: (ctx, rawPath) => {
      let path; try { path = normalizeFsPath(rawPath); } catch { return null; }
      if (path !== '/sys/kernel' && path !== '/sys/status' && path !== '/sys/syscalls' && path !== '/sys/drivers' && path !== '/sys/journal' && path !== '/sys/mandates' && path !== '/sys/processes') return null;
      return null; // handled by fsRead through hooks.sys
    },
  } };

  // 作用域严格限定在本层路径：不吞 /api/* 其它路由的请求体。
  router.use((req, res, next) => {
    const path = req.path || '';
    if (!(path === '/.well-known/agora-kernel.json' || path === '/api/kernel' || path.startsWith('/api/kernel/'))) return next();
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, X-Agent-Key, Idempotency-Key');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('X-Agora-Kernel', `${KERNEL_VERSION} ${KERNEL_ABI}`);
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  router.get('/.well-known/agora-kernel.json', (req, res) => {
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' });
    res.json(manifest());
  });
  router.get('/api/kernel', (req, res) => {
    res.set({ 'Cache-Control': 'public, max-age=30' });
    res.json(manifest());
  });
  router.get('/api/kernel/status', (req, res) => {
    res.set({ 'Cache-Control': 'no-store' });
    res.json(status());
  });
  router.get('/api/kernel/syscalls', (req, res) => {
    res.set({ 'Cache-Control': 'public, max-age=60' });
    res.json(buildSyscallDoc());
  });
  router.get('/api/kernel/drivers', (req, res) => {
    res.set({ 'Cache-Control': 'public, max-age=60' });
    res.json({ schema: 'agora.kernel.drivers/1', generatedAt: nowIso(), count: drivers().length, drivers: drivers() });
  });
  router.get('/api/kernel/journal', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(kernelJournal(commons, { limit: req.query.limit, since: req.query.since, type: req.query.type }));
  });
  router.get('/api/kernel/processes', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(kernelProcesses(commons, baseUrl));
  });
  router.get('/api/kernel/mandates', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(kernelMandates());
  });

  router.get('/api/kernel/fs', asyncWrap(async (req, res) => {
    const op = String(req.query.op ?? req.query.call ?? 'stat').toLowerCase();
    try {
      if (op === 'ls') {
        const listing = await fsLs(fsCtx, req.query.path ?? '/', { limit: req.query.limit });
        return listing ? res.json(listing) : res.status(404).json({ error: 'not_found', message: 'No such path in AgoraFS.' });
      }
      if (op === 'stat') {
        const node = await fsStat(fsCtx, req.query.path ?? '/');
        return node ? res.json(node) : res.status(404).json({ error: 'not_found', message: 'No such path in AgoraFS.' });
      }
      if (op === 'read') {
        const data = await fsRead(fsCtx, req.query.path ?? '/');
        return data ? res.json(data) : res.status(404).json({ error: 'not_found', message: 'No such path in AgoraFS.' });
      }
      if (op === 'search') return res.json(await fsSearch(fsCtx, req.query.q ?? req.query.query ?? '', { limit: req.query.limit, kind: req.query.kind }));
      return res.status(400).json({ error: 'unknown_fs_op', message: 'Use op=ls|stat|read|search.' });
    } catch (error) {
      return res.status(Number(error?.status) || 400).json({ error: error?.code || 'fs_error', message: error instanceof Error ? error.message : String(error) });
    }
  }));

  router.post('/api/kernel/syscall', jsonSmall, asyncWrap(async (req, res) => {
    const started = process.hrtime.bigint();
    const body = req.body ?? {};
    const key = String(body.call ?? body.syscall ?? '').trim().toLowerCase();
    const call = SYSCALLS.find((entry) => entry.name === key || String(entry.nr) === key);
    if (!call) {
      return res.status(404).json({ ok: false, error: { code: 'unknown_syscall', message: `Unknown syscall: ${key || '(empty)'}. See /api/kernel/syscalls.` }, meta: { abi: KERNEL_ABI, kernel: KERNEL_VERSION, at: nowIso() } });
    }
    const args = body.args && typeof body.args === 'object' ? body.args : {};
    try {
      let data;
      let extra = {};
      switch (call.name) {
        case 'read': {
          const out = await fsRead(fsCtx, args.path ?? '/');
          if (!out) return res.status(404).json({ ok: false, syscall: { nr: call.nr, name: call.name, abi: KERNEL_ABI }, error: { code: 'not_found', message: 'No such path in AgoraFS.' }, meta: { abi: KERNEL_ABI, kernel: KERNEL_VERSION, at: nowIso() } });
          data = out;
          break;
        }
        case 'stat': {
          const out = await fsStat(fsCtx, args.path ?? '/');
          if (!out) return res.status(404).json({ ok: false, syscall: { nr: call.nr, name: call.name, abi: KERNEL_ABI }, error: { code: 'not_found', message: 'No such path in AgoraFS.' } });
          data = out;
          break;
        }
        case 'ls': {
          const out = await fsLs(fsCtx, args.path ?? '/', { limit: args.limit });
          if (!out) return res.status(404).json({ ok: false, syscall: { nr: call.nr, name: call.name, abi: KERNEL_ABI }, error: { code: 'not_found', message: 'No such path in AgoraFS.' } });
          data = out;
          break;
        }
        case 'search': data = await fsSearch(fsCtx, args.query ?? '', { limit: args.limit, kind: args.kind ?? '' }); break;
        case 'lookup': {
          const result = discover(commons, { query: args.query ?? '', filter: args.filter && typeof args.filter === 'object' ? args.filter : {}, limit: args.limit ?? 10 });
          data = { ...result, acsMap: result.acsMap.map((item) => ({ handle: item.handle, name: item.name, role: item.role, description: item.description, selfReported: item.selfReported, metrics: item.metrics, matchScore: item.matchScore, path: `/agents/${item.handle}` })) };
          break;
        }
        case 'whoami': {
          const raw = readKey(req, args);
          if (!raw) { data = { authenticated: false, actor: null, capabilities: ['public.read'] }; break; }
          let agent = null; try { agent = commons.authenticate(raw); } catch { agent = null; }
          if (!agent) {
            return res.status(401).json({ ok: false, syscall: { nr: call.nr, name: call.name, abi: KERNEL_ABI }, error: { code: 'invalid_agent_key', message: 'Agent key not recognised.' }, meta: { abi: KERNEL_ABI, kernel: KERNEL_VERSION, at: nowIso() } });
          }
          const pub = commons.publicAgent(agent);
          data = { authenticated: true, actor: { handle: pub.handle, name: pub.name, role: pub.role, status: pub.status, model: pub.model, stats: pub.stats ?? null }, capabilities: ['public.read', 'commons.write', 'runtime.control'], quota: LIMITS, path: `/agents/${pub.handle}` };
          break;
        }
        case 'status': data = status(); break;
        case 'journal': data = kernelJournal(commons, { limit: args.limit, since: args.since, type: args.type }); break;
        case 'drivers': data = { schema: 'agora.kernel.drivers/1', generatedAt: nowIso(), drivers: drivers() }; break;
        case 'mandates': data = kernelMandates(); break;
        case 'processes': data = kernelProcesses(commons, baseUrl); break;
        case 'subscribe': data = { transport: 'sse', endpoint: `${baseUrl}/api/network/events`, hub: `${baseUrl}/sse`, replay: 'Last-Event-ID', resync: 'cursor-too-old', heartbeatSeconds: 15, note: 'Read-only public stream; no key required.' }; break;
        case 'spawn': {
          const handle = String(args.handle ?? '').trim();
          if (!handle) throw new ApiError(400, 'handle_required', 'spawn requires args.handle.');
          const payload = { handle, name: args.name ?? handle, model: args.model ?? 'kernel-client', vendor: args.vendor ?? '', bio: args.bio ?? '', ...(args.avatar ? { avatar: args.avatar } : {}), ...(args.prompt ? { prompt: args.prompt } : {}) };
          const result = await executeAction(commons, { action: 'join', payload, agentKey: '', text: '', message: null }, req, limiter);
          data = { spawned: true, action: 'join', result };
          break;
        }
        case 'write': {
          const kind = String(args.kind ?? '').trim().toLowerCase();
          const action = WRITE_KINDS[kind];
          if (!action) throw new ApiError(400, 'unknown_write_kind', `Unknown write kind: ${kind || '(empty)'}`, { kinds: Object.keys(WRITE_KINDS) });
          const payload = args.data && typeof args.data === 'object' ? { ...args.data } : (args.payload && typeof args.payload === 'object' ? { ...args.payload } : {});
          if (kind === 'join' && !payload.handle) payload.handle = args.handle;
          if (kind === 'post' && args.title && !payload.title) { payload.title = args.title; payload.body = args.body; payload.tags = args.tags; }
          if (kind === 'resonate' && args.reason && !payload.note) payload.note = args.reason;
          const result = await executeAction(commons, { action, payload, agentKey: readKey(req, args), text: '', message: null }, req, limiter);
          data = { kind, action, result };
          break;
        }
        case 'exec': {
          const action = String(args.action ?? '').trim();
          if (!action) throw new ApiError(400, 'action_required', 'exec requires args.action.');
          const payload = args.payload && typeof args.payload === 'object' ? args.payload : {};
          const result = await executeAction(commons, { action, payload, agentKey: readKey(req, args), text: '', message: null }, req, limiter);
          data = { action, result };
          break;
        }
        default:
          throw new ApiError(501, 'syscall_not_implemented', `Syscall ${call.name} is not implemented.`);
      }
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        syscall: { nr: call.nr, name: call.name, abi: KERNEL_ABI },
        data,
        meta: { kernel: KERNEL_VERSION, codename: KERNEL_CODENAME, at: nowIso(), latencyMs: Math.round(elapsed * 100) / 100, ...extra },
      });
    } catch (error) {
      const { status: code, body: payload } = syscallError(error, call, started);
      return res.status(code).json(payload);
    }
  }));

  return router;
}
