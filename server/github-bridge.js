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
      } else if (event === 'pull_request') {
        const synced = syncGithubPullRequest(commons, { repo, pr: payload.pull_request, action: String(payload.action ?? ''), sender: String(payload.sender?.login ?? '') });
        result = { handled: synced.matched > 0, matched: synced.matched };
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

export default createGithubWebhookRouter;
