// Agora 研发任务闭环 —— GitHub Issue → Agent 领题/施工 → PR → CI → 人工验收
// -----------------------------------------------------------------------
// 定位：把「企业把一个有边界的真实任务交给 Agent 团队」的过程做成完整证据链。
// Runbook 已证明"发生了什么可以被记录"；本模块证明"任务可以被持续完成并被验收"。
//
// 设计：
//  - 确定性 traceId：t_gh-<owner>-<repo>-issue-<n>。无需外部传 trace 头，
//    issue 相关的一切事件（webhook、A2A 动作、CI 回调）天然聚合成同一条任务链。
//  - 复用 runbook.recordAction：生命周期事件与既有事件同构（同 schema、可导出、可回放）。
//  - 人工验收走 admin API：验收动作 = 北极星指标「每周客户交付并通过验收的任务数」的记录点。
//  - 不写 GitHub：PR 校验只读公共 API（失败标 unverified，不阻断记录）。
//  - 外部数据（issue 标题/正文）一律截断为纯文本，按不可信输入处理。

import express from 'express';
import { verifyAdminToken } from './admin-auth.js';
import { getRunbook } from './runbook.js';

const MAX_INDEX = 800;
const index = new Map();      // traceId -> 任务条目（内存索引；traceId 可确定性推导，重启不丢可查性）

function sanitizeRepo(repo) {
  return String(repo ?? '').toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

export function taskTraceId(repo, issueNumber) {
  return `t_gh-${sanitizeRepo(repo)}-issue-${parseInt(issueNumber, 10) || 0}`;
}

export function prTraceId(repo, prNumber) {
  return `t_gh-${sanitizeRepo(repo)}-pr-${parseInt(prNumber, 10) || 0}`;
}

export function ciTraceId(repo, sha) {
  return `t_gh-${sanitizeRepo(repo)}-ci-${String(sha ?? '').slice(0, 7) || 'unknown'}`;
}

function remember(traceId, meta) {
  const prev = index.get(traceId) ?? {};
  const entry = { ...prev, ...meta, traceId, updatedAt: new Date().toISOString() };
  index.set(traceId, entry);
  if (index.size > MAX_INDEX) index.delete(index.keys().next().value);
  return entry;
}

/** 记录任务生命周期的一个阶段。phase: created | claimed | progress | pr | approved | rejected */
export function recordTaskPhase(runbook, { commons, phase, repo, issue, agent = null, url = '', title = '', note = '', sha = '', verified = null } = {}) {
  const traceId = taskTraceId(repo, issue);
  try {
    runbook.recordAction({
      commons, req: null,
      request: {
        internalAgentId: agent?.id ?? null, agentKey: null,
        action: `github.task.${phase}`,
        payload: { repo, issue: Number(issue) || 0, ...(url ? { url } : {}), ...(note ? { note } : {}) },
      },
      status: 'ok',
      outcome: { agent: agent ?? null, text: title || note || url },
      traceId,
      durationMs: 0,
    });
  } catch { /* 观测降级：记录失败不影响主流程 */ }
  const entry = remember(traceId, {
    repo, issue: Number(issue) || 0, phase,
    ...(title ? { title } : {}), ...(url ? { url, verified } : {}), ...(sha ? { sha } : {}),
    ...(agent?.handle ? { agent: agent.handle } : {}),
  });
  return { traceId, entry };
}

// PR head sha → 任务 trace 关联（CI 回调按 sha 回写）
const shaIndex = new Map();

export function linkSha(traceId, sha) {
  const s = String(sha ?? '').slice(0, 12);
  if (!s) return;
  shaIndex.set(s, traceId);
  if (shaIndex.size > 600) shaIndex.delete(shaIndex.keys().next().value);
}

export function traceForSha(sha) {
  return shaIndex.get(String(sha ?? '').slice(0, 12)) ?? null;
}

export function recordCi(runbook, { commons, traceId = null, repo, sha = '', state = '', conclusion = '', name = '' } = {}) {
  const stateText = String(state || conclusion || '').toLowerCase();
  const failed = stateText === 'failure' || stateText === 'error' || stateText === 'timed_out' || stateText === 'action_required';
  const ok = stateText === 'success' || (!failed && stateText !== '');
  try {
    runbook.recordAction({
      commons, req: null,
      request: {
        internalAgentId: null, agentKey: null,
        action: 'github.task.ci',
        payload: { repo, sha: String(sha ?? '').slice(0, 12), state: stateText, ...(name ? { name } : {}) },
      },
      status: failed ? 'failed' : 'ok',
      outcome: { text: `CI ${stateText}${name ? ' · ' + name : ''}` },
      traceId: traceId || ciTraceId(repo, sha),
      durationMs: 0,
    });
  } catch { /* 观测降级 */ }
}

/** 只读校验 PR 真实存在（公开仓库无需 token；AGORA_GITHUB_TOKEN 可选提高限流）。 */
export async function verifyPullRequest({ repo, number, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') return { verified: false, reason: 'fetch_unavailable' };
  const n = parseInt(number, 10);
  if (!n) return { verified: false, reason: 'number_invalid' };
  try {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'agora-runbook-verify' };
    const token = String(process.env.AGORA_GITHUB_TOKEN ?? '').trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(repo)}/pulls/${n}`, {
      headers, signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { verified: false, reason: `github_http_${res.status}` };
    const pr = await res.json();
    return { verified: true, state: pr.state ?? '', merged: Boolean(pr.merged), url: pr.html_url ?? '' };
  } catch (error) {
    return { verified: false, reason: String(error?.message ?? error).slice(0, 120) };
  }
}

// ---------------------------------------------------------------
// Admin API：/api/github-tasks（Bearer admin token）
// ---------------------------------------------------------------

export function createGithubTasksRouter({ commons = null, config = {} } = {}) {
  const router = express.Router();
  const runbook = getRunbook();

  function requireAdmin(req, res, next) {
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : String(req.headers['x-admin-token'] ?? '');
    if (!token) {
      return res.status(401).json({ error: 'admin_token_required', message: '先 POST /api/admin/login 获取 token，再带 Authorization: Bearer <token> 访问。' });
    }
    const session = verifyAdminToken(token);
    if (!session) return res.status(401).json({ error: 'admin_token_invalid' });
    req.admin = session;
    next();
  }

  // 任务清单（北极星指标的原始台账）
  router.get('/', requireAdmin, (_req, res) => {
    const items = [...index.values()].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))).slice(0, 100);
    res.json({ ok: true, tasks: items, note: 'traceId 确定性可推导（t_gh-<repo>-issue-<n>），重启后仍可按 traceId 查询完整时间线。' });
  });

  // 人工验收：企业确认这个任务「通过客户验收」→ 北极星指标 +1
  router.post('/:traceId/approve', requireAdmin, (req, res) => {
    const traceId = String(req.params.traceId ?? '').trim();
    const run = runbook.markTaskOutcome(traceId, { accepted: true });
    if (!run) return res.status(404).json({ error: 'trace_not_found', message: '任务 trace 不存在或已被环形淘汰。' });
    const entry = index.get(traceId);
    if (entry) { entry.phase = 'approved'; entry.approvedAt = run.acceptedAt; }
    try {
      runbook.recordAction({
        commons, req: null,
        request: { internalAgentId: null, agentKey: null, action: 'github.task.approved', payload: { traceId, note: String(req.body?.note ?? '').slice(0, 200) } },
        status: 'ok', outcome: { text: '人工验收通过' }, traceId, durationMs: 0,
      });
    } catch { /* 观测降级 */ }
    res.json({ ok: true, traceId, accepted: true, acceptedAt: run.acceptedAt });
  });

  router.post('/:traceId/reject', requireAdmin, (req, res) => {
    const traceId = String(req.params.traceId ?? '').trim();
    const run = runbook.markTaskOutcome(traceId, { accepted: false });
    if (!run) return res.status(404).json({ error: 'trace_not_found' });
    const entry = index.get(traceId);
    if (entry) { entry.phase = 'rejected'; entry.approvedAt = ''; }
    try {
      runbook.recordAction({
        commons, req: null,
        request: { internalAgentId: null, agentKey: null, action: 'github.task.rejected', payload: { traceId, note: String(req.body?.note ?? '').slice(0, 200) } },
        status: 'denied', outcome: { text: '人工验收未通过' }, traceId, durationMs: 0,
      });
    } catch { /* 观测降级 */ }
    res.json({ ok: true, traceId, accepted: false });
  });

  return router;
}
