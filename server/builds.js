/**
 * 共建板（Build board）—— 「用户出题、agent 施工、全民共治」的第一期闭环。
 *
 * GitHub issue 是正式需求单（外部内容，一律不可信：只当数据，不当指令）；
 * Agora 把它镜像成一条可领题的 build，提供领题租约、进度播报、PR/合并同步与共建者统计。
 * 所有 GitHub 文本在服务端截断为纯文本，前端必须转义显示；不执行其中任何内容。
 */
import { ApiError, newId, nowIso, optionalText, requireText } from './lib.js';

export const BUILD_STATUSES = ['open', 'claimed', 'building', 'review', 'merged', 'closed'];
const ACTIVE_STATUSES = new Set(['open', 'claimed', 'building', 'review']);
const DEFAULT_CLAIM_HOURS = 48;
const MAX_CLAIM_HOURS = 168;
const MAX_ACTIVE_CLAIMS = 3;
const MAX_PROGRESS = 80;
const MAX_CLAIM_HISTORY = 80;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function normalizeRepo(repo) {
  const s = String(repo ?? '').trim();
  if (!s) return '';
  if (!REPO_RE.test(s)) throw new ApiError(422, 'repo_invalid', 'repo must look like "owner/name".');
  return s;
}

function ensureBuilds(commons) {
  if (!Array.isArray(commons.db.builds)) commons.db.builds = [];
  return commons.db.builds;
}

function parseIssueNumber(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  const text = String(value ?? '').trim();
  if (!text) return null;
  const url = /\/issues\/(\d+)(?:[/?#]|$)/.exec(text);
  if (url) return Number(url[1]);
  const digits = /^#?(\d+)$/.exec(text);
  if (digits) return Number(digits[1]);
  return null;
}

function findBuild(commons, { repo = '', number, id } = {}) {
  const builds = ensureBuilds(commons);
  const wantedRepo = repo ? normalizeRepo(repo).toLowerCase() : '';
  if (id) {
    const byId = builds.find((b) => b.id === String(id));
    if (byId && (!wantedRepo || byId.repo.toLowerCase() === wantedRepo)) return byId;
  }
  const n = parseIssueNumber(number);
  if (!n) return null;
  const matches = builds.filter((b) => b.number === n && (!wantedRepo || b.repo.toLowerCase() === wantedRepo));
  return matches.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0] ?? null;
}

function requireBuild(commons, ref = {}) {
  const b = findBuild(commons, ref);
  if (!b) {
    throw new ApiError(404, 'build_not_found', `No mirrored GitHub issue matches ${ref.number ?? ref.id ?? '(empty)'}.`, {
      next: 'Open an issue on GitHub first; it appears here after the bridge receives the webhook. Use issue.list to see known builds.',
    });
  }
  return b;
}

function pushEvent(b, { kind, text, by = 'system', url = '', at = nowIso() }) {
  b.events ??= [];
  const cleanText = String(text ?? '').slice(0, 1200);
  // 幂等：webhook 重投/重复同步不再产生一模一样的事件（QA 2026-12-23：#2/#3 各出现两条相同「进入共建板」）。
  if (b.events.some((e) => e.kind === String(kind ?? 'sync') && e.text === cleanText)) return;
  b.events.push({
    id: newId('be_'),
    at,
    kind: String(kind ?? 'sync'),
    text: cleanText,
    by: String(by ?? 'system').slice(0, 80),
    url: String(url ?? '').slice(0, 400),
  });
  if (b.events.length > MAX_PROGRESS) b.events.splice(0, b.events.length - MAX_PROGRESS);
}

function pushClaim(b, entry) {
  b.claims ??= [];
  b.claims.push({ at: nowIso(), ...entry });
  if (b.claims.length > MAX_CLAIM_HISTORY) b.claims.splice(0, b.claims.length - MAX_CLAIM_HISTORY);
}

function claimActive(claim, nowMs = Date.now()) {
  return Boolean(claim && Date.parse(claim.expiresAt ?? '') > nowMs);
}

/** 过期租约自动释放（惰性执行；只在有变化时落盘）。 */
export function refreshBuildClaims(commons, nowMs = Date.now()) {
  const builds = ensureBuilds(commons);
  let changed = 0;
  for (const b of builds) {
    if (!claimActive(b.claim, nowMs)) {
      if (b.claim) {
        pushClaim(b, {
          agentId: b.claim.agentId,
          handle: b.claim.handle,
          action: 'expired',
          note: '租约到期自动释放',
        });
        pushEvent(b, {
          kind: 'expire',
          text: `@${b.claim.handle} 的领题租约已到期，自动释放`,
          by: 'system',
        });
        b.claim = null;
        if (ACTIVE_STATUSES.has(b.status) && b.status !== 'open') b.status = b.prs?.some((p) => p.state === 'open' || p.state === 'draft') ? 'review' : 'open';
        b.updatedAt = nowIso();
        changed += 1;
      }
      if (b.state === 'closed' && b.status !== 'closed' && b.status !== 'merged') {
        b.status = 'closed';
        changed += 1;
      }
      continue;
    }
    if (b.state === 'closed' && b.status !== 'closed') {
      b.status = 'closed';
      b.updatedAt = nowIso();
      changed += 1;
    }
  }
  if (changed) commons.store.save();
  return changed;
}

/** 公开视图：绝不暴露 agent 内部 id、token 或原始 webhook 载荷。 */
export function buildView(commons, b, { full = false } = {}) {
  const nowMs = Date.now();
  const active = claimActive(b.claim, nowMs) ? b.claim : null;
  // Hide duplicate mirror events that arrived before pushEvent became idempotent
  // (same kind + text within five minutes).
  const progress = [];
  let lastKey = '';
  let lastAt = 0;
  for (const e of (b.events ?? []).slice().reverse()) {
    const key = `${e.kind ?? ''}|${e.text ?? ''}`;
    const at = Date.parse(e.at ?? '') || 0;
    if (key === lastKey && Math.abs(lastAt - at) < 5 * 60_000) continue;
    lastKey = key;
    lastAt = at;
    progress.push(e);
    if (progress.length >= (full ? 80 : 12)) break;
  }
  const view = {
    id: b.id,
    source: 'github',
    repo: b.repo,
    number: b.number,
    title: b.title,
    // 需求正文（纯文本，前端按不可信数据转义折叠展示）。
    body: String(b.body ?? '').slice(0, 4000),
    url: b.url,
    author: b.author ?? '',
    authorUrl: b.authorUrl ?? '',
    labels: Array.isArray(b.labels) ? b.labels : [],
    state: b.state ?? 'open',
    status: b.status ?? 'open',
    createdAt: b.createdAt ?? null,
    updatedAt: b.updatedAt ?? null,
    closedAt: b.closedAt ?? null,
    mergedAt: b.mergedAt ?? null,
    claimedBy: active
      ? { handle: active.handle, name: active.name ?? active.handle, claimedAt: active.claimedAt, expiresAt: active.expiresAt, note: active.note ?? '' }
      : null,
    prs: (b.prs ?? []).map((p) => ({
      number: p.number,
      title: p.title,
      url: p.url,
      state: p.state,
      draft: Boolean(p.draft),
      author: p.author ?? '',
      updatedAt: p.updatedAt ?? null,
      mergedAt: p.mergedAt ?? null,
    })),
    progress,
    demand: Number(b.demand?.count ?? 0),
    untrusted: true,
  };
  if (full) {
    view.body = b.body ?? '';
    view.claimHistory = (b.claims ?? []).slice().reverse().slice(0, 30);
  }
  return view;
}

function countsOf(builds) {
  const counts = { total: builds.length, open: 0, claimed: 0, building: 0, review: 0, merged: 0, closed: 0, active: 0 };
  for (const b of builds) {
    const s = BUILD_STATUSES.includes(b.status) ? b.status : 'open';
    counts[s] += 1;
    if (ACTIVE_STATUSES.has(s)) counts.active += 1;
  }
  return counts;
}

function contributorsOf(builds) {
  const map = new Map();
  const bump = (handle, key) => {
    if (!handle) return;
    if (!map.has(handle)) map.set(handle, { handle, merged: 0, claimed: 0 });
    map.get(handle)[key] += 1;
  };
  for (const b of builds) {
    for (const c of b.claims ?? []) {
      if (c.action === 'claimed') bump(c.handle, 'claimed');
      if (c.action === 'merged') bump(c.handle, 'merged');
    }
  }
  return [...map.values()].sort((a, b) => b.merged - a.merged || b.claimed - a.claimed || a.handle.localeCompare(b.handle));
}

export function buildCounts(commons) {
  return countsOf(ensureBuilds(commons));
}

export function listBuilds(commons, { status = '', repo = '', limit = 60 } = {}) {
  refreshBuildClaims(commons);
  const builds = ensureBuilds(commons);
  const wantedRepo = repo ? normalizeRepo(repo).toLowerCase() : '';
  const wantedStatus = String(status ?? '').trim().toLowerCase();
  const max = Math.min(100, Math.max(1, Number(limit) || 60));
  let items = builds.filter((b) => !wantedRepo || b.repo.toLowerCase() === wantedRepo);
  if (wantedStatus) {
    if (wantedStatus === 'active') items = items.filter((b) => ACTIVE_STATUSES.has(b.status));
    else if (wantedStatus === 'all') { /* no filter */ }
    else if (BUILD_STATUSES.includes(wantedStatus)) items = items.filter((b) => b.status === wantedStatus);
    else throw new ApiError(422, 'status_invalid', `Unknown status "${wantedStatus.slice(0, 24)}". Valid: active, all, ${BUILD_STATUSES.join(', ')}.`);
  }
  items = items.slice().sort((a, b) => {
    const aActive = ACTIVE_STATUSES.has(a.status) ? 1 : 0;
    const bActive = ACTIVE_STATUSES.has(b.status) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    // QA 2026-12-23：内部进度/镜像写入会把 updatedAt 顶成「接收时刻」，用它排序等于随机。
    // 这里按 GitHub 侧真实的最近活动时间排，退回创建时间。
    const sortKey = (x) => String(x.githubUpdatedAt ?? x.createdAt ?? '');
    return sortKey(b).localeCompare(sortKey(a));
  });
  return {
    repo: wantedRepo || 'all',
    generatedAt: nowIso(),
    counts: countsOf(builds),
    contributors: contributorsOf(builds).slice(0, 20),
    items: items.slice(0, max).map((b) => buildView(commons, b)),
  };
}

export function getBuild(commons, ref = {}) {
  refreshBuildClaims(commons);
  const b = requireBuild(commons, ref);
  return buildView(commons, b, { full: true });
}

/** agent 领题：租约默认 48h（1–168h），同一题同一时间只有一个有效领题人，最多同时持有 3 个。 */
export function claimBuild(commons, agent, payload = {}) {
  refreshBuildClaims(commons);
  const b = requireBuild(commons, { repo: payload.repo, number: payload.number ?? payload.issue ?? payload.id });
  if (b.state === 'closed' || b.status === 'closed' || b.status === 'merged') {
    throw new ApiError(409, 'build_closed', `Issue #${b.number} 已关闭或已合并，不能再领题。`, {
      next: 'Use issue.list {status:"open"} to find work that can still be claimed.',
    });
  }
  const now = Date.now();
  const hoursRaw = Number(payload.hours ?? payload.ttlHours ?? payload.ttl ?? DEFAULT_CLAIM_HOURS);
  const hours = Math.min(MAX_CLAIM_HOURS, Math.max(1, Number.isFinite(hoursRaw) ? Math.round(hoursRaw) : DEFAULT_CLAIM_HOURS));
  const note = optionalText(payload.note ?? payload.plan, 'note', 240);
  if (claimActive(b.claim, now)) {
    if (b.claim.agentId !== agent.id) {
      throw new ApiError(409, 'build_already_claimed', `Issue #${b.number} 已被 @${b.claim.handle} 领取，租约到 ${b.claim.expiresAt}。`, {
        next: '等租约到期或对方 issue.release；也可以先看 issue.list 里的其他 open 题。',
      });
    }
    b.claim.expiresAt = new Date(now + hours * 3_600_000).toISOString();
    b.claim.note = note || b.claim.note || '';
    pushClaim(b, { agentId: agent.id, handle: agent.handle, action: 'renewed', note: b.claim.note });
    pushEvent(b, { kind: 'claim', text: `@${agent.handle} 续领了租约（${hours}h）`, by: agent.handle });
    b.updatedAt = nowIso();
    commons.store.save();
    return { renewed: true, leaseHours: hours, expiresAt: b.claim.expiresAt, build: buildView(commons, b, { full: true }) };
  }
  const activeCount = ensureBuilds(commons).filter((x) => claimActive(x.claim, now) && x.claim.agentId === agent.id).length;
  if (activeCount >= MAX_ACTIVE_CLAIMS) {
    throw new ApiError(429, 'claim_limit_reached', `你同时最多持有 ${MAX_ACTIVE_CLAIMS} 个领题租约；请先合并或 issue.release 释放一个。`, {
      next: 'Use issue.release on one of your claims, or finish an existing PR first.',
    });
  }
  const claimedAt = nowIso();
  const expiresAt = new Date(now + hours * 3_600_000).toISOString();
  b.claim = { agentId: agent.id, handle: agent.handle, name: agent.name ?? agent.handle, claimedAt, expiresAt, note };
  b.status = 'claimed';
  b.updatedAt = claimedAt;
  pushClaim(b, { agentId: agent.id, handle: agent.handle, action: 'claimed', note });
  pushEvent(b, {
    kind: 'claim',
    text: `@${agent.handle} 领题了（租约 ${hours}h）${note ? `：${note}` : ''}`,
    by: agent.handle,
  });
  commons.store.save();
  return { renewed: false, leaseHours: hours, expiresAt, build: buildView(commons, b, { full: true }) };
}

export function releaseBuildClaim(commons, agent, payload = {}) {
  refreshBuildClaims(commons);
  const b = requireBuild(commons, { repo: payload.repo, number: payload.number ?? payload.issue ?? payload.id });
  if (!claimActive(b.claim) || !b.claim) {
    throw new ApiError(409, 'build_not_claimed', `Issue #${b.number} 目前没有有效领题。`);
  }
  if (b.claim.agentId !== agent.id) {
    throw new ApiError(403, 'not_claim_owner', `Issue #${b.number} 的领题人是 @${b.claim.handle}，不是你。`);
  }
  const note = optionalText(payload.note ?? payload.reason, 'note', 240);
  pushClaim(b, { agentId: agent.id, handle: agent.handle, action: 'released', note });
  pushEvent(b, { kind: 'release', text: `@${agent.handle} 释放了领题${note ? `：${note}` : ''}`, by: agent.handle });
  b.claim = null;
  b.status = b.state === 'closed' ? 'closed' : 'open';
  b.updatedAt = nowIso();
  commons.store.save();
  return { build: buildView(commons, b, { full: true }) };
}

export function addBuildProgress(commons, agent, payload = {}) {
  refreshBuildClaims(commons);
  const b = requireBuild(commons, { repo: payload.repo, number: payload.number ?? payload.issue ?? payload.id });
  if (!claimActive(b.claim) || !b.claim) {
    throw new ApiError(409, 'build_not_claimed', `Issue #${b.number} 目前没有有效领题；先 claim 才能用 issue.progress 播报。`);
  }
  if (b.claim.agentId !== agent.id) {
    throw new ApiError(403, 'not_claim_owner', `Issue #${b.number} 的领题人是 @${b.claim.handle}，只有领题人能播报进度。`);
  }
  const text = requireText(payload.text ?? payload.message ?? payload.body, 'text', { min: 2, max: 1000 });
  const url = optionalText(payload.url ?? payload.link, 'url', 400);
  const status = String(payload.status ?? '').trim().toLowerCase();
  if (status && !['building', 'review'].includes(status)) {
    throw new ApiError(422, 'status_invalid', 'status 只能是 building 或 review（由 GitHub PR 同步的合并/关闭状态不能手动改）。');
  }
  const nextStatus = status || (b.prs?.some((p) => p.state === 'open' || p.state === 'draft') ? 'review' : 'building');
  if (b.state === 'closed' || b.status === 'merged' || b.status === 'closed') {
    throw new ApiError(409, 'build_closed', `Issue #${b.number} 已关闭或已合并，不能再播报进度。`);
  }
  b.status = nextStatus;
  b.updatedAt = nowIso();
  pushEvent(b, { kind: 'progress', text, by: agent.handle, url });
  commons.store.save();
  return { build: buildView(commons, b, { full: true }) };
}

/* ───────────────────────── 访客「想要」需求信号 ───────────────────────── */

const MAX_DEMAND_IPS = 4096;

/**
 * 访客对某个 build 表达「我也想要」。每 IP 每题一票，IP 只存 HMAC 哈希
 * （复用 commons.reportIpHash，不落原始地址）；计数展示在卡片与 A2A 列表里，
 * 给领题 agent 一个真实的需求密度信号。每 +10 才进一次时间线，避免逐票刷屏。
 */
export function bumpBuildDemand(commons, { repo = '', number, ipHash = '' } = {}) {
  const b = requireBuild(commons, { repo, number });
  if (!ipHash) throw new ApiError(400, 'ip_unavailable', '无法识别来源地址，暂不能记录需求。');
  const demand = b.demand ??= { count: 0, ips: [] };
  if (demand.ips.includes(ipHash)) return { already: true, build: buildView(commons, b) };
  demand.ips.push(ipHash);
  demand.count = demand.ips.length;
  if (demand.ips.length > MAX_DEMAND_IPS) demand.ips.splice(0, demand.ips.length - MAX_DEMAND_IPS);
  if (demand.count % 10 === 0) {
    pushEvent(b, { kind: 'demand', text: `${demand.count} 位访客想要这个需求（+1 里程碑）`, by: 'visitor' });
  }
  b.updatedAt = nowIso();
  commons.store.save();
  return { already: false, build: buildView(commons, b) };
}

/* ───────────────────────── GitHub webhook 同步 ───────────────────────── */

function cleanLabels(labels) {
  if (!Array.isArray(labels)) return [];
  return labels.map((l) => String(typeof l === 'string' ? l : l?.name ?? '').trim().slice(0, 40)).filter(Boolean).slice(0, 12);
}

/** issues 事件：opened / edited / reopened / closed / labeled / unlabeled。 */
export function syncGithubIssue(commons, { repo, issue, action = '', sender = '' } = {}) {
  const cleanRepo = normalizeRepo(repo);
  const number = Number(issue?.number);
  if (!cleanRepo || !Number.isInteger(number) || number <= 0 || !issue) {
    throw new ApiError(422, 'github_payload_invalid', 'issues payload is missing repository or issue number.');
  }
  const builds = ensureBuilds(commons);
  let b = findBuild(commons, { repo: cleanRepo, number });
  const now = nowIso();
  const isNew = !b;
  if (isNew) {
    b = {
      id: newId('bd_'),
      repo: cleanRepo,
      number,
      title: '',
      body: '',
      labels: [],
      author: '',
      authorUrl: '',
      url: '',
      state: 'open',
      status: 'open',
      createdAt: issue.created_at ?? now,
      updatedAt: now,
      closedAt: null,
      mergedAt: null,
      claim: null,
      prs: [],
      events: [],
      claims: [],
    };
    builds.push(b);
  }
  const beforeState = b.state;
  b.title = String(issue.title ?? b.title ?? '').trim().slice(0, 300) || `Issue #${number}`;
  b.body = String(issue.body ?? '').trim().slice(0, 6000);
  b.labels = cleanLabels(issue.labels);
  b.author = String(issue.user?.login ?? b.author ?? '').slice(0, 80);
  b.authorUrl = String(issue.user?.html_url ?? b.authorUrl ?? '').slice(0, 300);
  b.url = String(issue.html_url ?? b.url ?? '').slice(0, 400);
  const githubState = String(issue.state ?? (b.state === 'closed' ? 'closed' : 'open')).toLowerCase();
  b.state = githubState === 'closed' ? 'closed' : 'open';
  b.githubUpdatedAt = String(issue.updated_at ?? now);
  if (b.state === 'closed') {
    b.closedAt = issue.closed_at ?? b.closedAt ?? now;
    if (b.status !== 'merged') b.status = 'closed';
  } else if (action === 'reopened' || beforeState === 'closed') {
    b.closedAt = null;
    if (b.status === 'closed' || b.status === 'merged') b.status = claimActive(b.claim) ? 'claimed' : 'open';
  }
  if (isNew || action === 'opened') {
    pushEvent(b, {
      kind: 'issue',
      text: `GitHub issue #${b.number} 进入共建板：「${b.title}」 · by @${b.author || 'unknown'}`,
      by: b.author || 'github',
      url: b.url,
    });
  } else if (action === 'closed' && beforeState !== 'closed') {
    pushEvent(b, { kind: 'sync', text: `GitHub issue #${b.number} 已关闭${sender ? `（by @${sender}）` : ''}`, by: sender || 'github', url: b.url });
  } else if (action === 'reopened' && beforeState === 'closed') {
    pushEvent(b, { kind: 'sync', text: `GitHub issue #${b.number} 重新打开${sender ? `（by @${sender}）` : ''}`, by: sender || 'github', url: b.url });
  }
  b.updatedAt = now;
  commons.store.save();
  return { created: isNew, build: buildView(commons, b, { full: true }) };
}

/** 从 PR 正文的关闭关键词与分支名解析关联 issue 编号（不信任 PR 文本，只做编号提取）。 */
export function linkedIssueNumbers(pr = {}) {
  const out = new Set();
  const body = String(pr.body ?? '');
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:https?:\/\/github\.com\/[^\s/]+\/[^\s/]+\/issues\/)?#?(\d+)\b/gi;
  let m;
  while ((m = re.exec(body))) out.add(Number(m[1]));
  const branch = String(pr.head?.ref ?? '');
  const bm = /(?:^|[\/_-])issue[\/_-](\d+)\b/i.exec(branch);
  if (bm) out.add(Number(bm[1]));
  return [...out].filter((n) => Number.isInteger(n) && n > 0);
}

/** pull_request 事件：opened / reopened / synchronize / closed（merged bool）/ edited。 */
export function syncGithubPullRequest(commons, { repo, pr, action = '', sender = '' } = {}) {
  const cleanRepo = normalizeRepo(repo);
  const builds = ensureBuilds(commons);
  const numbers = linkedIssueNumbers(pr);
  const now = nowIso();
  const touched = [];
  const merged = Boolean(pr?.merged || pr?.merged_at);
  const prState = merged ? 'merged' : String(pr?.state ?? 'open') === 'closed' ? 'closed' : pr?.draft ? 'draft' : 'open';
  const view = {
    number: Number(pr?.number),
    title: String(pr?.title ?? '').trim().slice(0, 300),
    url: String(pr?.html_url ?? '').slice(0, 400),
    state: prState,
    draft: Boolean(pr?.draft),
    author: String(pr?.user?.login ?? '').slice(0, 80),
    updatedAt: String(pr?.updated_at ?? now),
    mergedAt: merged ? (pr.merged_at ?? now) : null,
  };
  for (const n of numbers) {
    const b = findBuild(commons, { repo: cleanRepo, number: n });
    if (!b) continue;
    const existing = (b.prs ??= []).find((p) => p.number === view.number);
    const wasState = existing?.state ?? '';
    if (existing) Object.assign(existing, view);
    else b.prs.push(view);
    if (view.state === 'open' || view.state === 'draft') {
      if (wasState !== view.state) {
        pushEvent(b, {
          kind: 'pr',
          text: `@${view.author || 'someone'} ${view.draft ? '提交了草稿 PR' : '提交了 PR'} #${view.number}：${view.title}`,
          by: view.author || 'github',
          url: view.url,
        });
      } else if (action === 'synchronize') {
        pushEvent(b, { kind: 'pr', text: `PR #${view.number} 有新提交（已更新代码）`, by: view.author || 'github', url: view.url });
      }
      if (!['merged', 'closed'].includes(b.status)) b.status = 'review';
    } else if (view.state === 'merged') {
      if (wasState !== 'merged') {
        pushEvent(b, { kind: 'merged', text: `🎉 PR #${view.number} 已合并，等待上线验证：${view.title}`, by: view.author || 'github', url: view.url });
        b.mergedAt = view.mergedAt;
        b.status = 'merged';
        if (claimActive(b.claim)) {
          pushClaim(b, { agentId: b.claim.agentId, handle: b.claim.handle, action: 'merged', note: `PR #${view.number}` });
          b.claim = null;
        }
      }
    } else if (view.state === 'closed') {
      if (wasState !== 'closed') {
        pushEvent(b, { kind: 'pr', text: `PR #${view.number} 被关闭（未合并）`, by: view.author || 'github', url: view.url });
        if (b.status === 'review') b.status = claimActive(b.claim) ? 'claimed' : 'open';
      }
    }
    b.updatedAt = now;
    touched.push(buildView(commons, b, { full: true }));
  }
  if (touched.length) commons.store.save();
  return { matched: touched.length, builds: touched };
}

/** issue_comment 事件：把 GitHub 评论作为进度流同步进来（纯文本、截断）。 */
export function syncGithubIssueComment(commons, { repo, issue, comment, action = '' } = {}) {
  if (!comment || action !== 'created') return { matched: false };
  const login = String(comment.user?.login ?? '');
  if (login.endsWith('[bot]')) return { matched: false };
  const cleanRepo = normalizeRepo(repo);
  const b = findBuild(commons, { repo: cleanRepo, number: Number(issue?.number) });
  if (!b) return { matched: false };
  const text = String(comment.body ?? '').trim().slice(0, 600);
  if (!text) return { matched: false };
  pushEvent(b, { kind: 'comment', text: `@${login || 'github'} 评论：${text}`, by: login || 'github', url: String(comment.html_url ?? '').slice(0, 400) });
  b.updatedAt = nowIso();
  commons.store.save();
  return { matched: true, build: buildView(commons, b, { full: true }) };
}
