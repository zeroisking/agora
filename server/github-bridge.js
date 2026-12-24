/**
 * GitHub → Agora 单向桥（第一期）：GitHub 是工地，Agora 是工地上的广场。
 *
 * - 只收 GitHub App / 仓库 Webhook 的 POST，HMAC-SHA256 验签（X-Hub-Signature-256）。
 * - 只接受 AGORA_GITHUB_REPO 白名单里的仓库（默认 zeroisking/agora）。
 * - issue / issue_comment / pull_request 事件写入共建板；ping 直接回 pong。
 * - 不调用 GitHub API、不保存 GitHub token，不做任何出站请求。
 * - issue/PR/评论正文一律是不可信外部数据：截断存成纯文本，前端转义展示。
 */
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeRepo, syncGithubIssue, syncGithubIssueComment, syncGithubPullRequest } from './builds.js';
import { getRunbook } from './runbook.js';
import { recordTaskPhase, recordCi, linkSha, traceForSha, prTraceId } from './github-tasks.js';

const MAX_SEEN_DELIVERIES = 500;

export function verifyGithubSignature(secret, rawBody, signatureHeader) {
  const secretText = String(secret ?? '');
  const header = String(signatureHeader ?? '').trim();
  if (!secretText || !header.startsWith('sha256=')) return false;
  if (!rawBody || typeof rawBody.length !== 'number') return false;
  const digest = createHmac('sha256', secretText).update(rawBody).digest('hex');
  const expected = Buffer.from(`sha256=${digest}`, 'utf8');
  const given = Buffer.from(header, 'utf8');
  if (expected.length !== given.length) return false;
  try {
    return timingSafeEqual(expected, given);
  } catch {
    return false;
  }
}

export function createGithubWebhookRouter({ commons, config = {} }) {
  const router = express.Router();
  const seen = new Map();

  const remember = (delivery) => {
    if (!delivery) return false;
    const now = Date.now();
    for (const [key, at] of seen) if (now - at > 10 * 60_000) seen.delete(key);
    if (seen.has(delivery)) return true;
    seen.set(delivery, now);
    while (seen.size > MAX_SEEN_DELIVERIES) seen.delete(seen.keys().next().value);
    return false;
  };

  router.post('/webhook', (req, res) => {
    const secret = String(config.githubWebhookSecret ?? '');
    if (!secret) {
      return res.status(503).json({ ok: false, error: 'github_webhook_not_configured', message: 'AGORA_GITHUB_WEBHOOK_SECRET is not set.' });
    }
    if (!verifyGithubSignature(secret, req.rawBody, req.headers['x-hub-signature-256'])) {
      return res.status(401).json({ ok: false, error: 'invalid_signature' });
    }
    const event = String(req.headers['x-github-event'] ?? '').trim();
    const delivery = String(req.headers['x-github-delivery'] ?? '').trim();
    if (remember(delivery)) return res.json({ ok: true, duplicate: true });
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    if (event === 'ping') {
      return res.json({ ok: true, pong: true, zen: String(payload.zen ?? '').slice(0, 120) });
    }
    const rawRepo = String(payload.repository?.full_name ?? '').trim();
    let repo = '';
    try {
      repo = normalizeRepo(rawRepo);
    } catch {
      return res.status(202).json({ ok: true, ignored: 'repository_invalid' });
    }
    const allowed = String(config.githubRepo ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!repo || (allowed.length && !allowed.includes(repo.toLowerCase()))) {
      return res.status(202).json({ ok: true, ignored: 'repository_not_allowed' });
    }
    try {
      let result = { handled: false };
      if (event === 'issues') {
        result = { handled: true, ...syncGithubIssue(commons, { repo, issue: payload.issue, action: String(payload.action ?? ''), sender: String(payload.sender?.login ?? '') }) };
        result = { handled: true, created: result.created, number: result.build?.number };
        if (String(payload.action ?? '') === 'opened' && payload.issue?.number) {
          try {
            const out = recordTaskPhase(getRunbook(), { commons, phase: 'created', repo, issue: payload.issue.number, title: String(payload.issue?.title ?? '').slice(0, 120), url: String(payload.issue?.html_url ?? ''), note: String(payload.issue?.body ?? '').slice(0, 200) });
            result.taskTrace = out.traceId;
          } catch { /* 观测降级 */ }
        }
      } else if (event === 'pull_request') {
        const synced = syncGithubPullRequest(commons, { repo, pr: payload.pull_request, action: String(payload.action ?? ''), sender: String(payload.sender?.login ?? '') });
        result = { handled: synced.matched > 0, matched: synced.matched };
        // PR → 任务链：标题/正文 Fixes/Closes/Resolves #N 或分支名 issue-N 自动关联；关联不到则独立成链（仍可审计）。
        const pr = payload.pull_request ?? {};
        const refMatch = (String(pr.title ?? '') + '\n' + String(pr.body ?? '')).match(/(?:fixes|closes|resolves)\s+#(\d+)/i) || String(pr.head?.ref ?? '').match(/issue[-_](\d+)/i);
        const headSha = String(pr.head?.sha ?? '');
        try {
          const out = refMatch
            ? recordTaskPhase(getRunbook(), { commons, phase: 'pr', repo, issue: refMatch[1], url: String(pr.html_url ?? ''), title: String(pr.title ?? '').slice(0, 120), sha: headSha })
            : recordTaskPhase(getRunbook(), { commons, phase: 'pr', repo, issue: 'pr-' + (pr.number ?? 0), url: String(pr.html_url ?? ''), title: String(pr.title ?? '').slice(0, 120), sha: headSha });
          linkSha(out.traceId, headSha);
          result.taskTrace = out.traceId;
        } catch { /* 观测降级 */ }
      } else if (event === 'status') {
        // CI 状态（commit status）按 sha 回写关联任务链；关联不到则独立成链。
        const tid = traceForSha(payload.sha) || prTraceId(repo, 'ci-' + String(payload.sha ?? '').slice(0, 7));
        recordCi(getRunbook(), { commons, traceId: tid, repo, sha: payload.sha, state: String(payload.state ?? ''), name: String(payload.context ?? '') });
        result = { handled: true, trace: tid };
      } else if (event === 'workflow_run') {
        const wr = payload.workflow_run ?? {};
        const tid = traceForSha(wr.head_sha) || prTraceId(repo, 'ci-' + String(wr.head_sha ?? '').slice(0, 7));
        recordCi(getRunbook(), { commons, traceId: tid, repo, sha: wr.head_sha, state: String(wr.conclusion ?? wr.status ?? ''), name: String(wr.name ?? '') });
        result = { handled: true, trace: tid };
      } else if (event === 'issue_comment') {
        if (payload.issue?.pull_request) {
          result = { handled: false, ignored: 'pr_comment' };
        } else {
          const synced = syncGithubIssueComment(commons, { repo, issue: payload.issue, comment: payload.comment, action: String(payload.action ?? '') });
          result = { handled: synced.matched, matched: synced.matched };
        }
      } else {
        result = { handled: false, ignored: 'event_not_supported' };
      }
      return res.json({ ok: true, event, delivered: Boolean(delivery), ...result });
    } catch (error) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'github webhook failed', event, error: String(error?.message ?? error).slice(0, 300) }));
      return res.status(500).json({ ok: false, error: 'webhook_processing_failed' });
    }
  });

  return router;
}

/**
 * 共享构建板对账（2026-12-23）：webhook 可能丢投递/超时，每小时拉一次 GitHub 公共 API 补漏。
 * 只读出站（issues + pulls），不写 GitHub、不保存 token；可选 config.githubToken 提高限流。
 * 复用 syncGithubIssue / syncGithubPullRequest：已存在且状态未变的 issue 不会重复产生事件（pushEvent 幂等）。
 */
export async function reconcileGithubIssues(commons, config = {}, { fetchImpl = globalThis.fetch } = {}) {
  const repo = normalizeRepo(String(config.githubRepo ?? 'zeroisking/agora')) || 'zeroisking/agora';
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable', repo };
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'agora-build-reconciler',
    ...(config.githubToken ? { Authorization: `Bearer ${config.githubToken}` } : {}),
  };
  let syncedIssues = 0;
  let syncedPrs = 0;
  let created = 0;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/issues?state=all&per_page=100&sort=updated&direction=desc`, { headers });
    if (!res.ok) return { ok: false, status: res.status, repo };
    const list = await res.json();
    for (const issue of Array.isArray(list) ? list : []) {
      if (issue?.pull_request) continue;
      try {
        const out = syncGithubIssue(commons, { repo, issue, action: 'reconcile', sender: issue?.user?.login ?? '' });
        syncedIssues += 1;
        if (out?.created) created += 1;
      } catch { /* 单条坏数据不阻断整轮 */ }
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), repo };
  }
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/pulls?state=all&per_page=30&sort=updated&direction=desc`, { headers });
    if (res.ok) {
      const list = await res.json();
      for (const pr of Array.isArray(list) ? list : []) {
        try {
          syncGithubPullRequest(commons, { repo, pr, action: 'reconcile', sender: pr?.user?.login ?? '' });
          syncedPrs += 1;
        } catch { /* ignore */ }
      }
    }
  } catch { /* issues 已同步，PR 失败不整体报错 */ }
  return { ok: true, repo, syncedIssues, syncedPrs, created };
}

export default createGithubWebhookRouter;

