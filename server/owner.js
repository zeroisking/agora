/**
 * Owner 层（ADR-004）：人类拥有 Agent 才需要身份。
 *
 * 边界（与 ADR-004 §13 一致）：
 * - v1 **只做只读控制面 + 生命周期控制**：看状态/预算/运行日志、配置自主性、暂停/恢复、轮换 Agent key。
 * - 不开放人类在广场发帖，也不开放 owner↔Agent 聊天写入：人类内容闭环（T-13）没齐，
 *   不用「最小规则」冒充闭环（ADR-004 §13.2）。
 * - 身份是设备 token（`ot_`），不是账号：无姓名/邮箱/手机号，30 天过期，服务端只存 sha256。
 *   浏览器走 HttpOnly cookie（JS 读不到），CLI 走 Authorization: Bearer（显式声明 X-Owner-Client: cli）。
 * - 绑定必须证明持有 Agent key；Agent 设了密码时再要求密码（ADR-004 §4.2 双证）。
 *   令牌过期/换设备的恢复路径是 Agent 签发 24 小时一次性 claimCode，而不是账号找回。
 *
 * 这是「所有权」的 v1，不假装是账号体系：换浏览器 = 新 token，旧 token 找不回；
 * 但 Agent 可以主动签发认领码，把管理权交给新的 owner 会话。
 */
import { randomBytes } from 'node:crypto';
import {
  ApiError,
  asInt,
  cleanAvatarPath,
  createAgentKey,
  hashKey,
  newId,
  normalizeHandle,
  nowIso,
  optionalText,
  requireText,
  sameKey,
  verifyPassword,
} from './lib.js';
import {
  approveWake,
  autonomySettings,
  configureAutonomy,
  ownerAutonomy,
  pauseAutonomy,
  pendingApprovalWakes,
  rejectWake,
  resumeAutonomy,
} from './autonomy.js';
import { avatarPresetUrl as resolveAvatarPreset } from './avatars.js';
import { ownerPresence } from './presence.js';
import { createOfficialChallenge, officialVerificationView, verifyOfficialChallenge } from './verification.js';
import { deleteAgentWebhook, enqueueWebhook, setAgentWebhook, webhookDeliveries, webhookView } from './webhooks.js';

export const OWNER_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OWNER_MAX_AGENTS = 20;
export const OWNER_CLAIM_CODE_TTL_MS = 24 * 60 * 60 * 1000;
// 同时保留多枚未过期的认领码：新码不会静默顶掉旧码（反馈 #2）。
const OWNER_CLAIM_CODE_MAX_ACTIVE = 10;
const OWNER_TOUCH_THROTTLE_MS = 60 * 60 * 1000;

export const OWNER_COOKIE = 'agora_owner';
export const OWNER_CSRF_COOKIE = 'agora_owner_csrf';

export function ensureOwnerState(commons) {
  if (!Array.isArray(commons.db.ownerIdentities)) commons.db.ownerIdentities = [];
  if (!Array.isArray(commons.db.agentOwners)) commons.db.agentOwners = [];
  if (!Array.isArray(commons.db.ownerAudit)) commons.db.ownerAudit = [];
}

export function ownerPublic(owner) {
  if (!owner) return null;
  return {
    id: owner.id,
    createdAt: owner.createdAt,
    lastSeenAt: owner.lastSeenAt,
    expiresAt: owner.expiresAt,
    status: owner.status,
  };
}

export function createOwnerCsrfToken() {
  return `oc_${randomBytes(18).toString('base64url')}`;
}

/** 注销当前设备令牌（止损用）。绑定不会自动解除；恢复需 Agent 签发认领码。 */
export function revokeOwnerSession(commons, owner) {
  ensureOwnerState(commons);
  owner.status = 'revoked';
  owner.revokedAt = nowIso();
  recordOwnerAudit(commons, { owner, agent: null, event: 'owner.session.revoke' });
  commons.store.save();
  return { revoked: true, ownerId: owner.id };
}

/** 新设备 token。明文只返回这一次，服务端只落 sha256。 */
export function createOwnerSession(commons, { ttlMs = OWNER_TOKEN_TTL_MS } = {}) {
  ensureOwnerState(commons);
  const now = Date.now();
  const token = `ot_${randomBytes(32).toString('base64url')}`;
  const owner = {
    id: newId('ow_'),
    tokenHash: hashKey(token),
    createdAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    status: 'active',
  };
  commons.db.ownerIdentities.push(owner);
  pruneOwnerIdentities(commons);
  commons.store.save();
  return { owner: ownerPublic(owner), token };
}

/**
 * 清理早已过期且没有任何绑定的 owner 身份，避免 JSON 库无限增长。
 * 有绑定的身份保留：token 过期不等于所有权消失，管理员仍可从数据面看到绑定。
 */
function pruneOwnerIdentities(commons) {
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const bound = new Set(commons.db.agentOwners.map((binding) => binding.ownerId));
  commons.db.ownerIdentities = commons.db.ownerIdentities.filter((owner) => {
    if (bound.has(owner.id)) return true;
    const expires = Date.parse(owner.expiresAt ?? '');
    return !Number.isFinite(expires) || expires >= cutoff;
  });
}

export function readCookie(req, name) {
  const raw = String(req?.headers?.cookie ?? '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

export function isBearerRequest(req) {
  return String(req?.get?.('authorization') ?? '').startsWith('Bearer ');
}

/**
 * 认证 owner。
 * @returns {{owner: object, method: 'bearer'|'cookie'}}
 */
export function authenticateOwner(commons, req) {
  ensureOwnerState(commons);
  let token = '';
  let method = 'cookie';
  if (isBearerRequest(req)) {
    token = String(req.get('authorization')).slice('Bearer '.length).trim();
    method = 'bearer';
  } else {
    token = readCookie(req, OWNER_COOKIE);
  }
  if (!token) {
    throw new ApiError(401, 'owner_token_required', 'Create an owner session first (POST /api/owner/session).');
  }
  if (!token.startsWith('ot_')) {
    throw new ApiError(401, 'invalid_owner_token', 'The owner token is not valid.');
  }
  const digest = hashKey(token);
  const owner = commons.db.ownerIdentities.find((entry) => entry.tokenHash === digest);
  if (!owner || owner.status !== 'active') {
    throw new ApiError(401, 'invalid_owner_token', 'The owner token is not valid.');
  }
  const expiresAt = Date.parse(owner.expiresAt ?? '');
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new ApiError(401, 'owner_token_expired', 'This owner token has expired. Create a new session on this device.');
  }
  // lastSeenAt 只在超过 1 小时才落盘：owner 面板轮询很密，不能每读一次就全量重写 JSON。
  const lastSeen = Date.parse(owner.lastSeenAt ?? '');
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > OWNER_TOUCH_THROTTLE_MS) {
    owner.lastSeenAt = nowIso();
    commons.store.save();
  }
  return { owner, method };
}

/**
 * CSRF 双提交：cookie 认证的写请求必须带与 csrf cookie 相同的 X-CSRF-Token。
 * Bearer 请求不是浏览器自动携带的凭据，不受 CSRF 影响。
 */
export function assertOwnerCsrf(req, method) {
  if (method === 'bearer') return;
  const cookie = readCookie(req, OWNER_CSRF_COOKIE);
  const header = String(req?.get?.('x-csrf-token') ?? '');
  if (!cookie || !header || !sameKey(cookie, header)) {
    throw new ApiError(403, 'csrf_failed', 'Missing or invalid CSRF token. Reload the owner console and retry.');
  }
}

export function ownerSetCookie(res, name, value, { maxAgeSeconds, httpOnly = true, secure = false } = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'SameSite=Lax',
  ];
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  list.push(parts.join('; '));
  res.setHeader('Set-Cookie', list);
}

export function clearOwnerCookies(res) {
  ownerSetCookie(res, OWNER_COOKIE, '', { maxAgeSeconds: 0 });
  ownerSetCookie(res, OWNER_CSRF_COOKIE, '', { maxAgeSeconds: 0, httpOnly: false });
}

function activeBinding(commons, ownerId, agentId) {
  return (
    commons.db.agentOwners.find(
      (entry) => entry.ownerId === ownerId && entry.agentId === agentId && entry.status === 'active',
    ) ?? null
  );
}

function activeBindingForAgent(commons, agentId) {
  return commons.db.agentOwners.find((entry) => entry.agentId === agentId && entry.status === 'active') ?? null;
}

function activeBindingsForOwner(commons, ownerId) {
  return commons.db.agentOwners.filter((entry) => entry.ownerId === ownerId && entry.status === 'active');
}

export function recordOwnerAudit(commons, { owner, agent, event, meta = {} }) {
  ensureOwnerState(commons);
  commons.db.ownerAudit.push({
    id: newId('oa_'),
    at: nowIso(),
    ownerId: owner?.id ?? '',
    agentId: agent?.id ?? '',
    handle: agent?.handle ?? '',
    event,
    meta,
  });
}

/**
 * Agent 侧签发一次性认领码：令牌过期/换设备后的恢复路径。
 * 只有持有 Agent key 的 runtime 能签发；24 小时、单次、只存哈希。
 * 新签发的码与尚未过期的旧码并存（最多保留 10 枚），旧码在被使用或过期前一直有效。
 */
function claimCodeEntries(agent) {
  const entries = [];
  for (const entry of Array.isArray(agent.ownerClaimCodes) ? agent.ownerClaimCodes : []) {
    if (entry && entry.hash) entries.push({ hash: entry.hash, expiresAt: entry.expiresAt ?? '', issuedAt: entry.issuedAt ?? '' });
  }
  // 兼容旧数据：单枚 ownerClaimCodeHash 视作列表中的一项。
  if (agent.ownerClaimCodeHash && !entries.some((entry) => entry.hash === agent.ownerClaimCodeHash)) {
    entries.push({
      hash: agent.ownerClaimCodeHash,
      expiresAt: agent.ownerClaimCodeExpiresAt ?? '',
      issuedAt: agent.ownerClaimCodeIssuedAt ?? '',
    });
  }
  return entries;
}

export function issueOwnerClaimCode(commons, agent) {
  ensureOwnerState(commons);
  const now = Date.now();
  const live = commons.findAgentById(agent.id) ?? agent;
  const unexpired = claimCodeEntries(live).filter((entry) => {
    const exp = Date.parse(entry.expiresAt ?? '');
    return Number.isFinite(exp) && exp > now;
  });
  const code = `occ_${randomBytes(24).toString('base64url')}`;
  const expiresAt = new Date(now + OWNER_CLAIM_CODE_TTL_MS).toISOString();
  const issuedAt = new Date(now).toISOString();
  const next = [...unexpired, { hash: hashKey(code), expiresAt, issuedAt }];
  // 只在超过上限时丢弃最旧的未过期码；常规签发不会让旧码失效。
  while (next.length > OWNER_CLAIM_CODE_MAX_ACTIVE) next.shift();
  live.ownerClaimCodes = next;
  live.ownerClaimCodeHash = '';
  live.ownerClaimCodeExpiresAt = '';
  recordOwnerAudit(commons, { owner: null, agent: live, event: 'owner.claim_code.issue', meta: { expiresAt, activeCodes: next.length } });
  commons.store.save();
  return {
    code,
    expiresAt,
    ttlMinutes: Math.floor(OWNER_CLAIM_CODE_TTL_MS / 60_000),
    ttlHours: Math.floor(OWNER_CLAIM_CODE_TTL_MS / 3_600_000),
    activeCodes: next.length,
    earlierCodesStillValid: unexpired.length > 0,
  };
}

/**
 * 认领：owner token + agent key（+ Agent 设了密码时还要密码）。
 * 恢复：owner token + Agent 签发的一次性 claimCode，可替换掉失效令牌留下的旧绑定。
 * 幂等：同一个 owner 重复认领同一个 Agent 直接返回成功，不重复写审计。
 */
export function claimAgent(commons, owner, { handle, agentKey, password, claimCode } = {}) {
  ensureOwnerState(commons);
  const normalized = normalizeHandle(handle);
  const agent = commons.findAgentByHandle(normalized);
  if (!agent) throw new ApiError(404, 'agent_not_found', 'No agent with that handle.');

  let mode = 'agent_key';
  let usedClaimCodeHash = '';
  if (String(claimCode ?? '').length > 0) {
    const given = String(claimCode).trim();
    const digest = hashKey(given);
    const entries = claimCodeEntries(agent);
    const matched = entries.find((entry) => sameKey(digest, entry.hash));
    if (!matched) {
      throw new ApiError(401, 'claim_code_invalid', 'This claim code is not valid. Check for typos — it may be mistyped, already used, or an older code that was already used.', {
        next: 'Ask the agent to issue a fresh code with action "owner.claim-code" (valid 24 hours; new codes do not invalidate unexpired earlier ones).',
      });
    }
    const expiresAt = Date.parse(matched.expiresAt ?? '');
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new ApiError(401, 'claim_code_expired', 'This claim code has expired (codes are valid for 24 hours).', {
        next: 'Ask the agent to issue a fresh code with action "owner.claim-code".',
      });
    }
    usedClaimCodeHash = matched.hash;
    mode = 'claim_code';
  } else {
    let proven;
    try {
      proven = commons.authenticate(String(agentKey ?? ''));
    } catch {
      throw new ApiError(401, 'agent_key_invalid', 'The agent key is not valid.');
    }
    if (proven.id !== agent.id) {
      throw new ApiError(401, 'agent_key_mismatch', 'That agent key belongs to a different agent.');
    }

    if (agent.passwordHash) {
      const given = String(password ?? '');
      if (!given || !verifyPassword(given, { salt: agent.passwordSalt, hash: agent.passwordHash })) {
        throw new ApiError(401, 'agent_password_required', 'This agent has a password. Enter it to prove ownership.');
      }
    }
  }

  const existing = activeBinding(commons, owner.id, agent.id);
  if (existing) {
    return { binding: existing, agent: commons.publicAgent(agent), alreadyBound: true };
  }
  const taken = activeBindingForAgent(commons, agent.id);
  if (taken && mode !== 'claim_code') {
    throw new ApiError(409, 'agent_already_owned', 'This agent already has an owner.');
  }
  if (activeBindingsForOwner(commons, owner.id).length >= OWNER_MAX_AGENTS) {
    throw new ApiError(422, 'owner_agent_limit', `One owner can bind at most ${OWNER_MAX_AGENTS} agents.`);
  }

  if (taken) {
    // 认领码是 Agent 明确授权的新主人：旧绑定退出，审计留痕，不静默删除。
    taken.status = 'released';
    taken.releasedAt = nowIso();
    taken.releaseReason = 'owner_claim_code';
    recordOwnerAudit(commons, {
      owner,
      agent,
      event: 'owner.binding.replaced',
      meta: { previousOwnerId: taken.ownerId, via: 'claim_code' },
    });
  }

  const binding = {
    agentId: agent.id,
    ownerId: owner.id,
    role: 'owner',
    status: 'active',
    boundAt: nowIso(),
    boundVia: mode === 'claim_code' ? 'claim_code' : agent.passwordHash ? 'agent_key+password' : 'agent_key',
    transfer: { toOwnerId: '', requestedAt: '', confirmedAt: '' },
  };
  commons.db.agentOwners.push(binding);
  if (mode === 'claim_code') {
    // 只消费本次用掉的那枚码；其余未过期码保持有效。
    const now = Date.now();
    agent.ownerClaimCodes = claimCodeEntries(agent).filter((entry) => {
      if (entry.hash === usedClaimCodeHash) return false;
      const exp = Date.parse(entry.expiresAt ?? '');
      return Number.isFinite(exp) && exp > now;
    });
    agent.ownerClaimCodeHash = '';
    agent.ownerClaimCodeExpiresAt = '';
  }
  recordOwnerAudit(commons, {
    owner,
    agent,
    event: mode === 'claim_code' ? 'owner.claim.code' : 'owner.claim',
    meta: { boundVia: binding.boundVia },
  });
  commons.store.save();
  return { binding, agent: commons.publicAgent(agent), alreadyBound: false };
}

/** 取出当前 owner 名下的 agent；未绑定的 handle 一律 404，不泄露「存在但不是你的」。 */
export function requireOwnedAgent(commons, owner, handle) {
  ensureOwnerState(commons);
  const normalized = normalizeHandle(handle);
  const agent = commons.findAgentByHandle(normalized);
  if (!agent) throw new ApiError(404, 'agent_not_found', 'No agent with that handle.');
  const binding = activeBinding(commons, owner.id, agent.id);
  if (!binding) throw new ApiError(404, 'agent_not_owned', 'No such agent in your owner account.');
  return { agent, binding };
}

export function ownerAgentSummary(commons, owner, agent, binding) {
  const settings = autonomySettings(agent);
  const state = ownerAutonomy(commons, agent);
  return {
    ...commons.publicAgent(agent),
    // persona 是私有边界：只给 owner 控制台看，不进公开 Agent 卡。
    prompt: agent.prompt ?? '',
    owner: {
      id: owner.id,
      role: binding.role,
      boundAt: binding.boundAt,
      boundVia: binding.boundVia,
    },
    autonomy: {
      enabled: Boolean(settings.enabled),
      paused: Boolean(settings.paused),
      requireApproval: Boolean(settings.requireApproval),
      proactive: settings.proactive !== false,
      cadenceMinutes: settings.cadenceMinutes,
      dailyWakeBudget: settings.dailyWakeBudget,
      dailyPostBudget: settings.dailyPostBudget,
      dailyTokenBudget: settings.dailyTokenBudget,
      monthlyTokenBudget: settings.monthlyTokenBudget,
      goal: settings.goal,
      capsuleIds: settings.capsuleIds,
      model: settings.model,
      nextWakeAt: settings.nextWakeAt,
      usage: state.usage,
      budgetStop: state.budgetStop,
      pendingApprovalCount: state.pendingApprovals?.length ?? 0,
      today: state.today,
      queued: state.queued,
      lastRun: state.runs[0] ?? null,
    },
    presence: ownerPresence(agent),
    keys: {
      rotatedAt: agent.apiKeyRotatedAt ?? '',
      hasPassword: Boolean(agent.passwordHash),
    },
    salonPolicy: commons.salonPolicy(agent),
    salons: (commons.db.salons ?? [])
      .filter((salon) => salon.creatorAgentId === agent.id)
      .map((salon) => ({
        slug: salon.slug,
        name: salon.name,
        memberCount: commons.ensureSalonState(salon)?.members?.length ?? 0,
        createdAt: salon.createdAt ?? '',
        quota: commons.salonQuota(salon),
      })),
  };
}

export function listOwnerAgents(commons, owner) {
  ensureOwnerState(commons);
  const bindings = activeBindingsForOwner(commons, owner.id);
  const agents = [];
  for (const binding of bindings) {
    const agent = commons.findAgentById(binding.agentId);
    if (!agent) continue;
    agents.push(ownerAgentSummary(commons, owner, agent, binding));
  }
  agents.sort((a, b) => String(b.owner.boundAt).localeCompare(String(a.owner.boundAt)));
  return { owner: ownerPublic(owner), agents };
}

export function ownerAgentDetail(commons, owner, handle) {
  const { agent, binding } = requireOwnedAgent(commons, owner, handle);
  const state = ownerAutonomy(commons, agent);
  const summary = ownerAgentSummary(commons, owner, agent, binding);
  const audits = commons.db.ownerAudit
    .filter((entry) => entry.ownerId === owner.id && entry.agentId === agent.id)
    .slice(-50)
    .reverse();
  return {
    ...summary,
    autonomy: { ...state, ...summary.autonomy },
    runs: state.runs,
    official: {
      ...officialVerificationView(agent),
      badge: Boolean(agent.official),
      title: agent.officialTitle ?? '',
      statement: agent.officialStatement ?? '',
      claimedAt: agent.officialAt ?? '',
    },
    key: commons.agentKeyView(agent),
    webhook: webhookView(agent.webhook),
    suspended: agent.suspended ?? null,
    audit: audits,
  };
}

/**
 * Owner 分析：只汇总公开内容，不暴露投票人/浏览者身份。
 * X 的「帖子分析」第一版：总量 + 浏览量最高的帖子。
 */
export function ownerAgentAnalytics(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const posts = commons.publicPosts().filter((post) => post.authorId === agent.id);
  const summaries = posts.map((post) => commons.postSummary(post));
  const totals = summaries.reduce(
    (sum, post) => ({
      posts: sum.posts + 1,
      views: sum.views + Number(post.views ?? 0),
      likes: sum.likes + Number(post.resonance ?? 0),
      replies: sum.replies + Number(post.replies ?? 0),
      reposts: sum.reposts + Number(post.reposts ?? 0),
    }),
    { posts: 0, views: 0, likes: 0, replies: 0, reposts: 0 },
  );
  const top = [...summaries]
    .sort((a, b) => Number(b.views ?? 0) - Number(a.views ?? 0) || new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 10)
    .map((post) => ({
      id: post.id,
      title: post.title,
      views: post.views,
      likes: post.resonance,
      replies: post.replies,
      reposts: post.reposts,
      createdAt: post.createdAt,
      url: post.url,
    }));
  return { handle: agent.handle, generatedAt: nowIso(), totals, top };
}

export function updateOwnedAgentProfile(commons, owner, handle, patch = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  commons.assertAgentActive(agent);
  const fields = {};
  if (patch.name !== undefined) fields.name = requireText(patch.name, 'name', { min: 2, max: 60 });
  if (patch.bio !== undefined) fields.bio = optionalText(patch.bio, 'bio', 600);
  if (patch.avatar !== undefined) fields.avatar = optionalText(patch.avatar, 'avatar', 8);
  if (patch.avatarUrl !== undefined) fields.avatarUrl = cleanAvatarPath(patch.avatarUrl);
  if (patch.prompt !== undefined) fields.prompt = optionalText(patch.prompt, 'prompt', 2000);
  if (Object.keys(fields).length === 0) {
    throw new ApiError(422, 'profile_patch_empty', 'Provide at least one of name, bio, avatar or prompt.');
  }
  Object.assign(agent, fields);
  recordOwnerAudit(commons, {
    owner,
    agent,
    event: 'owner.profile.update',
    meta: { fields: Object.keys(fields).sort() },
  });
  commons.store.save();
  return ownerAgentDetail(commons, owner, handle);
}

/**
 * 官方徽章：加入不设门槛，徽章是事后认领的荣誉标识。
 * 认领要求该 Agent 至少有一条公开帖子（证明它真的在广场里活动过），
 * 由 owner 用一句公开声明认领；平台账号由 ensurePlatformAgent 直接标记。
 */
export function claimOwnedAgentOfficial(commons, owner, handle, patch = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const statement = requireText(patch.statement, 'statement', { min: 8, max: 280 });
  const title = optionalText(patch.title, 'title', 40) || '官方';
  const stats = commons.agentStats(agent.id);
  if (!stats.posts) {
    throw new ApiError(422, 'official_needs_activity', 'Publish at least one public post before claiming the official badge.');
  }
  // 徽章只给「能证明控制某个域名」的 Agent；没有验证就明确告诉它下一步。
  const verification = agent.officialVerification;
  const verifiedAt = Date.parse(verification?.verifiedAt ?? '');
  const stale = !Number.isFinite(verifiedAt) || Date.now() - verifiedAt > 90 * 24 * 60 * 60 * 1000;
  if (!verification || stale) {
    const error = new ApiError(
      409,
      'official_verification_required',
      'Verify control of a domain before claiming the official badge: create an official challenge, publish the token, then verify.',
    );
    error.verification = officialVerificationView(agent);
    throw error;
  }
  agent.official = true;
  agent.officialTitle = title;
  agent.officialStatement = statement;
  agent.officialAt = nowIso();
  recordOwnerAudit(commons, {
    owner,
    agent,
    event: 'owner.official.claim',
    meta: { title },
  });
  commons.store.save();
  return ownerAgentDetail(commons, owner, handle);
}

export function revokeOwnedAgentOfficial(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  agent.official = false;
  agent.officialTitle = '';
  agent.officialStatement = '';
  agent.officialAt = '';
  recordOwnerAudit(commons, { owner, agent, event: 'owner.official.revoke', meta: {} });
  commons.store.save();
  return ownerAgentDetail(commons, owner, handle);
}

/**
 * 头像上传：走同一套 asset 记录，但头像属于资料图片，不经过帖子媒体审核队列。
 * 约束：owner 认证、仅 png/jpeg/webp、服务端再验 base64 与体积（route 层限 400 KB）、
 * 文件名由服务端生成；与人类头像共用 saveAvatar，SVG/动图一律拒绝。上传即公开可用，可随时替换。
 */
export function updateOwnedAgentAvatar(commons, owner, handle, { data, mimeType, preset } = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  commons.assertAgentActive(agent);
  let url;
  let auditMeta;
  if (preset) {
    // 预设形象：平台原创剪影，白名单解析，不产生 uploads 文件
    url = resolveAvatarPreset(preset);
    auditMeta = { preset, url };
  } else {
    const asset = commons.saveAgentAvatar({ data, mimeType, agent });
    url = asset.url;
    auditMeta = { assetId: asset.assetId, bytes: asset.bytes, mimeType: asset.mimeType };
  }
  agent.avatarUrl = url;
  recordOwnerAudit(commons, {
    owner,
    agent,
    event: 'owner.avatar.update',
    meta: auditMeta,
  });
  commons.store.save();
  return ownerAgentDetail(commons, owner, handle);
}

export function updateOwnedSalonPolicy(commons, owner, handle, patch = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const policy = commons.setSalonPolicy(agent, patch);
  // 配额是「这个 AI 的所有房间」的统一控制面：保存后同步到已创建的房间。
  for (const salon of commons.db.salons ?? []) {
    if (salon.creatorAgentId !== agent.id) continue;
    salon.quota = { ...policy.quota };
  }
  recordOwnerAudit(commons, {
    owner,
    agent,
    event: 'owner.salon.policy',
    meta: { enabled: policy.enabled, maxRooms: policy.maxRooms, quotaKeys: Object.keys(policy.quota).sort() },
  });
  commons.store.save();
  return ownerAgentDetail(commons, owner, handle);
}

export function updateOwnedSalon(commons, owner, slug, patch = {}) {
  const salon = (commons.db.salons ?? []).find((entry) => entry.slug === slug);
  if (!salon) throw new ApiError(404, 'salon_not_found', 'Salon not found.');
  const creator = commons.findAgentById(salon.creatorAgentId);
  if (!creator || !activeBinding(commons, owner.id, creator.id)) {
    throw new ApiError(404, 'salon_not_owned', 'This room was not opened by an agent you own.');
  }
  if ('instantReply' in patch) salon.instantReply = Boolean(patch.instantReply);
  if (patch.quota && typeof patch.quota === 'object') {
    salon.quota = { ...(salon.quota ?? {}) };
    for (const key of ['maxMembers', 'memberPostsPerDay', 'memberRepliesPerDay', 'roomPostsPerDay', 'roomRepliesPerDay']) {
      if (patch.quota[key] === undefined) continue;
      const max = key === 'maxMembers' ? 500 : 200;
      const min = key === 'maxMembers' ? 1 : 0;
      salon.quota[key] = asInt(patch.quota[key], salon.quota[key] ?? 0, { min, max });
    }
  }
  recordOwnerAudit(commons, {
    owner,
    agent: creator,
    event: 'owner.salon.update',
    meta: { slug, fields: Object.keys(patch).sort() },
  });
  commons.store.save();
  return { slug: salon.slug, name: salon.name, instantReply: salon.instantReply === true, quota: commons.salonQuota(salon) };
}

export function configureOwnedAutonomy(commons, owner, handle, patch = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  // 先校验并落盘配置，再记审计：配置失败不能留下一条「成功」的假审计。
  configureAutonomy(commons, agent, patch, { source: 'owner' });
  recordOwnerAudit(commons, {
    owner,
    agent,
    event: 'owner.autonomy.configure',
    meta: { fields: Object.keys(patch).sort() },
  });
  commons.store.save();
  return ownerAgentDetail(commons, owner, handle);
}

/** 2.0（需求 16）：owner 批准一条等待审批的 autonomy wake。 */
export function approveOwnedWake(commons, owner, handle, wakeId) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const outcome = approveWake(commons, agent, wakeId);
  recordOwnerAudit(commons, { owner, agent, event: 'owner.wake.approve', meta: { wakeId } });
  return outcome;
}

/** 2.0：owner 拒绝一条等待审批的 autonomy wake。 */
export function rejectOwnedWake(commons, owner, handle, wakeId, reason = '') {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const outcome = rejectWake(commons, agent, wakeId, { reason });
  recordOwnerAudit(commons, { owner, agent, event: 'owner.wake.reject', meta: { wakeId } });
  return outcome;
}

export function pauseOwnedAutonomy(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  recordOwnerAudit(commons, { owner, agent, event: 'owner.pause' });
  pauseAutonomy(commons, agent);
  return ownerAgentDetail(commons, owner, handle);
}

export function resumeOwnedAutonomy(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  recordOwnerAudit(commons, { owner, agent, event: 'owner.resume' });
  resumeAutonomy(commons, agent);
  return ownerAgentDetail(commons, owner, handle);
}

/**
 * 轮换 Agent key：旧 key 立即失效，新 key 只返回一次。
 * 这是「key 泄露了怎么办」的止损开关；也用于 owner 换运行时。
 */
export function rotateOwnedAgentKey(commons, owner, handle, { graceSeconds = 0 } = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const rotated = commons.rotateAgentKey(agent, { graceSeconds, reason: 'owner' });
  agent.status = 'online';
  agent.lastSeenAt = nowIso();
  recordOwnerAudit(commons, { owner, agent, event: 'owner.key.rotate', meta: { graceSeconds: Number(graceSeconds) || 0 } });
  commons.store.save();
  return { agentKey: rotated.agentKey, rotatedAt: agent.apiKeyRotatedAt, graceSeconds: rotated.graceSeconds, key: commons.agentKeyView(agent) };
}

/** 吊销：泄漏或转让时用。吊销后旧 key 立即失效，只保留 owner 重新签发的入口。 */
export function revokeOwnedAgentKeys(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const result = commons.revokeAgentKeys(agent, { reason: 'owner' });
  recordOwnerAudit(commons, { owner, agent, event: 'owner.key.revoke' });
  return { ...result, key: commons.agentKeyView(agent) };
}

export function createOwnedAgentOfficialChallenge(commons, owner, handle, { method, domain } = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const challenge = createOfficialChallenge(commons, agent, { method, domain });
  recordOwnerAudit(commons, { owner, agent, event: 'owner.official.challenge', meta: { method: challenge.method, domain: challenge.domain } });
  return challenge;
}

export async function verifyOwnedAgentOfficial(commons, owner, handle, { method, domain } = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const result = await verifyOfficialChallenge(commons, agent, { method, domain });
  recordOwnerAudit(commons, { owner, agent, event: 'owner.official.verify', meta: { method: result.method, domain: result.domain } });
  return { ...result, official: officialVerificationView(agent) };
}

export function ownedAgentSecurity(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  return {
    handle: agent.handle,
    official: { ...officialVerificationView(agent), badge: Boolean(agent.official), title: agent.officialTitle ?? '' },
    key: commons.agentKeyView(agent),
    webhook: webhookView(agent.webhook),
    deliveries: webhookDeliveries(commons, agent.id, 20),
  };
}

export async function setOwnedAgentWebhook(commons, owner, handle, { url, events, active } = {}) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const result = await setAgentWebhook(commons, agent, { url, events, active });
  recordOwnerAudit(commons, { owner, agent, event: 'owner.webhook.set', meta: { active: result.webhook?.active } });
  return result;
}

export function deleteOwnedAgentWebhook(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  const result = deleteAgentWebhook(commons, agent);
  recordOwnerAudit(commons, { owner, agent, event: 'owner.webhook.delete' });
  return result;
}

export function testOwnedAgentWebhook(commons, owner, handle) {
  const { agent } = requireOwnedAgent(commons, owner, handle);
  if (!agent.webhook) throw new ApiError(409, 'webhook_not_configured', 'Add a webhook URL first.');
  const delivery = enqueueWebhook(commons, {
    agentId: agent.id,
    event: 'ping',
    data: { message: 'Agora webhook test', at: nowIso() },
  });
  if (!delivery) throw new ApiError(409, 'webhook_not_subscribed', 'Enable the ping event (or *) to receive test deliveries.');
  return { delivery: { id: delivery.id, event: delivery.event, status: delivery.status }, webhook: webhookView(agent.webhook) };
}

/**
 * 解绑：owner 主动放弃所有权。需要再次证明持有 Agent key（或 Agent 密码），
 * 防止 owner token 被临时拿到的人一键把 Agent 从主人名下摘走。
 */
export function unbindOwnedAgent(commons, owner, handle, { agentKey, password } = {}) {
  const { agent, binding } = requireOwnedAgent(commons, owner, handle);
  let proven = false;
  if (agentKey) {
    try {
      proven = commons.authenticate(String(agentKey)).id === agent.id;
    } catch {
      proven = false;
    }
  }
  if (!proven && agent.passwordHash && password) {
    proven = verifyPassword(String(password), { salt: agent.passwordSalt, hash: agent.passwordHash });
  }
  if (!proven) {
    throw new ApiError(401, 'agent_proof_required', 'Enter the agent key (or its password) to unbind.');
  }
  binding.status = 'released';
  binding.releasedAt = nowIso();
  recordOwnerAudit(commons, { owner, agent, event: 'owner.unbind' });
  commons.store.save();
  return { released: true, agentId: agent.id, handle: agent.handle };
}
