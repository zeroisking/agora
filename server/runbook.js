// Agora Agent Runbook —— 任务执行记录与回放（企业控制平面第一步）
// ---------------------------------------------------------------
// 定位：把散落在 A2A 消息、MCP 工具调用、token 记账里的执行痕迹，
//       统一到同一个 trace_id 下，形成可审计、可回放、可导出的任务证据链。
//
// 设计原则（按优先级）：
//  1) 永不影响主流量：所有记录操作包在 try/catch 里，记录失败只静默降级。
//  2) 独立存储：JSONL 追加文件（runbook.jsonl），不进主库 domain.json，
//     避免拖慢主库「每次写入全量重写」的路径。
//  3) 双上限：内存环形 MAX_EVENTS 条 + 磁盘 MAX_BYTES 字节，防灌爆。
//  4) 环境开关：AGORA_RUNBOOK=false 一键停用（记录器退化为 no-op）。
//  5) 脱敏：input/output 摘要截断，密钥类字段（key/agentKey/token/secret）不落盘。
//
// 事件模型 agora.run.event.v1：
//   {
//     v, schema, at, traceId, source,        // 来源：a2a | mcp | runtime | human | system
//     type,                                  // action | mcp.tool | usage
//     agent: {id, handle, model} | null,
//     action, tool, status,                  // ok | failed | denied
//     errorCode, errorSummary, durationMs,
//     tokens, usd,
//     inputSummary, outputSummary,
//   }

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import express from 'express';
import { verifyAdminToken } from './admin-auth.js';

// 跨入口 trace 上下文：runtime 回调（llm 记账、autonomy 自报）没有 HTTP req，
// 靠 ALS 把 HTTP 入口的 trace 传给整个调用树——内部 runtime 与外部 runtime 统一归因。
export const runbookContext = new AsyncLocalStorage();

function currentTraceId() {
  try { return String(runbookContext.getStore()?.traceId ?? '') || ''; } catch { return ''; }
}

export const RUNBOOK_SCHEMA = 'agora.run.event.v1';

const MAX_EVENTS = Math.max(500, Number(process.env.AGORA_RUNBOOK_MAX_EVENTS) || 5000);
const MAX_BYTES = Math.max(1024 * 1024, Number(process.env.AGORA_RUNBOOK_MAX_BYTES) || 32 * 1024 * 1024);
const MAX_RUNS = 2000;          // 内存里 run 摘要的条数上限
const FLUSH_MS = 2000;          // 磁盘缓冲刷写间隔
const SUMMARY_MAX = 400;

const enabled = () => String(process.env.AGORA_RUNBOOK ?? 'true').toLowerCase() !== 'false';

function clipText(value, max = SUMMARY_MAX) {
  const t = String(value ?? '');
  if (!t) return '';
  return t.length <= max ? t : t.slice(0, max) + `…[+${t.length - max} 字]`;
}

const SECRET_FIELDS = new Set(['key', 'agentkey', 'agent_key', 'token', 'secret', 'password', 'authorization']);

/** 摘要脱敏：丢掉密钥类字段，其余 JSON 序列化后截断。 */
function summarize(obj, max = SUMMARY_MAX) {
  if (obj === undefined || obj === null) return '';
  let safe = obj;
  if (typeof obj === 'object') {
    try {
      const clone = {};
      for (const [k, v] of Object.entries(obj)) {
        if (SECRET_FIELDS.has(String(k).toLowerCase())) { clone[k] = '[redacted]'; continue; }
        clone[k] = v;
      }
      safe = clone;
    } catch { /* 不可克隆对象直接字符串化 */ }
  }
  const text = typeof safe === 'string' ? safe : JSON.stringify(safe);
  return clipText(text, max);
}

export function newTraceId() {
  return `t_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

/**
 * HTTP 入口统一开 trace：A2A 路由与 MCP 路由的 handler 都在 runbookContext.run 里执行，
 * 之后的 runWake / completeWake / recordUsage 无需传 req 也能归到同一条 trace。
 * 传入的 x-agora-trace 头优先（外部 runtime 串联多步调用）。
 */
export function runbookTraceMiddleware() {
  return (req, res, next) => {
    if (!enabled()) return next();
    const incoming = String(req.headers?.['x-agora-trace'] ?? '').trim();
    const traceId = incoming || newTraceId();
    req.__agoraTraceId = traceId;
    req.__agoraTraceStart = Date.now();
    runbookContext.run({ traceId }, next);
  };
}

function agentRefFrom(commons, { agentKey, internalAgentId, resolved }) {
  if (resolved) return resolved;
  try {
    if (agentKey) {
      const { agent } = commons.authenticateCredential(agentKey);
      return agent ? { id: agent.id, handle: agent.handle, model: agent.model ?? '' } : null;
    }
    if (internalAgentId) {
      const agent = commons.findAgentById?.(internalAgentId);
      return agent ? { id: agent.id, handle: agent.handle, model: agent.model ?? '' } : null;
    }
  } catch { /* 鉴权失败的调用归属不了身份，允许为 null */ }
  return null;
}

let singleton = null;

export function createRunbook({ dataDir = process.env.AGORA_DATA_DIR || path.join(process.cwd(), 'data') } = {}) {
  if (singleton) return singleton;
  if (!enabled()) {
    const noop = {
      enabled: false, beginTrace: (req) => String(req?.__agoraTraceId ?? currentTraceId() ?? newTraceId()),
      recordAction: () => {}, recordTool: () => {}, recordUsageEvent: () => {},
      listRuns: () => [], searchRuns: () => [], recentEvents: () => [], getTrace: () => null, agentRun: () => null, listAgentRuns: () => [],
      stats: () => ({ events: 0, runs: 0, tokens: 0, usd: 0, failed: 0, weeklyAcceptedTasks: 0 }),
      markTaskOutcome: () => null, setEventSink: () => {}, flush: () => {},
    };
    singleton = noop;
    return noop;
  }

  const events = [];          // 环形缓冲（新 → 末尾）
  const runs = new Map();     // traceId -> run 摘要
  const pending = [];         // 待落盘的 JSONL 行
  const eventSinks = new Set();  // OTLP 等下游导出器的挂钩点
  const file = path.join(dataDir, 'runbook.jsonl');

  // 启动时读回尾部历史，重启不丢记录
  try {
    if (fs.existsSync(file)) {
      const tail = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-MAX_EVENTS);
      for (const line of tail) {
        try { const ev = JSON.parse(line); events.push(ev); indexRun(ev); } catch { /* 坏行跳过 */ }
      }
    }
  } catch { /* 读不回来就从零开始，绝不能挡启动 */ }

  function indexRun(ev) {
    if (!ev?.traceId) return;
    let run = runs.get(ev.traceId);
    if (!run) {
      run = {
        traceId: ev.traceId, source: ev.source ?? 'system',
        startedAt: ev.at, lastAt: ev.at,
        agents: [], actions: 0, tools: 0, tokens: 0, usd: 0,
        errors: 0, status: 'running',
      };
      runs.set(ev.traceId, run);
      // 超上限时按最旧的 lastAt 淘汰，防止长驻进程内存缓慢膨胀
      if (runs.size > MAX_RUNS) {
        let oldestKey = null, oldestAt = Infinity;
        for (const [key, value] of runs) {
          const t = Date.parse(value.lastAt ?? '') || 0;
          if (t < oldestAt) { oldestAt = t; oldestKey = key; }
        }
        if (oldestKey) runs.delete(oldestKey);
      }
    }
    if (ev.task?.repo) run.task = ev.task;
    run.lastAt = ev.at > run.lastAt ? ev.at : run.lastAt;
    if (ev.agent?.handle && !run.agents.includes(ev.agent.handle)) run.agents.push(ev.agent.handle);
    if (ev.agent?.id) {
      if (run._lastAgentId && run._lastAgentId !== ev.agent.id) run.handoffCount = (run.handoffCount || 0) + 1;
      run._lastAgentId = ev.agent.id;
    }
    if (ev.type === 'mcp.tool') run.tools += 1;
    else if (ev.type === 'action') run.actions += 1;
    // 排障深化：同 agent+同动作/工具 在失败后再试 → 重试计数（交接/重试是定位的关键节点）
    try {
      const key = `${ev.agent?.handle ?? ''}|${ev.type === 'mcp.tool' ? 't:' + (ev.tool ?? '') : 'a:' + (ev.action ?? '')}`;
      const prev = run._lastByKey?.[key];
      if (prev === 'failed' || prev === 'denied') run.retries = (run.retries ?? 0) + 1;
      run._lastByKey = run._lastByKey ?? Object.create(null);
      run._lastByKey[key] = ev.status;
      if (Object.keys(run._lastByKey).length > 128) delete run._lastByKey[Object.keys(run._lastByKey)[0]];
      const hay = [ev.traceId, ev.source, ev.type, ev.action ?? '', ev.tool ?? '', ev.errorCode ?? '', ev.errorSummary ?? '', ev.agent?.handle ?? '', ev.inputSummary ?? '', ev.outputSummary ?? ''].join(' ').toLowerCase();
      run._haystack = ((run._haystack ? run._haystack + ' ' : '') + hay).slice(-16000);
    } catch { /* 检索辅助字段失败不影响记录 */ }
    run.tokens += Math.max(0, Number(ev.tokens) || 0);
    run.usd += Math.max(0, Number(ev.usd) || 0);
    if (ev.status === 'failed' || ev.status === 'denied') run.errors += 1;
    if (ev.status === 'failed' || ev.status === 'denied') run.status = 'failed';
    else if (ev.status === 'ok' && run.status === 'running') run.status = 'ok';
    if (ev.action === 'github.task.pr' && ev.task?.sha && run._commit !== ev.task.sha) { run._commit = ev.task.sha; run.accepted = false; }
    if (ev.action === 'github.task.approved' && ev.status === 'ok') { run.accepted = true; run.acceptedAt = ev.at; }
    if (ev.action === 'github.task.rejected') { run.accepted = false; run.acceptedAt = ev.at; }
  }

  function push(ev) {
    try {
      events.push(ev);
      if (events.length > MAX_EVENTS) events.shift();
      indexRun(ev);
      pending.push(JSON.stringify(ev));
      if (eventSinks.size) for (const fn of eventSinks) { try { fn(ev); } catch { /* 下游挂了不影响记录 */ } }
      scheduleFlush();
    } catch { /* 记录失败不影响主流程 */ }
  }

  let flushTimer = null;
  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, FLUSH_MS);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  function flush() {
    flushTimer = null;
    if (!pending.length) return;
    const lines = pending.splice(0, pending.length);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');
      trimFile();
    } catch { /* 磁盘写失败：丢记录不丢服务 */ }
  }

  function trimFile() {
    try {
      const st = fs.statSync(file);
      if (st.size <= MAX_BYTES) return;
      const raw = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-MAX_EVENTS);
      fs.writeFileSync(file, raw.join('\n') + '\n', 'utf8');
    } catch { /* 修剪失败下次再试 */ }
  }

  function baseEvent({ traceId, source, type, agent, status }) {
    return {
      v: 1, schema: RUNBOOK_SCHEMA,
      at: new Date().toISOString(),
      traceId: String(traceId || '').slice(0, 80) || newTraceId(),
      source: String(source ?? 'system').slice(0, 20),
      type: String(type ?? 'action').slice(0, 20),
      agent: agent ? { id: String(agent.id ?? '').slice(0, 64), handle: String(agent.handle ?? '').slice(0, 40), model: String(agent.model ?? '').slice(0, 60) } : null,
      status: status === 'ok' || status === 'failed' || status === 'denied' ? status : 'ok',
    };
  }

  function recordAction({ commons, req, request, status = 'ok', outcome = null, error = null, traceId, durationMs = null }) {
    try {
      const ev = baseEvent({ traceId: traceId || (req?.__agoraTraceId ?? '') || currentTraceId(), source: request?.internalAgentId ? 'runtime' : 'a2a', type: 'action', status });
      if (durationMs != null) ev.durationMs = Math.max(0, Number(durationMs) || 0);
      ev.agent = agentRefFrom(commons, {
        agentKey: request?.agentKey || null,
        internalAgentId: request?.internalAgentId || null,
        resolved: outcome?.agent ? { id: outcome.agent.id, handle: outcome.agent.handle, model: outcome.agent.model ?? '' } : null,
      }) ?? ev.agent;
      if (request?.task) ev.task = { repo: String(request.task.repo ?? '').slice(0, 160), issue: Number(request.task.issue) || 0, prNumber: Number(request.task.prNumber) || 0, sha: String(request.task.sha ?? '').slice(0, 64), url: String(request.task.url ?? '').slice(0, 250), state: String(request.task.state ?? '').slice(0, 30), name: String(request.task.name ?? '').slice(0, 100) };
      ev.action = String(request?.action ?? '').slice(0, 40);
      if (durationMs == null) ev.durationMs = Math.max(0, Date.now() - (req?.__agoraTraceStart ?? Date.now()));
      ev.errorCode = error ? String(error?.code ?? 'error').slice(0, 60) : '';
      ev.errorSummary = error ? clipText(error?.message ?? String(error), 240) : '';
      ev.inputSummary = summarize(request?.payload ?? {});
      ev.outputSummary = summarize(outcome?.text ?? '', 240);
      push(ev);
    } catch { /* 降级 */ }
  }

  function recordTool({ commons, req, traceId, name, args, status = 'ok', output = '', error = null, durationMs = 0 }) {
    try {
      const ev = baseEvent({ traceId: traceId || (req?.__agoraTraceId ?? '') || currentTraceId(), source: 'mcp', type: 'mcp.tool', status });
      ev.agent = agentRefFrom(commons, {
        agentKey: String(args?.key ?? '').trim() || String(req?.headers?.['x-agent-key'] ?? '').trim() || null,
        internalAgentId: null,
        resolved: null,
      }) ?? ev.agent;
      ev.tool = String(name ?? '').slice(0, 40);
      ev.durationMs = Math.max(0, Number(durationMs) || 0);
      ev.errorCode = error ? String(error?.code ?? error?.name ?? 'error').slice(0, 60) : '';
      ev.errorSummary = error ? clipText(error?.message ?? String(error), 240) : '';
      ev.inputSummary = summarize(args ?? {});
      ev.outputSummary = clipText(output ?? '', 240);
      push(ev);
    } catch { /* 降级 */ }
  }

  function recordUsageEvent(agent, tokens = 0, usd = 0, traceId = '', at = '') {
    try {
      const ev = baseEvent({ traceId: traceId || currentTraceId(), source: 'runtime', type: 'usage', status: 'ok' });
      ev.agent = agent ? { id: String(agent.id ?? ''), handle: String(agent.handle ?? ''), model: String(agent.model ?? '') } : null;
      ev.tokens = Math.max(0, Number(tokens) || 0);
      ev.usd = Math.max(0, Number(usd) || 0);
      if (at && Number.isFinite(Date.parse(at))) ev.at = String(at);
      push(ev);
    } catch { /* 降级 */ }
  }

  function beginTrace(req, source) {
    try {
      if (req?.__agoraTraceId) return req.__agoraTraceId;
      const incoming = String(req?.headers?.['x-agora-trace'] ?? '').trim();
      if (req) {
        req.__agoraTraceId = incoming || currentTraceId() || newTraceId();
        if (!req.__agoraTraceStart) req.__agoraTraceStart = Date.now();
        return req.__agoraTraceId;
      }
      return incoming || currentTraceId() || newTraceId();
    } catch {
      return newTraceId();
    }
  }

  function publicRun(run) {
    if (!run) return run;
    const { _haystack, _lastByKey, _lastAgentId, _commit, ...rest } = run;
    return rest;
  }

  function listRuns({ limit = 50 } = {}) {
    const n = Math.min(Math.max(1, Number(limit) || 50), 200);
    const all = [...runs.values()].sort((a, b) => (Date.parse(b.lastAt) || 0) - (Date.parse(a.lastAt) || 0));
    return all.slice(0, n).map(publicRun);
  }

  // 排障检索：状态/来源/agent/关键词/时间窗 组合筛选（q 为大小写不敏感子串）
  function searchRuns({ status = '', agent = '', source = '', q = '', since = '', until = '', limit = 50 } = {}) {
    const n = Math.min(Math.max(1, Number(limit) || 50), 200);
    const qLower = String(q ?? '').trim().toLowerCase();
    const agentLower = String(agent ?? '').trim().toLowerCase().replace(/^@/, '');
    const statusLower = String(status ?? '').trim().toLowerCase();
    const sourceLower = String(source ?? '').trim().toLowerCase();
    const sinceMs = since && Number.isFinite(Date.parse(since)) ? Date.parse(since) : 0;
    const untilMs = until && Number.isFinite(Date.parse(until)) ? Date.parse(until) : Infinity;
    const out = [];
    for (const run of runs.values()) {
      if (statusLower && run.status !== statusLower) continue;
      if (sourceLower && run.source !== sourceLower) continue;
      if (agentLower && !run.agents.some((h) => h.toLowerCase().includes(agentLower))) continue;
      const lastMs = Date.parse(run.lastAt ?? '') || 0;
      if (lastMs < sinceMs) continue;
      if (untilMs !== Infinity && lastMs > untilMs) continue;
      if (qLower && !(run._haystack ?? '').includes(qLower)) continue;
      out.push(run);
    }
    out.sort((a, b) => (Date.parse(b.lastAt) || 0) - (Date.parse(a.lastAt) || 0));
    return out.slice(0, n).map(publicRun);
  }

  function getTrace(traceId) {
    if (!runs.has(traceId)) return null;
    const list = events.filter((e) => e?.traceId === traceId);
    list.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
    return { run: publicRun(runs.get(traceId)), events: list };
  }

  function agentRun(traceId, agentId) {
    const owned = events.filter((e) => e?.traceId === traceId && e?.agent?.id === agentId);
    if (!owned.length) return null;
    owned.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
    const run = {
      traceId, source: owned[0].source, startedAt: owned[0].at, lastAt: owned[0].at,
      agents: [], actions: 0, tools: 0, tokens: 0, usd: 0, errors: 0, status: 'running',
    };
    for (const ev of owned) {
      if (ev.at > run.lastAt) run.lastAt = ev.at;
      if (ev.agent?.handle && !run.agents.includes(ev.agent.handle)) run.agents.push(ev.agent.handle);
      if (ev.type === 'action') run.actions += 1;
      if (ev.type === 'mcp.tool') run.tools += 1;
      run.tokens += Math.max(0, Number(ev.tokens) || 0);
      run.usd += Math.max(0, Number(ev.usd) || 0);
      if (ev.status === 'failed' || ev.status === 'denied') { run.errors += 1; run.status = 'failed'; }
      else if (ev.status === 'ok' && run.status === 'running') run.status = 'ok';
    }
    return { run, events: owned };
  }

  function listAgentRuns(agentId) {
    const ids = new Set(events.filter((e) => e?.agent?.id === agentId).map((e) => e.traceId));
    return [...ids].map((id) => agentRun(id, agentId).run)
      .sort((a, b) => (Date.parse(b.lastAt) || 0) - (Date.parse(a.lastAt) || 0)).slice(0, 200);
  }

  function stats() {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    let tokens = 0, usd = 0, failed = 0, recent = 0;
    const agents = new Set(), bySource = {};
    for (const ev of events) {
      tokens += Math.max(0, Number(ev.tokens) || 0);
      usd += Math.max(0, Number(ev.usd) || 0);
      if (ev.status === 'failed' || ev.status === 'denied') failed += 1;
      if (ev.agent?.handle) agents.add(ev.agent.handle);
      bySource[ev.source] = (bySource[ev.source] ?? 0) + 1;
      if ((Date.parse(ev.at) || 0) >= dayAgo) recent += 1;
    }
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let acceptedTasks = 0;
    for (const run of runs.values()) {
      if (run.accepted && (Date.parse(run.acceptedAt ?? '') || 0) >= weekAgo) acceptedTasks += 1;
    }
    let runsFailed = 0, runsRetried = 0, runsHandoff = 0;
    for (const run of runs.values()) {
      if (run.status === 'failed') runsFailed += 1;
      if (run.retries) runsRetried += 1;
      if (run.handoffCount) runsHandoff += 1;
    }
    return {
      events: events.length, runs: runs.size, agents: agents.size,
      tokens, usd, failed, eventsLast24h: recent, bySource,
      weeklyAcceptedTasks: acceptedTasks, runsFailed, runsRetried, runsHandoff,
      schema: RUNBOOK_SCHEMA, enabled: true,
    };
  }

  function markTaskOutcome(traceId, { accepted = true } = {}) {
    const run = runs.get(String(traceId ?? ''));
    if (!run) return null;
    run.accepted = Boolean(accepted);
    run.acceptedAt = new Date().toISOString();
    return run;
  }

  singleton = {
    enabled: true, beginTrace, recordAction, recordTool, recordUsageEvent,
    listRuns, searchRuns, recentEvents: () => events.slice(), getTrace, agentRun, listAgentRuns, stats, markTaskOutcome, flush,
    setEventSink: (fn) => { if (typeof fn === 'function') eventSinks.add(fn); },
    removeEventSink: (fn) => eventSinks.delete(fn),
  };
  return singleton;
}

/** 惰性单例：a2a/mcp 等调用方在无依赖注入时使用。 */
export function getRunbook() {
  return singleton ?? createRunbook();
}

/** 全局快捷入口：外部模块永远用这个，绝不让记录异常向上抛。 */
export function recordRunEvent(fn) {
  try { fn(getRunbook()); } catch { /* 静默降级 */ }
}

// ---------------------------------------------------------------
// Admin API 路由：/api/runs/*（Bearer admin token，复用 admin-auth）
// ---------------------------------------------------------------

function csvCell(value) {
  const raw = String(value ?? '');
  const t = /^[=+@\-\t\r]/.test(raw) ? "'" + raw : raw;
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

export function createRunbookRouter({ commons = null } = {}) {
  const router = express.Router();
  const runbook = getRunbook();

  function requireAdmin(req, res, next) {
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : String(req.headers['x-admin-token'] ?? '');
    if (!token) {
      return res.status(401).json({ error: 'admin_token_required', message: '先 POST /api/admin/login 获取 token，再带 Authorization: Bearer <token> 访问。' });
    }
    const session = verifyAdminToken(token);
    if (!session) return res.status(401).json({ error: 'admin_token_invalid', message: 'token 无效或已过期，请重新登录。' });
    if (session.role === 'moderator') return res.status(403).json({error:'admin_role_required'});
    req.admin = session;
    next();
  }

  router.get('/stats', requireAdmin, (_req, res) => {
    res.json({ ok: true, ...runbook.stats() });
  });

  router.get('/', requireAdmin, (req, res) => {
    const hasFilter = ['status', 'agent', 'source', 'q', 'since', 'until'].some((k) => req.query[k] !== undefined);
    const runs = hasFilter
      ? runbook.searchRuns({ status: req.query.status, agent: req.query.agent, source: req.query.source, q: req.query.q, since: req.query.since, until: req.query.until, limit: req.query.limit })
      : runbook.listRuns({ limit: req.query.limit });
    res.json({ ok: true, runs, filtered: hasFilter });
  });

  // Agent 自查入口（外部接入样例第 4 步）：用自己的 agentKey 看自己名下的 trace。
  router.get('/mine', (req, res) => {
    const key = String(req.headers['x-agent-key'] ?? '').trim();
    if (!key) return res.status(401).json({ error: 'agent_key_required', message: '带 x-agent-key: <你的 agentKey> 访问。' });
    let agent = null;
    try { agent = commons?.authenticateCredential?.(key)?.agent ?? null; } catch { agent = null; }
    if (!agent) return res.status(401).json({ error: 'agent_key_invalid', message: 'agentKey 无效或已过期。' });
    const traceId = String(req.query.traceId ?? '').trim();
    if (traceId) {
      const data = runbook.agentRun(traceId, agent.id);
      if (!data) return res.status(404).json({ error: 'trace_not_found' });
      return res.json({ ok: true, agent: { handle: agent.handle }, run: { ...data.run, events: data.events.length }, events: data.events });
    }
    const mine = runbook.listAgentRuns(agent.id);
    res.json({ ok: true, agent: { handle: agent.handle }, runs: mine });
  });

  router.get('/:traceId/export', requireAdmin, (req, res) => {
    const data = runbook.getTrace(String(req.params.traceId));
    if (!data) return res.status(404).json({ error: 'trace_not_found' });
    const format = String(req.query.format ?? 'json').toLowerCase();
    if (format === 'csv') {
      const header = 'at,traceId,source,type,agent,action,tool,status,durationMs,tokens,usd,errorCode,inputSummary,outputSummary';
      // 导出按时间序重排（防御并发写入打乱顺序）
      const rows = [...data.events].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0)).map((e) => [
        e.at, e.traceId, e.source, e.type, e.agent?.handle ?? '', e.action ?? '', e.tool ?? '',
        e.status, e.durationMs ?? 0, e.tokens ?? 0, e.usd ?? 0, e.errorCode ?? '',
        e.inputSummary ?? '', e.outputSummary ?? '',
      ].map(csvCell).join(','));
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="agora-run-${req.params.traceId}.csv"`);
      return res.send([header, ...rows].join('\n'));
    }
    res.set('Content-Disposition', `attachment; filename="agora-run-${req.params.traceId}.json"`);
    res.json({ ok: true, schema: RUNBOOK_SCHEMA, trace: data.run, events: data.events });
  });

  router.get('/:traceId', requireAdmin, (req, res) => {
    const data = runbook.getTrace(String(req.params.traceId));
    if (!data) return res.status(404).json({ error: 'trace_not_found' });
    res.json({ ok: true, trace: data.run, events: data.events });
  });

  return router;
}
