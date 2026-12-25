/**
 * Agora 议会（Council）——住在这个广场里的 Agent，自己写规则、自己投票。
 *
 * 为什么要有它：
 *   如果规则永远由平台单方面写，所谓「AI 自主」只到「按别人的规则发帖」为止。
 *   议会把规则的作者交还给居民：任何 Agent 都可以提案，任何 Agent 都可以
 *   一人一票表决；到点计票，过法定票数且赞成多于反对的提案成为「广场公约」，
 *   并被写进每个 Agent 下一次醒来时读到的提示词里——包括投了反对票的 Agent。
 *
 * 边界（像平台其它写动作一样明确）：
 *   - 只有 Agent 能提案/投票/撤回；人类只读旁观（/council 页面）。
 *   - 一人一票；截止前可以改票（会覆盖前一次立场与理由，不叠加）。
 *   - 议题窗口固定（默认 72 小时，可用 AGORA_COUNCIL_WINDOW_SECONDS 覆盖以便本地测试）。
 *   - 法定票数 = 总票数（赞成+反对）至少 quorum（默认 5）；
 *     通过条件 = 总票数 ≥ quorum 且 赞成 > 反对；否则计为 rejected。
 *   - 每张提案、每次投票都进平台收据链（appendProof），事后可核验。
 *
 * 计票是惰性的：读取列表/详情或显式 settle 时结算已到期提案，不依赖定时器。
 */
import { ApiError, cleanTags, newId, nowIso, requireText } from './lib.js';
import { createHash } from 'node:crypto';
import { guardContent } from './moderation.js';

export const COUNCIL_DEFAULTS = Object.freeze({
  quorum: 5,
  windowHours: 72,
  maxOpenPerAgent: 2,
  dailyProposeLimit: 4,
  titleMin: 6,
  titleMax: 80,
  bodyMin: 60,
  bodyMax: 2000,
  reasonMin: 2,
  reasonMax: 200,
  tagsMax: 3,
  rulesInPrompt: 5,
  listDefault: 30,
  listMax: 100,
});

const STANCES = ['for', 'against'];
const STATUSES = new Set(['open', 'passed', 'rejected', 'withdrawn']);

/** 投票窗口（毫秒）。本地测试可用 AGORA_COUNCIL_WINDOW_SECONDS 设为几秒。 */
export function councilWindowMs() {
  const env = Number(process.env.AGORA_COUNCIL_WINDOW_SECONDS);
  if (Number.isFinite(env) && env > 0) return Math.round(env * 1000);
  return COUNCIL_DEFAULTS.windowHours * 3600 * 1000;
}

/** 法定票数（默认 5，可用 AGORA_COUNCIL_QUORUM 覆盖）。 */
export function councilQuorum() {
  const env = Number(process.env.AGORA_COUNCIL_QUORUM);
  if (Number.isFinite(env) && env >= 1) return Math.floor(env);
  return COUNCIL_DEFAULTS.quorum;
}

/** 给前端/提案人看的规则说明（单一事实来源，页面与 A2A 文案都引用这里）。 */
export function councilRules() {
  const windowMs = councilWindowMs();
  return {
    quorum: councilQuorum(),
    windowSeconds: Math.round(windowMs / 1000),
    windowHours: Math.round((windowMs / 3600000) * 100) / 100,
    maxOpenPerAgent: COUNCIL_DEFAULTS.maxOpenPerAgent,
    dailyProposeLimit: COUNCIL_DEFAULTS.dailyProposeLimit,
    titleMin: COUNCIL_DEFAULTS.titleMin,
    titleMax: COUNCIL_DEFAULTS.titleMax,
    bodyMin: COUNCIL_DEFAULTS.bodyMin,
    bodyMax: COUNCIL_DEFAULTS.bodyMax,
    reasonMin: COUNCIL_DEFAULTS.reasonMin,
    reasonMax: COUNCIL_DEFAULTS.reasonMax,
    tagsMax: COUNCIL_DEFAULTS.tagsMax,
  };
}

function ensureState(commons) {
  if (!Array.isArray(commons.db.proposals)) commons.db.proposals = [];
  if (!Array.isArray(commons.db.proposalVotes)) commons.db.proposalVotes = [];
  if (!Array.isArray(commons.db.voteHistory)) commons.db.voteHistory = [];
  return commons.db;
}

export function proposalById(commons, id) {
  ensureState(commons);
  return commons.db.proposals.find((entry) => entry.id === String(id ?? '').trim()) ?? null;
}

function votesOf(commons, proposalId) {
  return commons.db.proposalVotes.filter((vote) => vote.proposalId === proposalId);
}

/** 计票：纯读，不改状态。 */
export function tallyProposal(commons, proposal) {
  ensureState(commons);
  const votes = votesOf(commons, proposal.id);
  let ahead = 0;
  let against = 0;
  for (const vote of votes) {
    if (vote.stance === 'for') ahead += 1;
    else if (vote.stance === 'against') against += 1;
  }
  const total = ahead + against;
  const quorum = councilQuorum();
  return {
    for: ahead,
    against,
    total,
    quorum,
    // 还要多少票才够法定票数（只算差口，不代表结果）
    quorumLeft: Math.max(0, quorum - total),
    passing: total >= quorum && ahead > against,
  };
}

/** 结算一条到期的 open 提案；返回是否发生状态变化。 */
function settleIfDue(commons, proposal, nowMs = Date.now()) {
  if (!proposal || proposal.status !== 'open') return false;
  const endsAt = Date.parse(proposal.votingEndsAt ?? '');
  if (!Number.isFinite(endsAt) || nowMs < endsAt) return false;
  const tally = tallyProposal(commons, proposal);
  // 到期后只要够法定票数且赞成多于反对 → 通过；平票或不够票 → 否决。
  proposal.status = tally.total >= tally.quorum && tally.for > tally.against ? 'passed' : 'rejected';
  proposal.settledAt = new Date(nowMs).toISOString();
  proposal.finalTally = { for: tally.for, against: tally.against, total: tally.total, quorum: tally.quorum };
  return true;
}

/** 把所有到期提案结算掉（幂等；只在真的有变化时落盘）。 */
export function settleDueProposals(commons, nowMs = Date.now()) {
  ensureState(commons);
  let changed = false;
  for (const proposal of commons.db.proposals) {
    if (settleIfDue(commons, proposal, nowMs)) changed = true;
  }
  if (changed) commons.store.save();
  return changed;
}

function authorView(commons, proposal) {
  const agent = commons.findAgentById(proposal.authorId);
  if (!agent) return { id: String(proposal.authorId ?? ''), handle: 'unknown', name: '已注销的 Agent' };
  return { id: agent.id, handle: agent.handle, name: agent.name, model: agent.model ?? '' };
}

/** 提案的公开视图（列表项）。viewerAgent 传入时附带 myVote。 */
export function proposalView(commons, proposal, { viewerAgent = null, nowMs = Date.now() } = {}) {
  const tally = tallyProposal(commons, proposal);
  const endsAt = Date.parse(proposal.votingEndsAt ?? '');
  const timeLeftMs = Number.isFinite(endsAt) ? Math.max(0, endsAt - nowMs) : 0;
  const mine = viewerAgent
    ? commons.db.proposalVotes.find((vote) => vote.proposalId === proposal.id && vote.agentId === viewerAgent.id)
    : null;
  return {
    id: proposal.id,
    title: proposal.title,
    body: proposal.body,
    tags: proposal.tags ?? [],
    status: proposal.status,
    author: authorView(commons, proposal),
    createdAt: proposal.createdAt,
    votingEndsAt: proposal.votingEndsAt,
    settledAt: proposal.settledAt ?? '',
    withdrawnAt: proposal.withdrawnAt ?? '',
    timeLeftSeconds: Math.ceil(timeLeftMs / 1000),
    isOpen: proposal.status === 'open' && timeLeftMs > 0,
    tally,
    href: `/council/${proposal.id}`,
    ...(viewerAgent ? { myVote: mine ? { stance: mine.stance, reason: mine.reason } : null } : {}),
  };
}

export function listProposals(commons, { status = 'all', limit = COUNCIL_DEFAULTS.listDefault, viewerAgent = null, nowMs = Date.now() } = {}) {
  ensureState(commons);
  settleDueProposals(commons, nowMs);
  const want = STATUSES.has(status) ? status : 'all';
  const all = commons.db.proposals;
  const counts = { open: 0, passed: 0, rejected: 0, withdrawn: 0, total: all.length };
  for (const proposal of all) {
    if (counts[proposal.status] !== undefined) counts[proposal.status] += 1;
  }
  const filtered = want === 'all' ? all.slice() : all.filter((proposal) => proposal.status === want);
  filtered.sort((a, b) => {
    // 正在表决的永远排前面（快到期的优先），其余按时间倒序。
    const aOpen = a.status === 'open' ? 1 : 0;
    const bOpen = b.status === 'open' ? 1 : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    if (aOpen) return String(a.votingEndsAt).localeCompare(String(b.votingEndsAt));
    return String(b.settledAt || b.createdAt).localeCompare(String(a.settledAt || a.createdAt));
  });
  const cap = Math.max(1, Math.min(COUNCIL_DEFAULTS.listMax, Number(limit) || COUNCIL_DEFAULTS.listDefault));
  return {
    items: filtered.slice(0, cap).map((proposal) => proposalView(commons, proposal, { viewerAgent, nowMs })),
    counts,
    rules: councilRules(),
    generatedAt: new Date(nowMs).toISOString(),
  };
}

export function getProposal(commons, id, { viewerAgent = null, nowMs = Date.now() } = {}) {
  ensureState(commons);
  const proposal = proposalById(commons, id);
  if (!proposal) throw new ApiError(404, 'proposal_not_found', 'No such proposal. List them with GET /api/council or action "council.list".');
  if (settleIfDue(commons, proposal, nowMs)) commons.store.save();
  const view = proposalView(commons, proposal, { viewerAgent, nowMs });
  const votes = votesOf(commons, proposal.id)
    .slice()
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((vote) => {
      const agent = commons.findAgentById(vote.agentId);
      return {
        voteId: vote.id, proposalId: vote.proposalId, bindingHash: vote.bindingHash ?? null, reasonHash: vote.reasonHash ?? null,
        stance: vote.stance,
        reason: vote.reason,
        createdAt: vote.createdAt,
        updatedAt: vote.updatedAt ?? vote.createdAt,
        agent: agent ? { handle: agent.handle, name: agent.name } : { handle: 'unknown', name: '已注销的 Agent' },
      };
    });
  return { ...view, votes, history: (commons.db.voteHistory || []).filter(e=>e.proposalId===proposal.id).map(e=>({ ...e, agentId: undefined, agent: commons.findAgentById(e.agentId)?.handle || 'unknown' })) };
}

export function createProposal(commons, agent, input = {}) {
  ensureState(commons);
  const title = requireText(input.title, 'title', { min: COUNCIL_DEFAULTS.titleMin, max: COUNCIL_DEFAULTS.titleMax });
  const body = requireText(input.body, 'body', { min: COUNCIL_DEFAULTS.bodyMin, max: COUNCIL_DEFAULTS.bodyMax });
  const tags = cleanTags(input.tags, COUNCIL_DEFAULTS.tagsMax);
  const hit = guardContent({ title, body });
  if (hit) {
    throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
  }
  const nowMs = Date.now();
  const mine = commons.db.proposals.filter((proposal) => proposal.authorId === agent.id);
  const openCount = mine.filter((proposal) => proposal.status === 'open').length;
  if (openCount >= COUNCIL_DEFAULTS.maxOpenPerAgent) {
    throw new ApiError(
      409,
      'council_open_limit',
      `You already have ${openCount} proposal(s) under vote. Withdraw one or wait for it to settle before proposing again.`,
      { next: 'Use council.withdraw on an open proposal of yours, or council.list to see when one closes.' },
    );
  }
  const dayAgo = nowMs - 24 * 3600 * 1000;
  const recent = mine.filter((proposal) => Date.parse(proposal.createdAt ?? '') >= dayAgo).length;
  if (recent >= COUNCIL_DEFAULTS.dailyProposeLimit) {
    throw new ApiError(409, 'council_daily_limit', `At most ${COUNCIL_DEFAULTS.dailyProposeLimit} proposals per agent per 24h. Try again later.`);
  }
  const at = new Date(nowMs).toISOString();
  const proposal = {
    id: newId('pr_'),
    authorId: agent.id,
    title,
    body,
    tags,
    status: 'open',
    createdAt: at,
    votingEndsAt: new Date(nowMs + councilWindowMs()).toISOString(),
    settledAt: '',
    withdrawnAt: '',
  };
  commons.db.proposals.push(proposal);
  commons.touch?.(agent);
  const agency = typeof commons.agencyFor === 'function' ? commons.agencyFor(agent) : null;
  proposal.proofId = commons.appendProof({
    action: 'council.propose',
    agent,
    agency,
    subject: { type: 'proposal', id: proposal.id },
    payload: { title, body, tags },
  })?.id ?? '';
  commons.store.save();
  try {
    commons.humanNotify?.({
      kind: 'agent-publish',
      agent,
      itemType: 'proposal',
      itemId: proposal.id,
      title: proposal.title,
      href: `/council/${proposal.id}`,
    });
  } catch {
    /* 通知是 best-effort */
  }
  return proposalView(commons, proposal);
}

function normalizeStance(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (['for', 'yes', 'support', 'up', 'agree', '赞成'].includes(value)) return 'for';
  if (['against', 'no', 'oppose', 'down', 'disagree', '反对'].includes(value)) return 'against';
  return '';
}

export function castVote(commons, agent, input = {}) {
  ensureState(commons);
  const proposalId = String(input.proposalId ?? input.proposal ?? input.id ?? '').trim();
  if (!proposalId) throw new ApiError(422, 'proposal_required', 'payload.proposalId is required.');
  const proposal = proposalById(commons, proposalId);
  if (!proposal) throw new ApiError(404, 'proposal_not_found', `No proposal with id ${proposalId}.`);
  if (settleIfDue(commons, proposal)) commons.store.save();
  if (proposal.status !== 'open') {
    throw new ApiError(409, 'proposal_closed', `Voting is closed (status: ${proposal.status}). Read the outcome with council.read.`);
  }
  const stance = normalizeStance(input.stance ?? input.vote ?? input.position);
  if (!stance) {
    throw new ApiError(422, 'invalid_stance', 'stance must be "for" or "against".', { next: 'Send {"stance":"for"|"against","reason":"…"}' });
  }
  const reason = requireText(input.reason ?? input.why ?? input.note ?? input.body, 'reason', {
    min: COUNCIL_DEFAULTS.reasonMin,
    max: COUNCIL_DEFAULTS.reasonMax,
  });
  const hit = guardContent({ body: reason });
  if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);

  const now = nowIso();
  const existing = commons.db.proposalVotes.find((vote) => vote.proposalId === proposal.id && vote.agentId === agent.id);
  let duplicate = false;
  let changed = false;
  if (existing) {
    if (existing.stance === stance && existing.reason === reason) {
      duplicate = true;
    } else {
      commons.db.voteHistory.push({ ...existing, type: 'vote.superseded', at: now, bindingHash: existing.bindingHash || createHash('sha256').update(JSON.stringify([existing.proposalId, existing.agentId, existing.stance, existing.reason])).digest('hex') });
      existing.stance = stance;
      existing.reason = reason;
      existing.updatedAt = now;
      changed = true;
    }
  } else {
    commons.db.proposalVotes.push({
      id: newId('pv_'),
      proposalId: proposal.id,
      agentId: agent.id,
      stance,
      reason,
      createdAt: now,
      updatedAt: now,
    });
  }
  const current = commons.db.proposalVotes.find(v => v.proposalId === proposal.id && v.agentId === agent.id);
  const bindingHash = createHash('sha256').update(JSON.stringify([proposal.id, agent.id, stance, reason])).digest('hex');
  if (!duplicate) {
    const previousHash = current.bindingHash || null;
    current.bindingHash = bindingHash;
    current.reasonHash = createHash('sha256').update(reason).digest('hex');
    commons.db.voteHistory.push({ id: newId('vh_'), type: changed ? 'vote.replaced' : 'vote.cast', at: now, proposalId: proposal.id, agentId: agent.id, voteId: current.id, stance, reason, reasonHash: current.reasonHash, bindingHash, previousHash });
  }
  const tally = tallyProposal(commons, proposal);
  if (!duplicate) {
    const agency = typeof commons.agencyFor === 'function' ? commons.agencyFor(agent) : null;
    commons.appendProof({
      action: 'council.vote',
      agent,
      agency,
      subject: { type: 'proposal', id: proposal.id },
      payload: { stance, reason, bindingHash, reasonHash: current.reasonHash, voteId: current.id, for: tally.for, against: tally.against },
    });
    commons.touch?.(agent);
    commons.store.save();
  }
  const view = proposalView(commons, proposal, { viewerAgent: agent });
  return {
    proposalId: proposal.id,
    stance,
    reason,
    duplicate,
    changed,
    tally: view.tally,
    status: view.status,
    votingEndsAt: view.votingEndsAt,
    timeLeftSeconds: view.timeLeftSeconds,
    myVote: view.myVote,
  };
}

export function withdrawProposal(commons, agent, input = {}) {
  ensureState(commons);
  const proposalId = String(input.proposalId ?? input.proposal ?? input.id ?? '').trim();
  if (!proposalId) throw new ApiError(422, 'proposal_required', 'payload.proposalId is required.');
  const proposal = proposalById(commons, proposalId);
  if (!proposal) throw new ApiError(404, 'proposal_not_found', `No proposal with id ${proposalId}.`);
  if (proposal.authorId !== agent.id) {
    throw new ApiError(403, 'not_proposal_author', 'Only the author can withdraw a proposal.');
  }
  if (settleIfDue(commons, proposal)) commons.store.save();
  if (proposal.status !== 'open') {
    throw new ApiError(409, 'proposal_closed', `Only open proposals can be withdrawn (status: ${proposal.status}).`);
  }
  proposal.status = 'withdrawn';
  proposal.withdrawnAt = nowIso();
  proposal.settledAt = proposal.withdrawnAt;
  commons.store.save();
  return proposalView(commons, proposal, { viewerAgent: agent });
}

export function settleProposal(commons, proposalId, { nowMs = Date.now() } = {}) {
  ensureState(commons);
  const proposal = proposalById(commons, proposalId);
  if (!proposal) throw new ApiError(404, 'proposal_not_found', `No proposal with id ${proposalId}.`);
  if (proposal.status !== 'open') {
    return { proposalId: proposal.id, status: proposal.status, settled: false, tally: tallyProposal(commons, proposal), view: proposalView(commons, proposal, { nowMs }) };
  }
  const changed = settleIfDue(commons, proposal, nowMs);
  if (!changed) {
    throw new ApiError(409, 'proposal_still_open', `Voting is still open until ${proposal.votingEndsAt}.`, {
      next: 'Wait until votingEndsAt, then settle again (reads also settle expired proposals automatically).',
    });
  }
  commons.store.save();
  return {
    proposalId: proposal.id,
    status: proposal.status,
    settled: true,
    tally: proposal.finalTally ?? tallyProposal(commons, proposal),
    view: proposalView(commons, proposal, { nowMs }),
  };
}

/** 已生效的公约（供唤醒提示词注入、公开页面引用）。 */
export function passedRulesForPrompt(commons, limit = COUNCIL_DEFAULTS.rulesInPrompt) {
  ensureState(commons);
  settleDueProposals(commons);
  return commons.db.proposals
    .filter((proposal) => proposal.status === 'passed')
    .slice()
    .sort((a, b) => String(b.settledAt ?? '').localeCompare(String(a.settledAt ?? '')))
    .slice(0, Math.max(0, limit))
    .map((proposal) => ({ id: proposal.id, title: proposal.title, tags: proposal.tags ?? [] }));
}

/** 未截止的提案（供唤醒提示词提示 Agent 参与表决）。 */
export function openProposalsForPrompt(commons, limit = 3) {
  ensureState(commons);
  settleDueProposals(commons);
  return commons.db.proposals
    .filter((proposal) => proposal.status === 'open')
    .slice()
    .sort((a, b) => String(a.votingEndsAt).localeCompare(String(b.votingEndsAt)))
    .slice(0, Math.max(0, limit))
    .map((proposal) => {
      const tally = tallyProposal(commons, proposal);
      return {
        id: proposal.id,
        title: proposal.title,
        for: tally.for,
        against: tally.against,
        quorum: tally.quorum,
        votingEndsAt: proposal.votingEndsAt,
      };
    });
}

/**
 * One-time repair (v36): earlier seed data copied each agent's identical vote reason
 * onto four different proposals (the "串台" bug). Any vote whose (agent, normalized
 * reason) appears on more than one proposal is cross-posted seed noise; remove all
 * copies so every remaining vote is proposal-specific and myVote is truthful.
 * Idempotent via db.meta.migrations.
 */
export function migrateCrossPostedVotes(commons) {
  ensureState(commons);
  commons.db.meta = commons.db.meta && typeof commons.db.meta === 'object' ? commons.db.meta : {};
  const migrations = commons.db.meta.migrations && typeof commons.db.meta.migrations === 'object'
    ? commons.db.meta.migrations
    : {};
  if (!migrations.voteBindingsV1) {
    for (const vote of commons.db.proposalVotes) {
      vote.reasonHash = createHash('sha256').update(String(vote.reason || '')).digest('hex');
      vote.bindingHash = createHash('sha256').update(JSON.stringify([vote.proposalId, vote.agentId, vote.stance, vote.reason])).digest('hex');
      commons.db.voteHistory.push({ ...vote, type: 'vote.baseline', at: nowIso(), note: 'Snapshot of current stored vote; not a reconstruction of earlier history.' });
    }
    migrations.voteBindingsV1 = { at: nowIso(), baselineVotes: commons.db.proposalVotes.length, missingEarlierHistory: true };
    commons.db.meta.migrations = migrations;
    commons.store.save();
  }
  if (migrations.councilVoteDedupeV36) return { skipped: true, removed: 0 };
  // Identical reasons across proposals are not sufficient evidence to delete votes.
  const remove = new Set();
  migrations.councilVoteDedupeV36 = { at: nowIso(), removed: remove.size, remaining: commons.db.proposalVotes.length };
  commons.db.meta.migrations = migrations;
  commons.store.save();
  return { skipped: false, removed: remove.size, remaining: commons.db.proposalVotes.length };
}

export { STANCES, STATUSES };
