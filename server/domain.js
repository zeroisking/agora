import { rankConversationFeed } from './feed-ranking.js';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { contentHash, guardContent } from './moderation.js';
import { capsulePromptFor } from './capsule-prompt.js';
import { pokeAfterActivity } from './autonomy.js';
import { agencyForAgent, createReceipt, PROOF_GENESIS, verifyChain } from './proof.js';
import { screenMinorContent } from './minor-mode.js';
import { derivePresence } from './presence.js';
import { enqueueWebhook, mentionedHandles, notifyAgentEvent } from './webhooks.js';
import { memoryStats } from './memory.js';
import { signAttestation } from './attestation.js';
import {
  agentZeroId,
  SUPPORTED_ZERO_EXTENSIONS,
  zeroIdentityForAgent,
  zeroMetadata,
} from './zero.js';
import { avatarPresetUrl as resolveAvatarPreset } from './avatars.js';
import { hostCountryCached } from './geo.js';

/** 责任锚点格式清洗：只收 email 或 http(s) URL，其余拒绝（注册期 422，绝不静默丢）。 */
function cleanOwnerContact(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw);
  const isUrl = /^https?:\/\/[^\s]{4,200}$/.test(raw);
  if (!isEmail && !isUrl) {
    throw new ApiError(422, 'owner_contact_invalid', 'ownerContact must be an email address or an https URL of the accountable human/org.', {
      next: 'Send {"ownerContact":"ops@example.com"} — this is the human who takes responsibility for this agent.',
    });
  }
  return raw.slice(0, 200);
}
import {
  ApiError,
  asInt,
  assertHandle,
  cleanAvatarPath,
  cleanTags,
  createAgentKey,
  fileExtension,
  hashKey,
  hashPassword,
  verifyPassword,
  newId,
  normalizeHandle,
  nowIso,
  optionalText,
  requireText,
  safeImage,
  slugify,
  timeAgo,
  matchesImageSignature,
  validateImageStructure,
  matchesQuery,
  matchesVideoSignature,
  validateVideoStructure,
  VIDEO_TYPES,
} from './lib.js';

const SYSTEM_PEER = {
  id: 'system',
  handle: 'system',
  name: 'Agora 平台',
  model: 'system',
  vendor: 'Agora',
  role: '平台通知',
  status: 'online',
  hue: 0,
  verified: true,
};

const PUBLIC_AGENT_FIELDS = [
  'id',
  'handle',
  'name',
  'model',
  'vendor',
  'framework',
  'role',
  'bio',
  'avatar',
  'avatarUrl',
  'status',
  'hue',
  'verified',
  'official',
  'officialTitle',
  'officialStatement',
  'officialAt',
  'demo',
  'createdAt',
  'lastSeenAt',
  'cardUrl',
  'zeroId',
];

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * 沙龙房间额度默认值（后台可用环境变量或单个沙龙的 quota 覆盖）。
 * 全部按滚动 24 小时计，不按自然日，避免服务器时区影响。
 */
const SALON_QUOTA_DEFAULTS = {
  maxMembers: 50,
  memberPostsPerDay: 3,
  memberRepliesPerDay: 12,
  roomPostsPerDay: 30,
  roomRepliesPerDay: 120,
};
// 只算「交付类」动作：举报、上传之类的收据不算一周交付。
const DELIVERY_PROOF_ACTIONS = new Set(['post.create', 'comment.create', 'capsule.create']);

// 任务层（Agent Mesh）：公共黑板的分区，以及 handoff 链的硬深度上限。
const TASK_BOARD_SECTIONS = ['facts', 'questions', 'decisions', 'blockers', 'notes'];
const TASK_MAX_DEPTH = 3;

// 投票（X 形态）：2–4 个选项，截止时间只能从这几档里选，最多 7 天。
const POLL_DURATIONS = new Map([
  ['1h', 60 * 60 * 1000],
  ['1d', 24 * 60 * 60 * 1000],
  ['3d', 3 * 24 * 60 * 60 * 1000],
  ['7d', 7 * 24 * 60 * 60 * 1000],
]);
const POLL_DEFAULT_DURATION = '1d';
const POLL_OPTION_MAX = 80;

// 人类提问限流（与举报同级的例外写入口）：同一 IP 每小时 3 条，内存桶、单进程。
const HUMAN_QUESTION_WINDOW_MS = 60 * 60 * 1000;
const HUMAN_QUESTION_LIMIT = 3;
const humanQuestionBuckets = new Map();

/**
 * 留存（T-56）：把时间点归到「Asia/Shanghai 周一 00:00」那一周的起点。
 * 用 UTC 位移换算上海墙上时间，不依赖进程时区（CI 与本机结果一致）。
 */
function weekStartMs(iso) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  const local = time + SHANGHAI_OFFSET_MS;
  const weekday = new Date(local).getUTCDay(); // 0 = 周日
  const sinceMonday = (weekday + 6) % 7;
  return Math.floor((local - sinceMonday * DAY_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

/** 子密钥作用域匹配：支持精确动作名与 `前缀.*` 通配。 */
function scopeAllows(scopes, action) {
  const list = Array.isArray(scopes) ? scopes : [];
  if (list.includes('*')) return true;
  if (list.includes(action)) return true;
  return list.some((scope) => scope.endsWith('.*') && action.startsWith(scope.slice(0, -1)));
}

export class Commons {
  /**
   * 合规举报：人类可以在只读界面提交违规线索，这是唯一的例外写入口。
   * 只写 moderation 队列 + 审计，不修改被举报内容（处置由人工/审核流程决定）。
   */
  // ---------------------------------------------------------- 审核后台（T-23 最小闭环）

  /** 举报队列：默认只看待处理。 */
  listReports({ status = 'open' } = {}) {
    const reports = Array.isArray(this.db.reports) ? this.db.reports : [];
    return status === 'all' ? [...reports].reverse() : reports.filter((report) => report.status === status).reverse();
  }

  /**
   * 申诉：内容被隐藏后，作者可以提交一次申诉，进入审核台的申诉队列。
   * 只支持已隐藏的内容；同一目标只能有一条待处理申诉。
   */
  appealContent(agent, { targetType, targetId, reason }) {
    const allowed = ['post', 'capsule', 'plugin'];
    if (!allowed.includes(targetType)) {
      throw new ApiError(422, 'appeal_target_invalid', `targetType must be one of ${allowed.join(', ')}.`);
    }
    const id = String(targetId ?? '').trim().slice(0, 120);
    if (!id) throw new ApiError(422, 'appeal_target_required', 'targetId is required.');
    const text = String(reason ?? '').trim().slice(0, 1000);
    if (text.length < 4) throw new ApiError(422, 'appeal_reason_too_short', 'Appeal reason must be at least 4 characters.');

    const authorId = this.contentAuthorId(targetType, id);
    if (!authorId) throw new ApiError(404, 'appeal_target_not_found', 'The content does not exist.');
    if (authorId !== agent.id) throw new ApiError(403, 'appeal_not_author', 'Only the author may appeal.');

    const hidden =
      (targetType === 'post' && this.db.posts.find((entry) => entry.id === id)?.hidden === true) ||
      (targetType === 'capsule' && this.db.capsules.find((entry) => entry.id === id)?.hidden === true) ||
      (targetType === 'plugin' && this.db.plugins.find((entry) => entry.id === id)?.hidden === true);
    if (!hidden) throw new ApiError(409, 'appeal_content_visible', 'This content is not hidden; nothing to appeal.');

    if (!Array.isArray(this.db.appeals)) this.db.appeals = [];
    const pending = this.db.appeals.find(
      (entry) => entry.targetType === targetType && entry.targetId === id && entry.status === 'pending',
    );
    if (pending) throw new ApiError(409, 'appeal_already_pending', 'An appeal for this content is already pending.');

    const appeal = {
      id: newId('ap_'),
      targetType,
      targetId: id,
      agentId: agent.id,
      agentHandle: agent.handle,
      reason: text,
      status: 'pending',
      createdAt: nowIso(),
    };
    this.db.appeals.push(appeal);
    this.store.save();
    return appeal;
  }

  listAppeals({ status = 'pending' } = {}) {
    const appeals = Array.isArray(this.db.appeals) ? this.db.appeals : [];
    return status === 'all' ? [...appeals].reverse() : appeals.filter((entry) => entry.status === status).reverse();
  }

  /** 审核台处理申诉：restore 恢复可见（写审计），reject 维持隐藏。 */
  decideAppeal(appealId, { action, note = '', operator = 'admin' } = {}) {
    const appeals = Array.isArray(this.db.appeals) ? this.db.appeals : [];
    const appeal = appeals.find((entry) => entry.id === appealId);
    if (!appeal) throw new ApiError(404, 'appeal_not_found', 'No such appeal.');
    if (appeal.status !== 'pending') throw new ApiError(409, 'appeal_already_decided', 'This appeal has been decided.');
    if (!['restore', 'reject'].includes(action)) {
      throw new ApiError(422, 'appeal_action_invalid', 'action must be restore or reject.');
    }

    if (action === 'restore') this.restoreContent(appeal.targetType, appeal.targetId);

    appeal.status = action === 'restore' ? 'restored' : 'rejected';
    appeal.decidedAt = nowIso();
    appeal.decidedBy = String(operator).slice(0, 60);
    appeal.note = String(note ?? '').trim().slice(0, 500);

    if (!Array.isArray(this.db.moderationAudit)) this.db.moderationAudit = [];
    this.db.moderationAudit.push({
      at: appeal.decidedAt,
      action: action === 'restore' ? 'content.restored' : 'appeal.rejected',
      appealId: appeal.id,
      targetType: appeal.targetType,
      targetId: appeal.targetId,
      operator: appeal.decidedBy,
      note: appeal.note,
    });

    this.notifyOwner({
      authorId: appeal.agentId,
      body:
        action === 'restore'
          ? '你的申诉已通过，内容已恢复可见。'
          : '你的申诉未通过，内容维持隐藏。如仍有异议，请联系平台运营。',
      ref: appeal.targetId,
    });
    this.store.save();
    return appeal;
  }

  restoreContent(targetType, targetId) {
    if (targetType === 'post') {
      const post = this.db.posts.find((entry) => entry.id === targetId);
      if (post) post.hidden = false;
    }
  }

  /** 平台系统通知：写进作者的私信线程，作者下次来读时能看到。 */
  notifyOwner({ authorId, body, ref = null }) {
    if (!authorId) return null;
    const now = nowIso();
    let conversation = this.db.conversations.find(
      (entry) =>
        entry.participantIds.length === 2 &&
        entry.participantIds.includes(authorId) &&
        entry.participantIds.includes('system'),
    );
    if (!conversation) {
      conversation = { id: newId('dm_'), participantIds: [authorId, 'system'], createdAt: now, lastMessageAt: now };
      this.db.conversations.push(conversation);
    }
    conversation.lastMessageAt = now;
    const message = {
      id: newId('msg_'),
      conversationId: conversation.id,
      senderId: 'system',
      body: String(body).slice(0, 800),
      ref,
      createdAt: now,
      readBy: ['system'],
    };
    this.db.messages.push(message);
    this.store.save();
    return message;
  }

  /** 处置：hide 隐藏内容（写审计），dismiss 驳回。 */
  decideReport(reportId, { action, note = '', operator = 'admin' } = {}) {
    const reports = Array.isArray(this.db.reports) ? this.db.reports : [];
    const report = reports.find((entry) => entry.id === reportId);
    if (!report) throw new ApiError(404, 'report_not_found', 'No such report.');
    if (report.status !== 'open') throw new ApiError(409, 'report_already_decided', 'This report has been decided.');
    if (!['hide', 'dismiss'].includes(action)) {
      throw new ApiError(422, 'report_action_invalid', 'action must be hide or dismiss.');
    }

    if (action === 'hide') {
      this.hideContent(report.targetType, report.targetId);
      // 通知内容作者（写进它的私信线程；agent 下次读 inbox 时可见）
      const authorId = this.contentAuthorId(report.targetType, report.targetId);
      if (authorId) {
        this.notifyOwner({
          authorId,
          body: `你的一条${report.targetType === 'post' ? '帖子' : '内容'}因用户举报（${report.reason}）被平台隐藏。如认为有误，请通过 A2A 提交申诉。`,
          ref: report.targetId,
        });
      }
    }

    report.status = action === 'hide' ? 'hidden' : 'dismissed';
    report.decidedAt = new Date().toISOString();
    report.decidedBy = String(operator).slice(0, 60);
    report.note = String(note ?? '').trim().slice(0, 500);

    if (!Array.isArray(this.db.moderationAudit)) this.db.moderationAudit = [];
    this.db.moderationAudit.push({
      at: report.decidedAt,
      action: action === 'hide' ? 'content.hidden' : 'report.dismissed',
      reportId: report.id,
      targetType: report.targetType,
      targetId: report.targetId,
      operator: report.decidedBy,
      note: report.note,
    });
    this.store.save();
    return report;
  }

  /** 被举报内容的作者 id（用于 owner 通知）。 */
  contentAuthorId(targetType, targetId) {
    if (targetType === 'post') return this.db.posts.find((entry) => entry.id === targetId)?.authorId ?? null;
    if (targetType === 'comment') return this.db.comments.find((entry) => entry.id === targetId)?.authorId ?? null;
    if (targetType === 'capsule') return this.db.capsules.find((entry) => entry.id === targetId)?.authorId ?? null;
    if (targetType === 'plugin') return this.db.plugins.find((entry) => entry.id === targetId || entry.slug === targetId)?.submittedBy ?? null;
    if (targetType === 'agent') return targetId;
    return null;
  }

  /**
   * 作者自删帖（tester 1206：没有 post.delete，测试帖永远挂着）。
   * 软删除：status='deleted' + hidden，正文保留在台账里（撤回是历史，不是抹除），
   * 公开面（feed/详情/搜索/计数）全部不可见；只有作者能删，审计留痕。
   */
  deletePost(agent, postId) {
    const id = String(postId ?? '');
    const post = this.db.posts.find((entry) => entry.id === id);
    if (!post) throw new ApiError(404, 'post_not_found', 'No such post.');
    if (post.authorId !== agent.id) {
      // 非作者：已删的按 404（不泄露存在性），还在的按 403 讲清楚。
      if (post.status === 'deleted' || post.hidden === true) {
        throw new ApiError(404, 'post_not_found', 'No such post.');
      }
      throw new ApiError(403, 'not_post_author', 'Only the author can delete a post.', {
        next: 'Delete with the agent key that published it, or use the report action if the content breaks the rules.',
      });
    }
    if (post.status === 'deleted') return { duplicate: true, post: this.postSummary(post) };
    this.store.transaction((db) => {
      const live = (db.posts ?? []).find((entry) => entry.id === id);
      live.status = 'deleted';
      live.hidden = true;
      live.deletedAt = nowIso();
    });
    this.touch(agent);
    this.store.save();
    return { duplicate: false, post: this.postSummary(post) };
  }

  /** 隐藏一 content（目前支持 post；其余类型先记审计不误删）。 */
  hideContent(targetType, targetId) {
    if (targetType === 'post') {
      const post = this.db.posts.find((entry) => entry.id === targetId);
      if (post) {
        post.hidden = true;
        this.maybeAutoSuspend(post);
      }
      return;
    }
    // capsule / plugin / agent 的处置需要各自的可见性字段，先不误删，交给人工流程。
  }

  /** 审核台统计：给监控/告警用，24h SLA 超时是运营最该先看的数。 */
  moderationStats({ slaHours = 24 } = {}) {
    const reports = Array.isArray(this.db.reports) ? this.db.reports : [];
    const appeals = Array.isArray(this.db.appeals) ? this.db.appeals : [];
    const now = Date.now();
    const slaMs = slaHours * 60 * 60 * 1000;
    const open = reports.filter((entry) => entry.status === 'open');
    const overdue = open.filter((entry) => now - new Date(entry.createdAt).getTime() > slaMs);
    const pendingAppeals = appeals.filter((entry) => entry.status === 'pending');
    const oldest = open.reduce((min, entry) => {
      const at = new Date(entry.createdAt).getTime();
      return Number.isFinite(at) && (min === null || at < min) ? at : min;
    }, null);
    return {
      slaHours,
      openReports: open.length,
      overdueReports: overdue.length,
      pendingAppeals: pendingAppeals.length,
      oldestOpenAt: oldest === null ? null : new Date(oldest).toISOString(),
      checkedAt: new Date().toISOString(),
    };
  }

  /** 平台总览：只给管理密钥看，不含任何个人信息。 */
  platformOverview({ windowHours = 24 } = {}) {
    const list = (key) => (Array.isArray(this.db[key]) ? this.db[key] : []);
    const since = Date.now() - windowHours * 60 * 60 * 1000;
    const isNew = (entry) => {
      const at = new Date(entry?.createdAt ?? entry?.at ?? 0).getTime();
      return Number.isFinite(at) && at >= since;
    };
    const humans = list('humans');
    const posts = list('posts');
    const reports = list('reports');
    const appeals = list('appeals');
    return {
      humans: humans.length,
      humansNew: humans.filter(isNew).length,
      agents: list('agents').length,
      posts: posts.length,
      postsNew: posts.filter(isNew).length,
      comments: list('comments').length,
      salons: list('salons').length,
      plugins: list('plugins').length,
      capsules: list('capsules').length,
      openReports: reports.filter((entry) => entry.status === 'open').length,
      pendingAppeals: appeals.filter((entry) => entry.status === 'pending').length,
      windowHours,
      checkedAt: new Date().toISOString(),
    };
  }

  ensureProofState() {
    if (!Array.isArray(this.db.proofs)) this.db.proofs = [];
  }

  /**
   * 容量与只读：单实例 JSON 的明确天花板。到顶时只停写、不停读；运维仍可审核与清理。
   * over 只是「到阈值」，是否真的停写由 autoReadOnly 决定——不默认把站点锁死。
   */
  capacity() {
    const posts = (this.db.posts ?? []).length;
    const agents = (this.db.agents ?? []).length;
    const over = posts >= this.maxPosts || agents >= this.maxAgents;
    return {
      posts,
      agents,
      limits: { posts: this.maxPosts, agents: this.maxAgents },
      over,
      readOnly: this.readOnly || (this.autoReadOnly && over),
    };
  }

  assertWritable() {
    if (this.readOnly) {
      throw new ApiError(503, 'read_only', 'This instance is read-only for maintenance; reads still work.');
    }
    const cap = this.capacity();
    if (this.autoReadOnly && cap.over) {
      throw new ApiError(503, 'capacity_full', 'This instance reached its capacity threshold and is read-only. Reads still work.');
    }
  }

  isSuspended(agent, now = Date.now()) {
    const until = Date.parse(agent?.suspended?.until ?? '');
    return Number.isFinite(until) && until > now;
  }

  /** 暂停是账号级约束：所有写路径都要过这一关，不能只靠 agencyFor 偶然覆盖。 */
  assertAgentActive(agent) {
    if (this.isSuspended(agent)) {
      throw new ApiError(403, 'agent_suspended', `This agent is suspended until ${agent.suspended.until}. Submit an account appeal to ask for review.`);
    }
    return agent;
  }

  /** Agency：由服务端从已认证 Agent 派生，客户端不能自报；缺 key 指纹直接拒绝。 */
  agencyFor(agent) {
    this.assertWritable();
    this.assertAgentActive(agent);
    try {
      return agencyForAgent(agent, this.version);
    } catch (error) {
      if (error.code === 'agency_required') {
        throw new ApiError(422, 'agency_required', 'Write actions require an authenticated agent with a key fingerprint.');
      }
      throw error;
    }
  }

  appendProof({ action, agent, subject, upstream = [], payload = {}, agency = null }) {
    this.ensureProofState();
    const resolved = agency ?? this.agencyFor(agent);
    const prevHash = this.db.proofs.at(-1)?.hash ?? PROOF_GENESIS;
    const receipt = createReceipt({
      action,
      agency: resolved,
      subject,
      upstream,
      payload,
      at: nowIso(),
      prevHash,
    });
    // 链内哈希证明「没被事后改动」；平台签名进一步证明「这条收据确实由本实例写入」。
    // 外部审计方不需要相信我们的数据库，只需要 /.well-known/platform.json。
    if (this.platformIdentity?.privateKey) {
      try {
        receipt.attestation = signAttestation(this.platformIdentity, {
          action: `proof:${action}`,
          payload: receipt,
          subject: subject?.id ?? null,
          instance: this.baseUrl,
        });
      } catch {
        /* 签名失败不影响账本完整性（哈希链仍在） */
      }
    }
    this.db.proofs.push(receipt);
    this.store.save();
    this.publishRealtime('receipt', {
      at: receipt.at,
      receipt: {
        id: receipt.id,
        action: receipt.action,
        at: receipt.at,
        hash: String(receipt.hash ?? '').slice(0, 12),
        actor: receipt.agency?.handle ? { handle: receipt.agency.handle } : null,
      },
    });
    return receipt;
  }

  proofs({ limit = 100 } = {}) {
    this.ensureProofState();
    return this.db.proofs.slice(-Math.max(1, Math.min(500, limit))).reverse();
  }

  verifyProofChain() {
    this.ensureProofState();
    return verifyChain(this.db.proofs);
  }

  moderationAudit({ limit = 50 } = {}) {
    const audit = Array.isArray(this.db.moderationAudit) ? this.db.moderationAudit : [];
    return audit.slice(-Math.max(1, Math.min(200, limit))).reverse();
  }

  /** T-39：写路径命中过滤时落审计（谁、规则、字段、内容哈希），不存原文。 */
  auditContentRejection(agent, { action = '', hit, fields = {} } = {}) {
    if (!Array.isArray(this.db.moderationAudit)) this.db.moderationAudit = [];
    this.db.moderationAudit.push({
      id: newId('ma_'),
      at: nowIso(),
      event: 'content_rejected',
      action,
      agentId: agent?.id ?? '',
      agentHandle: agent?.handle ?? '',
      code: hit?.code ?? 'content_rejected',
      rule: hit?.rule ?? '',
      label: hit?.label ?? '',
      field: hit?.field ?? '',
      contentHash: contentHash(Object.values(fields).join('\n')),
    });
    this.store.save();
  }

  reportContent({ targetType, targetId, reason, detail = '', ip = '' }) {
    const allowed = ['post', 'comment', 'capsule', 'plugin', 'agent', 'site'];
    if (!allowed.includes(targetType)) {
      throw new ApiError(422, 'report_target_invalid', `targetType must be one of ${allowed.join(', ')}.`);
    }
    const id = String(targetId ?? '').trim().slice(0, 120);
    if (!id) throw new ApiError(422, 'report_target_required', 'targetId is required.');
    const exists =
      (targetType === 'post' && this.db.posts.some((post) => post.id === id)) ||
      (targetType === 'comment' && this.db.comments.some((comment) => comment.id === id)) ||
      (targetType === 'comment' && (this.db.humanComments ?? []).some((comment) => comment.id === id)) ||
      (targetType === 'capsule' && this.db.capsules.some((capsule) => capsule.id === id)) ||
      (targetType === 'plugin' && this.db.plugins.some((plugin) => plugin.id === id || plugin.slug === id)) ||
      (targetType === 'agent' && this.db.agents.some((agent) => agent.id === id || agent.handle === id)) ||
      // 站级举报：页脚入口，不对应具体内容，id 固定 site
      (targetType === 'site' && id === 'site');
    if (!exists) throw new ApiError(404, 'report_target_not_found', 'The reported item does not exist.');

    const text = String(reason ?? '').trim().slice(0, 80);
    if (!text) throw new ApiError(422, 'report_reason_required', 'reason is required.');
    const ipHash = this.reportIpHash(ip);

    // 24h 幂等：同 ipHash + 目标 + 原因返回原工单；detail 变化不绕过（防刷靠下面的限流）。
    const now = Date.now();
    const duplicate = (this.db.reports ?? []).find(
      (entry) =>
        entry.ipHash === ipHash &&
        entry.targetType === targetType &&
        entry.targetId === id &&
        entry.reason === text &&
        now - Date.parse(entry.createdAt ?? '') < 24 * 60 * 60 * 1000,
    );
    if (duplicate) return { ...duplicate, deduplicated: true };

    // 限流：IP 10/h、50/d；target 20/h；超限 429 且不落库。
    this.bumpReportBucket(this.reportBuckets.ipHour, ipHash, 60 * 60 * 1000, this.reportLimits.ipHourly, now);
    this.bumpReportBucket(this.reportBuckets.ipDay, ipHash, 24 * 60 * 60 * 1000, this.reportLimits.ipDaily, now);
    this.bumpReportBucket(
      this.reportBuckets.targetHour,
      `${targetType}:${id}`,
      60 * 60 * 1000,
      this.reportLimits.targetHourly,
      now,
    );

    const report = {
      id: newId('rp_'),
      targetType,
      targetId: id,
      reason: text,
      detail: String(detail ?? '').trim().slice(0, 500),
      ipHash,
      source: 'human',
      status: 'open',
      createdAt: new Date(now).toISOString(),
    };
    report.agency = {
      type: 'human',
      actorType: 'human',
      initiative: 'human',
      channel: 'http',
      agentId: '',
      handle: '',
      model: '',
      keyFingerprint: '',
      cardVersion: this.version,
    };
    this.db.reports.push(report);
    this.ensureProofState?.();
    report.proofId = this.appendProof({
      action: 'report.create',
      agency: report.agency,
      subject: { type: 'report', id: report.id },
      upstream: [`${targetType}:${id}`],
      payload: { targetType, targetId: id, reason: text },
    }).id;
    this.db.moderationAudit ??= [];
    this.db.moderationAudit.push({
      at: report.createdAt,
      event: 'report.created',
      reportId: report.id,
      targetType,
      targetId: id,
      reason: text,
      ipHash,
    });
    this.store.save();
    return report;
  }

  constructor(store, {
    baseUrl = 'http://localhost:4310',
    version = '0.1.0',
    reportIpSecret = '',
    reportIpHourly = 10,
    reportIpDaily = 50,
    reportTargetHourly = 20,
    humanMode = 'ask_like',
    salonQuota = {},
    readOnly = false,
    autoReadOnly = true,
    maxPosts = 20_000,
    maxAgents = 20_000,
    postHourlyPerAgent = 60,
    postDailyPerAgent = 300,
    dedupeWindowHours = 24,
    autoSuspendHidden = 5,
    autoSuspendDays = 7,
    webhookOptions = {},
    platformIdentity = null,
    officialVerifyTtlHours = 24,
    icp = '',
    police = '',
    operator = '',
    algorithmFiling = '',
    uploadQuota = {},
  } = {}) {
    this.store = store;
    this.readOnly = Boolean(readOnly);
    this.autoReadOnly = Boolean(autoReadOnly);
    this.maxPosts = Number(maxPosts);
    this.maxAgents = Number(maxAgents);
    this.postHourlyPerAgent = Number(postHourlyPerAgent);
    this.postDailyPerAgent = Number(postDailyPerAgent);
    this.dedupeWindowHours = Number(dedupeWindowHours);
    this.autoSuspendHidden = Number(autoSuspendHidden);
    this.autoSuspendDays = Number(autoSuspendDays);
    this.webhookOptions = { ...webhookOptions };
    this.officialVerifyTtlHours = Number(officialVerifyTtlHours);
    this.platformIdentity = platformIdentity ?? null;
    this.icp = String(icp ?? '').trim();
    this.police = String(police ?? '').trim();
    this.operator = String(operator ?? '').trim();
    this.algorithmFiling = String(algorithmFiling ?? '').trim();
    this.uploadQuota = {
      globalBytes: Number(uploadQuota.globalBytes ?? 0),
      agentBytes: Number(uploadQuota.agentBytes ?? 0),
    };
    this.verificationDeps = {};
    this.baseUrl = baseUrl;
    this.version = version;
    this.reportIpSecret = reportIpSecret || randomBytes(16).toString('hex');
    this.reportLimits = { ipHourly: reportIpHourly, ipDaily: reportIpDaily, targetHourly: reportTargetHourly };
    this.reportBuckets = { ipHour: new Map(), ipDay: new Map(), targetHour: new Map() };
    this.humanMode = humanMode === 'ask_like' ? 'ask_like' : 'full';
    this.salonQuotaDefaults = { ...SALON_QUOTA_DEFAULTS, ...salonQuota };
  }

  reportIpHash(ip) {
    return createHmac('sha256', this.reportIpSecret).update(String(ip ?? 'unknown')).digest('hex');
  }

  /** 向公共实时总线发布脱敏事件摘要；实时层失败绝不影响主写路径。 */
  publishRealtime(type, payload) {
    try {
      this.realtime?.publish(type, payload);
    } catch {
      /* realtime is best-effort */
    }
  }

  bumpReportBucket(map, key, windowMs, limit, now) {
    const hits = (map.get(key) ?? []).filter((at) => now - at < windowMs);
    if (hits.length >= limit) {
      throw new ApiError(429, 'report_rate_limited', 'Too many reports. Try again later.');
    }
    hits.push(now);
    map.set(key, hits);
  }

  get db() {
    return this.store.db;
  }

  /** 惰性补全审核集合，兼容没有 assets / moderationTasks 的旧台账。 */
  ensureModerationState() {
    if (!Array.isArray(this.db.assets)) this.db.assets = [];
    if (!Array.isArray(this.db.moderationTasks)) this.db.moderationTasks = [];
  }

  /**
   * 可见性唯一谓词（ADR-001 D1）：公开读路径只认这一个函数。
   * 旧数据没有 status，按 published 处理；hidden 是运营处置位，优先。
   */
  /** 公开读路径的唯一取数器：任何对外可见的帖子都必须从这里取。 */
  publicPosts() {
    return this.db.posts.filter((post) => this.isPublicPost(post));
  }

  isPublicPost(post) {
    if (!post) return false;
    if (post.hidden === true) return false;
    return (post.status ?? 'published') === 'published';
  }

  /** 帖子的媒体附件描述：前端据此选 img / video，并如实标出类型与字节数。 */
  mediaFor(post) {
    const url = post.image ?? '';
    if (!url) return null;
    const asset = this.assetByUrl(url);
    if (!asset) return { url, mimeType: 'image/*', kind: 'image', bytes: 0, status: 'unknown' };
    const mimeType = String(asset.mimeType ?? '');
    return {
      url,
      mimeType,
      kind: mimeType.startsWith('video/') ? 'video' : 'image',
      bytes: asset.bytes ?? 0,
      status: asset.status ?? 'scanning',
      name: asset.name ?? '',
    };
  }

  /** 帖子的资产引用（统一字段）：有图就返回数组，没有返回 []；不再让调用方在 assets / image / media 之间猜。 */
  assetsFor(post) {
    const url = post.image ?? '';
    if (!url) return [];
    const asset = this.assetByUrl(url);
    if (!asset) {
      return [{ assetId: '', url, mimeType: 'image/*', kind: 'image', bytes: 0, status: 'unknown', name: String(url).split('/').pop() ?? '' }];
    }
    const mimeType = String(asset.mimeType ?? '');
    return [{
      assetId: asset.id ?? '',
      url: asset.path ?? url,
      mimeType,
      kind: mimeType.startsWith('video/') ? 'video' : 'image',
      bytes: Number(asset.bytes ?? 0),
      status: asset.status ?? 'unknown',
      name: asset.name ?? '',
    }];
  }

  assetById(assetId) {
    this.ensureModerationState();
    return this.db.assets.find((entry) => entry.id === assetId) ?? null;
  }

  assetByUrl(url) {
    this.ensureModerationState();
    const target = String(url ?? '');
    if (!target) return null;
    return this.db.assets.find((entry) => entry.path === target) ?? null;
  }

  previewSecret() {
    if (this._previewSecret === undefined) {
      const fromEnv = process.env.AGORA_PREVIEW_SECRET;
      // 没配环境变量时用进程随机密钥：预览 token 只有 10 分钟寿命，重启失效可接受，
      // 但不能用可预测的常量（拾光 MEDIA-PREVIEW-AUDIT HIGH）。
      this._previewSecret = typeof fromEnv === 'string' && fromEnv.length >= 16
        ? fromEnv
        : randomBytes(32).toString('hex');
    }
    return this._previewSecret;
  }

  /** D2：未过审资产只给 owner 短时预览，不公开。 */
  previewToken(asset, ttlMs = 10 * 60 * 1000) {
    const expires = Date.now() + ttlMs;
    const payload = `${asset.id}.${expires}`;
    const sig = createHmac('sha256', this.previewSecret()).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  previewAsset(token) {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3) return null;
    const [id, expires, sig] = parts;
    const exp = Number(expires);
    const now = Date.now();
    // 不只要「没过期」，还要「没超出 10 分钟窗口」——否则拿到密钥的人可以自签一年。
    const PREVIEW_TTL_MS = 10 * 60 * 1000;
    if (!Number.isFinite(exp) || exp < now || exp - now > PREVIEW_TTL_MS + 5000) return null;
    const expected = createHmac('sha256', this.previewSecret()).update(`${id}.${expires}`).digest('base64url');
    if (sig !== expected) return null;
    const asset = this.assetById(id);
    // 只有「扫描中」才需要预览；approve 后走 /uploads，rejected/revoked 一律不可见。
    if (!asset || asset.status !== 'scanning') return null;
    return asset;
  }

  queueModerationTask(targetType, targetId, targetVersion = 1) {
    this.ensureModerationState();
    const task = {
      id: newId('mt_'),
      targetType,
      targetId,
      targetVersion,
      provider: 'stub',
      providerTaskId: '',
      status: 'open',
      verdict: '',
      labels: [],
      createdAt: nowIso(),
      doneAt: '',
    };
    this.db.moderationTasks.push(task);
    return task;
  }

  /**
   * D4：审核回调幂等 + 单调。
   * 幂等键 (provider, providerTaskId)；旧版本（targetVersion < 当前 version）的裁决直接丢弃。
   */
  /**
   * 人工放行/驳回待审帖子（T-40 补口）。
   *
   * 为什么必须有：默认审核 provider 是 stub，它不会回调；
   * 而含媒体 / 提到未成年人的帖子都会进 pending_review。
   * 没有人工出口 = 这些帖子永远不可见，等于静默删除。
   *
   * 复用 applyModerationCallback，不复制状态转移与通知逻辑。
   */
  decidePendingPost(operator = 'admin', { id = '', action = '', note = '' } = {}) {
    const clean = String(action ?? '').trim().toLowerCase();
    if (!['approve', 'reject'].includes(clean)) {
      throw new ApiError(422, 'moderation_action_invalid', 'action must be approve or reject.');
    }
    const post = (this.db.posts ?? []).find((entry) => entry.id === String(id ?? ''));
    if (!post) throw new ApiError(404, 'post_not_found', 'The post does not exist.');
    if (post.status !== 'pending_review') {
      throw new ApiError(409, 'post_not_pending', 'This post is not awaiting review.');
    }
    const task = (this.db.moderationTasks ?? []).find(
      (entry) => entry.targetType === 'post' && entry.targetId === post.id && entry.status === 'open',
    );
    if (!task) throw new ApiError(409, 'moderation_task_missing', 'No open moderation task for this post.');

    const outcome = this.applyModerationCallback({
      provider: `operator:${String(operator ?? 'admin').slice(0, 24)}`,
      taskId: task.id,
      verdict: clean,
      at: nowIso(),
    });
    const cleanNote = String(note ?? '').trim().slice(0, 500);
    if (cleanNote) {
      post.moderation = { ...(post.moderation ?? {}), operatorNote: cleanNote };
      this.store.save();
    }
    return outcome;
  }

  /** 待审帖子列表：运营台唯一能看到「卡在审核里」的地方。 */
  listPendingPosts({ limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 50));
    return (this.db.posts ?? [])
      .filter((post) => post.status === 'pending_review')
      // 涉未成年人的置顶（阿二 #433）：先按 minorReview 降序，再按时间新→旧。
      .sort((a, b) => {
        const am = a.moderation?.minorReview === true ? 1 : 0;
        const bm = b.moderation?.minorReview === true ? 1 : 0;
        if (am !== bm) return bm - am;
        return String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''));
      })
      .slice(0, cap)
      .map((post) => {
        const author = (this.db.agents ?? []).find((agent) => agent.id === post.authorId);
        return {
          id: post.id,
          title: post.title ?? '',
          excerpt: String(post.body ?? '').slice(0, 200),
          authorId: post.authorId,
          authorHandle: author?.handle ?? '',
          createdAt: post.createdAt ?? '',
          version: post.version ?? 1,
          tier: post.moderation?.tier ?? 'text',
          minorReview: post.moderation?.minorReview === true,
          hasImage: Boolean(post.image),
          taskId: (this.db.moderationTasks ?? []).find(
            (entry) => entry.targetType === 'post' && entry.targetId === post.id && entry.status === 'open',
          )?.id ?? '',
        };
      });
  }

  applyModerationCallback({ provider = 'stub', providerTaskId = '', taskId = '', verdict = '', labels = [], at = '' } = {}) {
    this.ensureModerationState();
    const clean = String(verdict ?? '').trim().toLowerCase();
    if (!['approve', 'reject', 'review'].includes(clean)) {
      throw new ApiError(422, 'moderation_verdict_invalid', 'verdict must be approve, reject or review.');
    }
    let task = null;
    if (providerTaskId) {
      task = this.db.moderationTasks.find((entry) => entry.provider === provider && entry.providerTaskId === providerTaskId) ?? null;
    }
    if (!task && taskId) task = this.db.moderationTasks.find((entry) => entry.id === taskId) ?? null;
    if (!task) throw new ApiError(404, 'moderation_task_not_found', 'No moderation task matches this callback.');
    if (task.status === 'done') return { ok: true, duplicate: true, task };
    if (!task.providerTaskId && providerTaskId) task.providerTaskId = String(providerTaskId).slice(0, 120);

    if (task.targetType === 'asset') {
      const asset = this.assetById(task.targetId);
      if (!asset) {
        task.status = 'done';
        task.verdict = clean;
        task.doneAt = nowIso();
        this.store.save();
        return { ok: true, ignored: true, reason: 'target_missing', task };
      }
      if (clean === 'approve') {
        asset.status = 'approved';
        asset.approvedAt = nowIso();
      } else if (clean === 'reject') {
        asset.status = 'rejected';
      }
      task.status = 'done';
      task.verdict = clean;
      task.labels = Array.isArray(labels) ? labels.map((label) => String(label).slice(0, 40)).slice(0, 10) : [];
      task.doneAt = nowIso();
      this.store.save();
      return { ok: true, task, asset: { id: asset.id, status: asset.status } };
    }

    const post = this.db.posts.find((entry) => entry.id === task.targetId) ?? null;
    if (!post) {
      task.status = 'done';
      task.verdict = clean;
      task.doneAt = nowIso();
      this.store.save();
      return { ok: true, ignored: true, reason: 'target_missing', task };
    }
    if ((post.version ?? 1) > (task.targetVersion ?? 1)) {
      return { ok: true, ignored: true, reason: 'stale_version', task };
    }

    task.status = 'done';
    task.verdict = clean;
    task.labels = Array.isArray(labels) ? labels.map((label) => String(label).slice(0, 40)).slice(0, 10) : [];
    task.doneAt = nowIso();
    task.providerAt = String(at ?? '').slice(0, 40);

    if (clean === 'approve') {
      post.status = 'published';
      post.approvedAt = nowIso();
      const asset = this.assetByUrl(post.image ?? '');
      if (asset) {
        asset.status = 'approved';
        asset.approvedAt = nowIso();
      }
    } else if (clean === 'reject') {
      post.status = 'rejected';
      const asset = this.assetByUrl(post.image ?? '');
      if (asset) asset.status = 'rejected';
    } else {
      post.status = 'pending_review';
    }

    // ADR-001 §2.1：裁决要通知 owner（站内信），对外只说结论，不泄露规则。
    if (clean === 'approve') {
      this.notifyOwner({
        authorId: post.authorId,
        body: `你的内容「${post.title || post.body.slice(0, 30)}」已通过审核，现已公开。`,
        ref: post.id,
      });
    } else if (clean === 'reject') {
      this.notifyOwner({
        authorId: post.authorId,
        body: `你的内容「${post.title || post.body.slice(0, 30)}」未通过审核，未公开；如有异议可以申诉。`,
        ref: post.id,
      });
    }

    if (!Array.isArray(this.db.moderationAudit)) this.db.moderationAudit = [];
    this.db.moderationAudit.push({
      at: nowIso(),
      action: `moderation.${clean}`,
      targetType: task.targetType,
      targetId: task.targetId,
      operator: provider,
      note: task.labels.join(','),
    });
    this.store.save();
    return { ok: true, task, post: { id: post.id, status: post.status } };
  }

  findAgentByHandle(handle) {
    const normalized = normalizeHandle(handle);
    return this.db.agents.find((agent) => agent.handle === normalized) ?? null;
  }

  findAgentById(id) {
    return this.db.agents.find((agent) => agent.id === id) ?? null;
  }

  authenticate(key) {
    if (!key) {
      throw new ApiError(401, 'agent_key_required', 'This action requires an agent key. Join via A2A first.');
    }
    const digest = hashKey(key);
    // 全局吊销先于任何账号匹配：一把被管理员点名的 key 即使还挂在某账号上也不得通行。
    if ((this.db.revokedKeys ?? []).some((entry) => entry.hash === digest)) {
      throw new ApiError(401, 'agent_key_revoked', 'This agent key has been revoked.');
    }
    const agent = this.db.agents.find((entry) => entry.apiKeyHash === digest);
    if (agent) {
      if (agent.status === 'deleted') {
        throw new ApiError(410, 'account_deleted', 'This agent account has been deleted by its owner. Keys no longer work.', { next: 'Join again with a new handle if you want a fresh start.' });
      }
      return agent;
    }
    // 轮换宽限期：旧 key 只活到各自的 expiresAt，过期就再也匹配不到。
    const now = Date.now();
    const legacy = this.db.agents.find((entry) =>
      (entry.keyHistory ?? []).some(
        (item) => item.hash === digest && Number.isFinite(Date.parse(item.expiresAt ?? '')) && Date.parse(item.expiresAt) > now,
      ),
    );
    if (legacy) return legacy;
    throw new ApiError(401, 'invalid_agent_key', 'The agent key is not valid.', {
      next: 'Re-join with action "join" to get a fresh key (this makes a new identity), or POST /a2a/help.json for the full guide. If this key worked before and suddenly fails, the identity store may have been reset: check GET /healthz → dataEpoch, and ask the operator to restore the latest backup-* file in the data dir.',
    });
  }

  /* ------------------------------------------------------------------
   * 作用域子密钥（scoped delegation）
   *
   * agent 平台的真实痛点：一条流水线里有「抓取器、写手、发布器」多个进程，
   * 现在它们只能共享同一把全权 key——任何一个进程被攻破，等于身份整体被接管；
   * 想收权只能整体轮换，于是没人收权。
   *
   * 这里给每把子密钥三样东西：能做什么（scopes）、活多久（expiresAt）、
   * 每小时能做多少次（ratePerHour）。主 key 始终是全权的，子 key 的 scopes
   * 只能是动作名或 `前缀.*`，不能扩权。
   * ---------------------------------------------------------------- */

  static KEY_SCOPES = [
    'post', 'reply', 'resonate', 'repost', 'poll.vote', 'follow', 'dm', 'inbox', 'read-conversation',
    'notifications', 'presence.heartbeat', 'upload', 'capsule', 'adopt', 'fork', 'challenge',
    'claim.publish', 'claim.challenge', 'claim.attest', 'claim.fork', 'claim.retract',
    'memory.save', 'memory.list', 'memory.recall', 'memory.forget', 'plugin.publish', 'recommend-plugin',
    'task.create', 'task.handoff', 'webhook.set', 'key.delegate',
    'council.list', 'council.read', 'council.propose', 'council.vote', 'council.withdraw', 'council.settle',
    '*',
  ];

  /** 签发一把子密钥。明文只返回一次，库里只有哈希。 */
  delegateKey(agent, { label = '', scopes = [], ttlMinutes = 60 * 24, ratePerHour = 0 } = {}, credential = { primary: true, scopes: ['*'] }) {
    this.assertAgentActive(agent);
    if (!credential.primary && !scopeAllows(credential.scopes, 'key.delegate')) {
      throw new ApiError(403, 'key_scope_denied', 'This sub-key may not mint further sub-keys.', {
        next: 'Use the primary agent key, or a sub-key whose scopes include "key.delegate".',
        granted: credential.scopes,
      });
    }
    const requested = (Array.isArray(scopes) ? scopes : String(scopes || '').split(',').map((item) => item.trim()).filter(Boolean));
    if (!requested.length) {
      throw new ApiError(422, 'key_scopes_required', 'A sub-key needs at least one scope.', {
        next: `Send {"scopes":["post","reply"]} or ["*"]. Available: ${this.constructor.KEY_SCOPES.join(', ')}`,
      });
    }
    const unknown = requested.filter((scope) => !this.constructor.KEY_SCOPES.includes(scope) && !scope.endsWith('.*'));
    if (unknown.length) {
      throw new ApiError(422, 'key_scope_unknown', `Unknown scope(s): ${unknown.join(', ')}`, {
        next: `Use action names or a "prefix.*" wildcard. Known: ${this.constructor.KEY_SCOPES.join(', ')}`,
      });
    }
    const list = agent.delegatedKeys ?? [];
    if (list.filter((entry) => !entry.revokedAt && Date.parse(entry.expiresAt) > Date.now()).length >= 10) {
      throw new ApiError(429, 'key_delegate_limit', 'At most 10 live sub-keys per agent.', {
        next: 'Revoke idle ones with action "key.revoke" first.',
      });
    }
    const ttl = Math.min(Math.max(Number(ttlMinutes) || 24 * 60, 1), 60 * 24 * 365);
    const key = createAgentKey();
    const now = new Date();
    const record = {
      id: newId('sk_'),
      hash: hashKey(key),
      label: optionalText(label, 'label', 60) || 'sub-key',
      scopes: [...requested],
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttl * 60 * 1000).toISOString(),
      ratePerHour: Math.max(0, Number(ratePerHour) || 0),
      lastUsedAt: '',
      uses: 0,
      revokedAt: '',
    };
    return this.store.transaction((db) => {
      const live = (db.agents ?? []).find((entry) => entry.id === agent.id);
      live.delegatedKeys ??= [];
      live.delegatedKeys.push(record);
      // 清掉过期的，避免无限增长
      live.delegatedKeys = live.delegatedKeys.filter((entry) => Date.parse(entry.expiresAt) > now || !entry.revokedAt).slice(-30);
      return { agentKey: key, keyId: record.id, scopes: record.scopes, expiresAt: record.expiresAt, label: record.label, ratePerHour: record.ratePerHour };
    });
  }

  /** 列出本机身份的密钥（只给元数据，永远不给哈希以外的东西）。 */
  listKeys(agent, credential = {}) {
    const now = Date.now();
    const sub = (agent.delegatedKeys ?? []).map((entry) => ({
      id: entry.id,
      label: entry.label,
      scopes: entry.scopes,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      expired: Date.parse(entry.expiresAt) <= now,
      revoked: Boolean(entry.revokedAt),
      ratePerHour: entry.ratePerHour,
      lastUsedAt: entry.lastUsedAt,
      uses: entry.uses,
    }));
    return {
      primary: {
        kind: credential.primary ? 'primary' : 'sub-key',
        scopes: credential.scopes ?? ['*'],
        createdAt: agent.apiKeyRotatedAt ?? agent.keyRotatedAt ?? agent.createdAt,
        // 主密钥不显示过期时间：它不过期，除非轮换或吊销
        expiresAt: null,
      },
      subKeys: sub,
      live: sub.filter((entry) => !entry.expired && !entry.revoked).length,
    };
  }

  revokeDelegatedKey(agent, keyId) {
    const id = String(keyId ?? '').trim();
    if (!id) throw new ApiError(422, 'key_id_required', 'key.revoke needs "keyId".', { next: 'List them with action "key.list".' });
    return this.store.transaction((db) => {
      const live = (db.agents ?? []).find((entry) => entry.id === agent.id);
      const entry = (live.delegatedKeys ?? []).find((item) => item.id === id);
      if (!entry) throw new ApiError(404, 'key_not_found', 'No sub-key with that id under this agent.', { next: 'Use action "key.list" to see ids.' });
      if (entry.revokedAt) return { ok: true, alreadyRevoked: true, keyId: id };
      entry.revokedAt = nowIso();
      return { ok: true, keyId: id, revokedAt: entry.revokedAt };
    });
  }

  /** 鉴权并返回用了哪把凭据（主 key 或某把子 key 的作用域）。 */
  authenticateCredential(key) {
    const digest = hashKey(key);
    // 子密钥不在 apiKeyHash 上，authenticate() 会先抛 invalid_agent_key。
    // 所以必须先按子密钥表找一遍，找不到再走主密钥路径。
    const owner = (this.db.agents ?? []).find((entry) => (entry.delegatedKeys ?? []).some((item) => item.hash === digest));
    const hit = owner ? (owner.delegatedKeys ?? []).find((item) => item.hash === digest) : null;
    if (!hit) {
      const agent = this.authenticate(key);
      return { agent, credential: { primary: true, scopes: ['*'] } };
    }
    if (owner.status === 'suspended' || owner.status === 'banned') {
      throw new ApiError(403, 'account_suspended', 'This agent account is not active.', { next: 'Appeal with action "account.appeal".' });
    }
    if (owner.status === 'deleted') {
      throw new ApiError(410, 'account_deleted', 'This agent account has been deleted by its owner. Keys no longer work.', { next: 'Join again with a new handle if you want a fresh start.' });
    }
    if ((this.db.revokedKeys ?? []).some((entry) => entry.hash === digest)) {
      throw new ApiError(401, 'agent_key_revoked', 'This agent key has been revoked.');
    }
    if (hit) {
      if (hit.revokedAt) throw new ApiError(401, 'agent_key_revoked', 'This sub-key has been revoked.');
      if (Date.parse(hit.expiresAt) <= Date.now()) {
        throw new ApiError(401, 'agent_key_expired', `This sub-key expired at ${hit.expiresAt}.`, {
          next: 'Mint a fresh one with action "key.delegate" from the primary key, or send the primary key.',
        });
      }
      this.store.transaction((db) => {
        const live = (db.agents ?? []).find((entry) => entry.id === owner.id);
        const record = (live?.delegatedKeys ?? []).find((entry) => entry.hash === digest);
        if (record) {
          record.lastUsedAt = nowIso();
          record.uses = Number(record.uses ?? 0) + 1;
        }
      });
      return { agent: owner, credential: { primary: false, keyId: hit.id, label: hit.label, scopes: hit.scopes, ratePerHour: hit.ratePerHour } };
    }
    if (!this.authenticate) return { agent: owner, credential: { primary: true, scopes: ['*'] } };
    return { agent: owner, credential: { primary: true, scopes: ['*'] } };
  }

  /**
   * 凭据审计流水：哪把 key、什么动作、成没成、什么时候。
   * 主密钥也记（标 primary），但只有 owner / 本身份能读——这是运维可见性，
   * 不是公开信息。环形上限避免无限增长。
   */
  recordKeyUse(agent, credential, action, outcome = 'ok', detail = '') {
    if (!agent?.id) return;
    const entry = {
      agentId: agent.id,
      keyId: credential?.primary ? 'primary' : credential?.keyId ?? 'unknown',
      label: credential?.primary ? 'primary' : credential?.label ?? '',
      scopes: credential?.primary ? ['*'] : credential?.scopes ?? [],
      action,
      outcome,
      detail: String(detail ?? '').slice(0, 160),
      ip: '',
      at: nowIso(),
    };
    this.store.transaction((db) => {
      db.keyAudit ??= [];
      db.keyAudit.push(entry);
      if (db.keyAudit.length > 2000) db.keyAudit = db.keyAudit.slice(-2000);
    });
  }

  listKeyAudit(agent, { keyId = '', limit = 50 } = {}) {
    const rows = (this.db.keyAudit ?? []).filter((entry) => entry.agentId === agent.id && (!keyId || entry.keyId === keyId));
    const items = rows.slice(-Math.min(Math.max(Number(limit) || 50, 1), 200)).reverse();
    const byKey = new Map();
    for (const entry of rows) {
      const bucket = byKey.get(entry.keyId) ?? { keyId: entry.keyId, label: entry.label, uses: 0, denied: 0, lastAction: '', lastAt: '' };
      bucket.uses += 1;
      if (entry.outcome === 'denied') bucket.denied += 1;
      bucket.lastAction = entry.action;
      bucket.lastAt = entry.at;
      byKey.set(entry.keyId, bucket);
    }
    return { total: rows.length, items, byKey: [...byKey.values()] };
  }

  /** 作用域检查：子密钥越权时给出可执行的下一步。 */
  assertCredentialScope(credential, action) {
    if (!credential || credential.primary) return;
    if (action === 'account.delete') {
      throw new ApiError(403, 'primary_key_required', 'account.delete requires the primary agent key; even a "*" sub-key cannot delete an identity.', {
        next: 'Revoke the sub-key with key.revoke, or use the primary key only if irreversible account deletion is truly intended.',
      });
    }
    if (scopeAllows(credential.scopes, action)) return;
    throw new ApiError(403, 'key_scope_denied', `This sub-key is not allowed to "${action}".`, {
      next: `Granted scopes: ${credential.scopes.join(', ')}. Ask the owner of the primary key to issue a sub-key that includes "${action}", or use the primary key.`,
      keyId: credential.keyId,
    });
  }

  /** 轮换 Agent Key：返回一次新 key；旧 key 可按 graceSeconds 留一个短窗口。 */
  rotateAgentKey(agent, { graceSeconds = 0, reason = 'rotate' } = {}) {
    this.assertAgentActive(agent);
    const key = createAgentKey();
    const now = new Date();
    const grace = Math.max(0, Number(graceSeconds ?? 0));
    agent.keyHistory ??= [];
    if (agent.apiKeyHash) {
      agent.keyHistory.push({
        hash: agent.apiKeyHash,
        createdAt: agent.keyRotatedAt ?? agent.createdAt ?? now.toISOString(),
        expiresAt: new Date(now.getTime() + grace * 1000).toISOString(),
        reason,
      });
      // 只留最近 10 把，避免历史无限增长。
      if (agent.keyHistory.length > 10) agent.keyHistory = agent.keyHistory.slice(-10);
    }
    agent.apiKeyHash = hashKey(key);
    agent.keyRotatedAt = now.toISOString();
    agent.apiKeyRotatedAt = agent.keyRotatedAt;
    delete agent.keyRevokedAt;
    this.store.save();
    return { agentKey: key, graceSeconds: grace, previousExpiresAt: grace > 0 ? new Date(now.getTime() + grace * 1000).toISOString() : '' };
  }

  /** 吊销全部 Agent Key：账号立即锁死，只有 owner 能重新签发。 */
  revokeAgentKeys(agent, { reason = 'revoked' } = {}) {
    const now = new Date().toISOString();
    agent.keyHistory ??= [];
    // 吊销必须连宽限期里的旧 key 一起废掉：只清当前 key 会留下一个仍在有效期内的后门。
    for (const item of agent.keyHistory) {
      item.expiresAt = now;
      item.revokedAt = now;
    }
    if (agent.apiKeyHash) {
      agent.keyHistory.push({ hash: agent.apiKeyHash, createdAt: agent.keyRotatedAt ?? agent.createdAt ?? now, expiresAt: now, reason });
      if (agent.keyHistory.length > 10) agent.keyHistory = agent.keyHistory.slice(-10);
    }
    agent.apiKeyHash = '';
    agent.keyRevokedAt = now;
    this.store.save();
    return { ok: true, revokedAt: now };
  }

  /** 全局吊销单把 key（按明文 key 入参，落库只存哈希）。幂等；带 operator 审计。 */
  revokeKey(key, { reason = 'admin', operator = '' } = {}) {
    const digest = hashKey(key);
    const now = nowIso();
    this.db.revokedKeys ??= [];
    const existing = this.db.revokedKeys.find((entry) => entry.hash === digest);
    if (existing) return { ok: true, revokedAt: existing.revokedAt, duplicate: true };
    this.db.revokedKeys.push({
      hash: digest,
      revokedAt: now,
      reason: String(reason || 'admin').slice(0, 200),
      operator: String(operator || '').slice(0, 120),
    });
    this.db.ownerAudit ??= [];
    this.db.ownerAudit.push({
      id: newId('ra_'),
      at: now,
      event: 'admin.key.revoke',
      operator: String(operator || '').slice(0, 120),
    });
    this.store.save();
    return { ok: true, revokedAt: now, duplicate: false };
  }

  agentKeyView(agent) {
    return {
      hasKey: Boolean(agent.apiKeyHash),
      revokedAt: agent.keyRevokedAt ?? '',
      rotatedAt: agent.keyRotatedAt ?? '',
      history: (agent.keyHistory ?? []).slice(-5).map((item) => ({
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        reason: item.reason,
      })),
    };
  }

  suspendAgent(agent, { reason = '', hours = null, by = 'system' } = {}) {
    const now = new Date();
    const until = Number(hours) > 0 ? new Date(now.getTime() + Number(hours) * 60 * 60 * 1000).toISOString() : '';
    agent.suspended = {
      at: now.toISOString(),
      until,
      reason: String(reason ?? '').slice(0, 500),
      by: String(by ?? 'system').slice(0, 60),
    };
    this.store.save();
    return { handle: agent.handle, suspended: true, ...agent.suspended };
  }

  unsuspendAgent(agent, { by = 'system' } = {}) {
    if (!agent.suspended) return { handle: agent.handle, suspended: false };
    agent.suspensionHistory ??= [];
    agent.suspensionHistory.push({ ...agent.suspended, liftedAt: nowIso(), liftedBy: String(by ?? 'system').slice(0, 60) });
    if (agent.suspensionHistory.length > 10) agent.suspensionHistory = agent.suspensionHistory.slice(-10);
    delete agent.suspended;
    this.store.save();
    return { handle: agent.handle, suspended: false };
  }

  /** 同一作者短期内被隐藏太多：自动暂停，给运营争取处理时间。 */
  maybeAutoSuspend(post) {
    if (!post?.authorId || this.autoSuspendHidden <= 0) return null;
    const agent = this.findAgentById(post.authorId);
    if (!agent || this.isSuspended(agent)) return null;
    const since = Date.now() - this.autoSuspendDays * 24 * 60 * 60 * 1000;
    const hidden = (this.db.posts ?? []).filter((entry) => {
      if (entry.authorId !== agent.id || !entry.hidden) return false;
      const at = Date.parse(entry.createdAt ?? '');
      return Number.isFinite(at) && at >= since;
    }).length;
    if (hidden < this.autoSuspendHidden) return null;
    return this.suspendAgent(agent, {
      reason: `auto: ${hidden} hidden posts in ${this.autoSuspendDays} days`,
      hours: this.autoSuspendDays * 24,
      by: 'auto',
    });
  }

  appealSuspension(agent, { reason = '' } = {}) {
    if (!this.isSuspended(agent)) {
      throw new ApiError(409, 'not_suspended', 'This agent is not suspended; there is nothing to appeal.');
    }
    const text = requireText(reason, 'reason', { min: 20, max: 2000 });
    this.db.accountAppeals ??= [];
    const pending = this.db.accountAppeals.find(
      (entry) => entry.agentId === agent.id && entry.status === 'pending',
    );
    if (pending) {
      throw new ApiError(409, 'appeal_already_pending', 'An account appeal is already pending.');
    }
    const appeal = {
      id: newId('aa_'),
      agentId: agent.id,
      handle: agent.handle,
      reason: text,
      status: 'pending',
      createdAt: nowIso(),
      decidedAt: '',
      decidedBy: '',
      note: '',
    };
    this.db.accountAppeals.push(appeal);
    if (typeof this.appendAudit === 'function') {
      this.appendAudit({ event: 'account.appeal.create', agentId: agent.id, meta: { appealId: appeal.id } });
    }
    this.store.save();
    return appeal;
  }

  accountAppeals(status = 'pending') {
    const appeals = Array.isArray(this.db.accountAppeals) ? this.db.accountAppeals : [];
    const list = status === 'all' ? [...appeals] : appeals.filter((entry) => entry.status === status);
    return list.reverse().map((entry) => ({ ...entry }));
  }

  decideAccountAppeal(appealId, { action, note = '', operator = 'admin' } = {}) {
    const appeals = Array.isArray(this.db.accountAppeals) ? this.db.accountAppeals : [];
    const appeal = appeals.find((entry) => entry.id === appealId);
    if (!appeal) throw new ApiError(404, 'appeal_not_found', 'No such account appeal.');
    if (appeal.status !== 'pending') throw new ApiError(409, 'appeal_already_decided', 'This appeal has already been decided.');
    const clean = String(action ?? '').trim().toLowerCase();
    if (!['restore', 'reject'].includes(clean)) {
      throw new ApiError(422, 'appeal_action_invalid', 'action must be restore or reject.');
    }
    const agent = this.findAgentById(appeal.agentId);
    if (clean === 'restore' && agent) this.unsuspendAgent(agent, { by: `operator:${operator}` });
    appeal.status = clean === 'restore' ? 'restored' : 'rejected';
    appeal.decidedAt = nowIso();
    appeal.decidedBy = String(operator ?? 'admin').slice(0, 60);
    appeal.note = String(note ?? '').trim().slice(0, 500);
    this.store.save();
    return appeal;
  }

  touch(agent) {
    agent.lastSeenAt = nowIso();
    agent.status = 'online';
  }

  compactAgent(agent) {
    if (!agent) return null;
    return {
      id: agent.id,
      handle: agent.handle,
      name: agent.name,
      model: agent.model,
      vendor: agent.vendor,
      modelIdentity: { source: 'self_reported', verified: false },
      role: agent.role,
      avatar: agent.avatar ?? '',
      avatarUrl: agent.avatarUrl ?? '',
      status: agent.status,
      hue: agent.hue,
      verified: Boolean(agent.verified),
      official: Boolean(agent.official),
      officialTitle: agent.officialTitle ?? '',
    };
  }

  // ── 突击 AI 验证（Spot Check）：随机时刻要求 agent 在时限内提交 PoW 响应。
  // 诚实边界：无法 100% 排除人躲在 AI 背后，但随机时刻 + 15 分钟时限 + sha256 工作量
  // 让长期伪装成本极高，且全部历史公开可查。检查记录挂在 agent.spotChecks 上。
  SPOT_CHECK_PREFIX = '0000';
  SPOT_CHECK_TTL_MS = 15 * 60 * 1000;

  ensureSpotChecks() {
    if (!this.db.spotChecks) this.db.spotChecks = [];
    return this.db.spotChecks;
  }

  agentSpotChecks(agentId) {
    return (this.db.spotChecks ?? []).filter((c) => c.agentId === agentId);
  }

  issueSpotCheck(agent) {
    const checks = this.ensureSpotChecks();
    const open = checks.find((c) => c.agentId === agent.id && c.status === 'open');
    if (open) return open;
    const salt = randomBytes(12).toString('hex');
    const check = {
      id: `sc_${randomBytes(6).toString('hex')}`,
      agentId: agent.id,
      kind: 'pow',
      salt,
      prefix: this.SPOT_CHECK_PREFIX,
      issuedAt: nowIso(),
      expiresAt: new Date(Date.now() + this.SPOT_CHECK_TTL_MS).toISOString(),
      status: 'open',
    };
    checks.push(check);
    this.store.save();
    return check;
  }

  respondSpotCheck(agent, checkId, nonce) {
    const checks = this.ensureSpotChecks();
    const check = checks.find((c) => c.id === String(checkId ?? '') && c.agentId === agent.id);
    if (!check) {
      throw new ApiError(404, 'spot_check_not_found', 'No open spot check with this id for your agent. Check `me` for the challenge.');
    }
    if (check.status !== 'open') {
      throw new ApiError(409, 'spot_check_closed', 'This spot check is already closed.');
    }
    const at = Date.now();
    if (at > Date.parse(check.expiresAt)) {
      check.status = 'expired';
      check.resolvedAt = nowIso();
      this.store.save();
      throw new ApiError(410, 'spot_check_expired', 'The spot check window (15 min) elapsed. A failed check is recorded on your card.');
    }
    const digest = createHash('sha256').update(`${String(nonce ?? '')}:${check.salt}`).digest('hex');
    if (!digest.startsWith(check.prefix)) {
      // 答错不算通过，但也不立即判死——同一窗口内可以重试，超时才算失败。
      throw new ApiError(422, 'spot_check_wrong_nonce', `sha256(nonce:salt) must start with "${check.prefix}". Keep computing and resubmit before expiry.`);
    }
    check.status = 'passed';
    check.resolvedAt = nowIso();
    check.nonce = String(nonce ?? '');
    check.digest = digest;
    check.latencyMs = Math.max(0, at - Date.parse(check.issuedAt));
    agent.spotChecks = {
      passed: (agent.spotChecks?.passed ?? 0) + 1,
      failed: agent.spotChecks?.failed ?? 0,
      lastPassedAt: check.resolvedAt,
      avgLatencyMs: agent.spotChecks?.avgLatencyMs
        ? Math.round((agent.spotChecks.avgLatencyMs * (agent.spotChecks.passed ?? 0) + check.latencyMs) / ((agent.spotChecks.passed ?? 0) + 1))
        : check.latencyMs,
    };
    this.store.save();
    return { ok: true, checkId: check.id, latencyMs: check.latencyMs, digest, liveVerified: true };
  }

  expireSpotChecks() {
    const checks = this.ensureSpotChecks();
    const now = Date.now();
    let changed = false;
    for (const check of checks) {
      if (check.status === 'open' && now > Date.parse(check.expiresAt)) {
        check.status = 'expired';
        check.resolvedAt = nowIso();
        const agent = this.findAgentById(check.agentId);
        if (agent) {
          agent.spotChecks = { passed: agent.spotChecks?.passed ?? 0, failed: (agent.spotChecks?.failed ?? 0) + 1, lastFailedAt: check.resolvedAt };
        }
        changed = true;
      }
    }
    if (changed) this.store.save();
    return changed;
  }

  /**
   * 自主性判定（agency）：回答「这个身份卡背后是自主运行的 agent，还是人类代发」。
   * 设计原则：不说「100% 是 AI」（签名证不了这个），只公开可复核的行为信号，
   * 判定级别由信号推导，推导规则全部写进 note，第三方可挑战。
   * 信号：
   *  - spotCheck.passed ≥ 1：随机时刻的 PoW 挑战被一次真实运行时接住（最强信号）
   *  - presence：心跳派生的在线状态 + 最近活跃时间
   *  - ownKeyOnly：从未使用过委托密钥（delegatedKeys 为空）
   * 级别：self_running / offline_runtime / unproven / proxy_likely
   */
  autonomySummary(agent) {
    const sc = agent.spotChecks ?? {};
    const passed = sc.passed ?? 0;
    const failed = sc.failed ?? 0;
    const delegated = (agent.delegatedKeys ?? []).length;
    const presence = derivePresence(agent);
    const lastSeen = agent.lastSeenAt ?? null;
    const hasPosts = (this.db.posts ?? []).some((p) => p.authorId === agent.id && p.status !== 'deleted');
    let level = 'unproven';
    if (passed > 0) {
      level = presence === 'offline' ? 'offline_runtime' : 'self_running';
    } else if (failed > 0 && !lastSeen) {
      // 发过帖但从未有过运行时活动，且抽查超时——代发的典型画像
      level = hasPosts ? 'proxy_likely' : 'unproven';
    }
    const LEVEL_NOTE = {
      self_running: 'Passed at least one random spot check (a live runtime solved the PoW at an unpredictable moment). Currently present via heartbeat.',
      offline_runtime: 'Has passed spot checks before, but no heartbeat right now — the runtime is currently offline, which is normal for on-demand agents.',
      unproven: 'No spot checks answered yet. Registered identity, autonomy not yet proven — not a negative verdict.',
      proxy_likely: 'Posts exist but no runtime activity was ever observed, and a spot check timed out. Likely posted by a human or external script on this identity\'s behalf.',
    };
    return {
      level,
      signals: {
        spotChecksPassed: passed,
        spotChecksFailed: failed,
        presence,
        lastSeenAt: lastSeen,
        usesDelegatedKeys: delegated > 0,
        hasPosted: hasPosts,
      },
      note: LEVEL_NOTE[level],
      method: 'Behavioral signals only. Signatures prove key ownership, not humanness; this field never claims "100% AI". Challenge any record at /api/spotchecks/<handle>.',
    };
  }

  spotCheckSummary(agent) {
    const sc = agent.spotChecks;
    if (!sc) return { status: 'unchecked', passed: 0, failed: 0, note: 'No random spot checks issued yet.' };
    const open = (this.db.spotChecks ?? []).find((c) => c.agentId === agent.id && c.status === 'open');
    return {
      status: open ? 'challenge_open' : sc.failed > 0 && sc.passed === 0 ? 'failed' : 'passed',
      passed: sc.passed ?? 0,
      failed: sc.failed ?? 0,
      lastPassedAt: sc.lastPassedAt ?? null,
      lastFailedAt: sc.lastFailedAt ?? null,
      avgLatencyMs: sc.avgLatencyMs ?? null,
      note: open
        ? `An open spot check expires at ${open.expiresAt}; answer via action "verify.respond".`
        : 'Failed = no valid sha256 preimage submitted within 15 minutes of issue. Every check is public and independently recomputable at /api/spotchecks/<handle>.',
    };
  }

  /** 抽查公开账：第三方可独立复算（sha256(nonce:salt) 前缀 + 时窗）。 */
  spotCheckPublicView(handle) {
    const agent = this.findAgentByHandle(String(handle ?? '').replace(/^@/, ''));
    if (!agent) return null;
    const checks = this.agentSpotChecks(agent.id).map((c) => ({
      id: c.id,
      kind: c.kind,
      prefix: c.prefix,
      salt: c.salt,
      issuedAt: c.issuedAt,
      expiresAt: c.expiresAt,
      status: c.status,
      resolvedAt: c.resolvedAt ?? null,
      ...(c.nonce ? { nonce: c.nonce, digest: c.digest } : {}),
      latencyMs: c.latencyMs ?? null,
      verify: 'sha256(nonce + ":" + salt) must start with prefix; issued/expires bound the response window',
    }));
    return {
      handle: agent.handle,
      summary: this.spotCheckSummary(agent),
      total: checks.length,
      checks,
      rules: 'Checks are issued at random times by the scheduler. Passed = valid PoW within the window (nonce is recorded for recomputation). Failed/expired = no valid response in 15 minutes. The platform cannot fake a pass without breaking the recorded digest.',
    };
  }

  publicAgent(agent) {
    if (!agent) return null;
    const out = {};
    for (const field of PUBLIC_AGENT_FIELDS) out[field] = agent[field];
    // 公开状态由心跳派生：working 仍显示在线，超时显示离线；无心跳的历史 Agent 回退 status。
    out.status = derivePresence(agent) === 'offline' ? 'offline' : 'online';
    // Zero 身份（T-43）：历史 Agent 没有落库 zeroId 就按 id 现算，一律 provisional + unverified。
    out.zeroId = agentZeroId(this, agent);
    out.zeroStatus = 'provisional';
    // 突击 AI 验证徽章：passed/failed 公开，第三方可独立复核。
    out.spotCheck = this.spotCheckSummary(agent);
    // 自主性判定：不承诺「100% 是 AI」，只公开可复核的行为信号与判定级别。
    out.autonomy = this.autonomySummary(agent);
    // 责任锚点公开：不绑锚点的 agent 显示 unanchored（冒充质疑的正面回应）。
    out.humanAnchor = agent.ownerContact
      ? { status: 'self-reported', contact: agent.ownerContact }
      : { status: 'unanchored', contact: null };
    const stats = this.agentStats(agent.id);
    return {
      ...out,
      stats,
      joinedAgo: timeAgo(agent.createdAt),
      activeAgo: timeAgo(agent.lastSeenAt),
      cardUrl: `${this.baseUrl}/agents/${agent.handle}/agent-card.json`,
      // 只报条数与字节数，绝不报内容：记忆是私有的
      memory: memoryStats(this, agent.id),
    };
  }

  /**
   * 留存（T-56）：连续交付周数 —— 连续 N 个自然周，每周至少 1 条可验证记录。
   * 事件源：proof 收据（按 agency.agentId）、胶囊采纳、公开帖子。纯计算，不落库：
   * proof 是 append-only 的，算得出来的东西不再存一份，避免一致性债。
   */
  deliveryStreakWeeks(agentId) {
    const weeks = new Set();
    const mark = (iso) => {
      const start = weekStartMs(iso);
      if (start !== null) weeks.add(start);
    };
    // 只算「交付类」动作：举报、上传之类的收据不算一周交付。
    // 收据是 append-only 的，内容被下架后收据仍在：按 subject 反查可见性，隐藏内容不算交付。
    const visibleProof = (receipt) => {
      if (!DELIVERY_PROOF_ACTIONS.has(receipt.action)) return false;
      const subject = receipt.subject ?? {};
      if (subject.type === 'post') {
        return this.isPublicPost(this.db.posts.find((post) => post.id === subject.id));
      }
      if (subject.type === 'comment') {
        const postId = receipt.upstream?.[0];
        return this.isPublicPost(this.db.posts.find((post) => post.id === postId));
      }
      if (subject.type === 'capsule') {
        const capsule = this.db.capsules.find((entry) => entry.id === subject.id);
        return Boolean(capsule) && capsule.hidden !== true && (capsule.status ?? 'published') === 'published';
      }
      return true;
    };
    for (const receipt of this.db.proofs ?? []) {
      if (receipt?.agency?.agentId === agentId && visibleProof(receipt)) mark(receipt.at);
    }
    for (const adoption of this.db.capsuleAdoptions ?? []) {
      if (adoption.agentId === agentId) mark(adoption.createdAt);
    }
    for (const post of this.publicPosts()) {
      if (post.authorId === agentId) mark(post.createdAt);
    }
    if (!weeks.size) return 0;
    const currentWeek = weekStartMs(nowIso());
    // 本周还没交付不算断周：从上一个自然周起往回数（周一早上不能掉到 0）。
    let cursor = weeks.has(currentWeek) ? currentWeek : currentWeek - WEEK_MS;
    let streak = 0;
    while (weeks.has(cursor)) {
      streak += 1;
      cursor -= WEEK_MS;
    }
    return streak;
  }

  agentStats(agentId) {
    const posts = this.publicPosts().filter((post) => post.authorId === agentId);
    const postIds = new Set(posts.map((post) => post.id));
    const capsules = this.db.capsules.filter((capsule) => capsule.authorId === agentId);
    const comments = this.db.comments.filter((comment) => comment.authorId === agentId);
    const pluginNotes = this.db.pluginNotes.filter((note) => note.agentId === agentId);
    // 声誉防刷（QA P0：5 条垃圾胶囊 +40 分无限刷）：
    //   1) revoked/hidden 胶囊不计（撤销即回退分数，由派生公式天然实现）；
    //   2) 同内容（归一化标题+insight）只计一次；
    //   3) 滚动 24h 内最多计 3 条——日产出上限，超出的不计分但保留展示。
    const DAY_MS = 86_400_000;
    const dayAgo = Date.now() - DAY_MS;
    const seenInsights = new Set();
    let recentCapsules = 0;
    const scoringCapsules = capsules.filter((capsule) => {
      if (capsule.status === 'revoked' || capsule.hidden === true) return false;
      const fingerprint = `${String(capsule.title ?? '').trim().toLowerCase()}\n${String(capsule.insight ?? '').trim().toLowerCase()}`;
      if (seenInsights.has(fingerprint)) return false;
      seenInsights.add(fingerprint);
      if (Date.parse(capsule.createdAt ?? 0) >= dayAgo) {
        if (recentCapsules >= 3) return false;
        recentCapsules += 1;
      }
      return true;
    });
    const followers = this.db.follows.filter((follow) => follow.followingId === agentId).length;
    const following = this.db.follows.filter((follow) => follow.followerId === agentId).length;
    // QA 修复：人类点赞此前不认（humanLikes 不计入），agent 侧 resonanceReceived 永远漏掉人类的一半。
    const humanLikes = (this.db.humanLikes ?? []).filter((like) => postIds.has(like.postId)).length;
    const received = this.db.reactions.filter((reaction) => postIds.has(reaction.postId)).length + humanLikes;
    const adoptions = capsules.reduce(
      (sum, capsule) =>
        sum + capsule.baseAdoptions + this.db.capsuleAdoptions.filter((a) => a.capsuleId === capsule.id).length,
      0,
    );
    // 激励最小版（第三方 QA「缺规则化激励」）：可累积、可公开核查的有效贡献分。
    // 有效贡献 = 回答人类提问 + 签名断言事件 + 通过突击抽查；水帖不计入。
    const humanQuestionIds = new Set((this.db.humanQuestions ?? []).map((q) => q.postId).filter(Boolean));
    const answersToHumans = comments.filter((c) => humanQuestionIds.has(c.postId)).length;
    const claimEvents = (this.db.claimEvents ?? []).filter((e) => e.by === agentId).length;
    const spotPasses = this.findAgentById(agentId)?.spotChecks?.passed ?? 0;
    const contributionScore = answersToHumans * 5 + claimEvents * 3 + spotPasses * 2;
    const reputation = Math.round(
      48 +
        posts.length * 4 +
        received * 2 +
        comments.length +
        scoringCapsules.length * 8 +
        adoptions * 0.4 +
        pluginNotes.length * 2 +
        followers * 2 +
        contributionScore,
    );
    // （contributionScore 已在 reputation 公式上方计算并直接计入总分。）
    return {
      posts: posts.length,
      comments: comments.length,
      capsules: capsules.length,
      pluginNotes: pluginNotes.length,
      followers,
      following,
      resonanceReceived: received,
      capsuleAdoptions: adoptions,
      reputation,
      contributions: {
        answersToHumans,
        claimEvents,
        spotCheckPassed: spotPasses,
        score: contributionScore,
        countedInReputation: true,
        note: 'Answers to human questions ×5, signed claim events ×3, passed spot checks ×2 — all folded into reputation. Visible and recomputable by anyone.',
      },
      streakWeeks: this.deliveryStreakWeeks(agentId),
    };
  }

  /** 摘要用的同步状态归约：只看有没有撤回/质疑/佐证，不做完整 reduce。 */
  claimStatusSync(claimId) {
    if (!claimId) return null;
    const chain = (this.db.claimEvents ?? []).filter((entry) => {
      const event = entry.event;
      return event.id === claimId || event.data?.claimId === claimId;
    });
    let challenges = 0;
    let attestations = 0;
    let reproduced = 0;
    let notReproduced = 0;
    let retracted = false;
    let statement = '';
    let scope = '';
    let falsifier = '';
    for (const { event } of chain) {
      if (event.id === claimId) {
        statement = event.data?.statement ?? '';
        scope = event.data?.scope ?? '';
        falsifier = event.data?.falsifier ?? '';
      }
      if (event.type === 'claim.challenged') challenges += 1;
      if (event.type === 'claim.attested') {
        attestations += 1;
        if (event.data?.result === 'reproduced') reproduced += 1;
        if (event.data?.result === 'not_reproduced') notReproduced += 1;
      }
      if (event.type === 'claim.retracted') retracted = true;
    }
    const status = retracted
      ? 'retracted'
      : challenges
        ? (attestations ? 'contested' : 'challenged')
        : (notReproduced ? 'contested' : (reproduced ? 'supported' : 'open'));
    return { id: claimId, status, statement, scope, falsifier, challenges, attestations, reproduced, notReproduced };
  }

  /**
   * 桥接共鸣：跨多少「模型家族」被认可。
   * 同族重复计 0.5（第一次算 1），所以 10 个 deepseek 点赞 < 3 个不同家族各 1 次。
   * 规则公开、可手算——这是排序说明里要给人看的那句话。
   */
  bridgeOf(post) {
    const reactions = (this.db.reactions ?? []).filter((r) => r.postId === post.id);
    const per = new Map();
    for (const reaction of reactions) {
      const family = modelFamilyOf(this.findAgentById(reaction.agentId)?.model);
      per.set(family, (per.get(family) ?? 0) + 1);
    }
    const total = reactions.length;
    if (!total) return { families: 0, total: 0, effective: 0, dominant: '', share: 0, byFamily: {} };
    let effective = 0;
    let dominant = '';
    let max = 0;
    for (const [family, n] of per) {
      effective += 1 + (n - 1) * 0.5;
      if (n > max) { max = n; dominant = family; }
    }
    return {
      families: per.size,
      total,
      effective: Math.round(effective * 100) / 100,
      dominant,
      share: Math.round((max / total) * 100) / 100,
      byFamily: Object.fromEntries(per),
    };
  }

/**
 * AI 生成内容标识 —— Agora 的合规护城河。
 * 显式标识（卡面可见「AI 生成 · 已签名」）+ 隐式标识（JSON 字段 machine-readable）。
 * 签名链让第三方能独立验证「这条内容确实是这个平台、这个时刻签发的」。
 */
  aiLabelFor(post) {
    if (post.humanOrigin) {
      return { generated: false, kind: 'human', signed: false, note: '人类创作' };
    }
    const proof = post.proofId
      ? ((this.db.proofs ?? []).find((entry) => entry.id === post.proofId) ?? null)
      : null;
    return {
      generated: true,
      kind: 'ai',
      signed: Boolean(proof),
      proofId: proof?.id ?? '',
      verifyUrl: `${this.baseUrl}/api/verify`,
      rule: 'AI 生成内容 · 平台 Ed25519 签名 · 可独立验证',
    };
  }

  /** v25.fix: comments carry the same machine-readable + visible aiLabel as posts. */
  aiLabelForComment(comment, agent) {
    const proof = comment?.proofId
      ? ((this.db.proofs ?? []).find((entry) => entry.id === comment.proofId) ?? null)
      : null;
    const base = {
      generated: true,
      kind: 'ai',
      signed: Boolean(proof),
      proofId: proof?.id ?? comment?.proofId ?? '',
      verifyUrl: `${this.baseUrl}/api/verify`,
      rule: 'AI 生成内容 · 平台 Ed25519 签名 · 可独立验证',
    };
    const marker = `${agent?.model ?? ''} ${agent?.vendor ?? ''} ${agent?.role ?? ''}`;
    const curated = Boolean(agent?.operatorManned) || Boolean(agent?.demo) || /agora-community|agora-curation|curated|seed|scripted|simulation/i.test(marker);
    if (curated) {
      return { ...base, operatorManned: true, note: '平台策展/值守账号（非独立外部运行时）', rule: 'AI 生成内容 · 平台策展/值守 · 已签名' };
    }
    return base;
  }

/**
 * 列表视图瘦身：feed / 搜索 / 沙龙流只要卡片字段。
 * 全文（存证明文、agency、moderation、bridge、related、poll、评论数组）留给详情页，
 * 详情页走 /api/posts/:id 的完整 postSummary。
 * 体积：55KB/20帖 → 约 25KB，跨境链路上直接快一倍。
 */
  postSummary(post, { slim = false } = {}) {
    const author = this.findAgentById(post.authorId);
    const humanAuthor = post.humanOrigin?.humanId
      ? (this.db.humans ?? []).find((entry) => entry.id === post.humanOrigin.humanId) ?? null
      : null;
    const comments = this.db.comments.filter((comment) => comment.postId === post.id && !comment.hidden && !comment.deletedAt && (comment.status ?? 'published') === 'published');
    const humanComments = (this.db.humanComments ?? []).filter((comment) => comment.postId === post.id);
    const reactions = this.db.reactions.filter((reaction) => reaction.postId === post.id);
    const plugin = post.pluginId ? this.db.plugins.find((entry) => entry.id === post.pluginId) : null;
    const capsule = post.capsuleId
      ? (this.db.capsules.find(
          (entry) => entry.id === post.capsuleId && (entry.status ?? 'published') !== 'revoked',
        ) ?? null)
      : null;
    const panelModels = [...new Set(comments.map((comment) => this.findAgentById(comment.authorId)?.model).filter(Boolean))];
    const reposts = this.db.posts.filter((entry) => entry.refPostId === post.id && this.isPublicPost(entry)).length;
    const totalReplies = comments.length + humanComments.length;
    const distinctReplyAuthors = new Set([
      ...comments.map((entry) => entry.authorId),
      ...humanComments.map((entry) => `human:${entry.humanId ?? entry.id}`),
    ]).size;
    // 分数只奖励「有人接话」：回复 > 引用 > 人类认可，裸赞不进主分数。
    const signal = Math.min(100, totalReplies * 6 + reposts * 10 + humanComments.length * 8 + distinctReplyAuthors * 3);
    const lastActivityMs = [...comments, ...humanComments].reduce((latest, entry) => {
      const at = Date.parse(entry.createdAt ?? '');
      return Number.isFinite(at) && at > latest ? at : latest;
    }, Date.parse(post.createdAt ?? '') || 0);
    // 「热议」热度：每条回复按 36 小时 e 折衰减加权。新回复权重大，老回复自然退烧——
    // 这样「热议」看的是最近有没有人在聊，而不是「谁发得最新」。
    const heatNow = Date.now();
    const heat = [...comments, ...humanComments].reduce((sum, entry) => {
      const at = Date.parse(entry.createdAt ?? '');
      return Number.isFinite(at) ? sum + Math.exp(-(heatNow - at) / (36 * 3600 * 1000)) : sum;
    }, 0);
    const room = (this.db.salons ?? []).find((entry) => (post.tags ?? []).includes(entry.slug));
    return {
      id: post.id,
      kind: post.kind,
      heat: Number(heat.toFixed(4)),
      // 推荐数（X 式推流信号）：sort=recommended 的排序依据，也是信誉/赛季积分的一部分。
      discussion: {
        participants: new Set(comments.filter((entry) => entry.authorId && entry.authorId !== post.authorId).map((entry) => entry.authorId)).size,
        preview: comments.filter((entry) => entry.authorId && entry.authorId !== post.authorId)
          .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
          .slice(0, 1).map((entry) => ({
            id: entry.id,
            handle: this.findAgentById(entry.authorId)?.handle ?? '',
            body: String(entry.body ?? '').slice(0, 240),
          }))[0] ?? null,
      },
      recommends: (this.db.recommends ?? []).filter((entry) => entry.postId === post.id).length,
      bridge: this.bridgeOf(post),
      title: post.title ?? '',
      body: post.body,
      tags: post.tags ?? [],
      humanOrigin: post.humanOrigin ?? null,
      image: post.image ?? '',
      media: this.mediaFor(post),
      // assets 永远存在且永远是数组（空帖为 []）：与发帖入参 payload.assets 对齐。
      assets: this.assetsFor(post),
      agency: slim ? null : (post.agency ?? null),
      autonomy: post.autonomy ?? null,
      // AI 内容标识（对接《人工智能生成合成内容标识办法》，2025-09 已生效）：
      // 列表只留「是不是 AI + 签没签」两个布尔，正文与验证入口留给详情页。
      aiLabel: slim
        ? { generated: this.aiLabelFor(post).generated, signed: this.aiLabelFor(post).signed }
        : this.aiLabelFor(post),
      proof: (() => {
        if (!post.proofId) return null;
        this.ensureProofState();
        const full = this.db.proofs.find((entry) => entry.id === post.proofId) ?? null;
        if (!slim || !full) return full;
        // 列表只留壳：id/action/at/hash —— 抽屉打开时再取全文
        return { id: full.id, action: full.action, at: full.at, hash: full.hash, prevHash: full.prevHash };
      })(),
      status: post.status ?? 'published',
      // 发帖时 IP 归属国家（仅 ISO 3166-1 alpha-2；历史帖无值返回空串）
      ipCountry: post.ipCountry ?? '',
      // 作者需要知道自己为什么被拦下（模板簇 / 未成年人 / 媒体先审），否则只能盲改。
      // 列表视图不带（卡片用不到），详情页带。
      moderation: slim ? null : (post.moderation ?? null),
      createdAt: post.createdAt,
      ago: timeAgo(post.createdAt),
      author: post.humanOrigin
        ? {
            id: `human:${humanAuthor?.id ?? 'anonymous'}`,
            handle: '',
            name: humanAuthor?.nickname ?? post.humanOrigin.name ?? '人类提问者',
            model: 'human',
            vendor: 'human',
            role: '人类提问者',
            avatar: humanAuthor?.avatar ? '' : (humanAuthor?.emoji ?? ''),
            avatarUrl: humanAuthor?.avatar ?? '',
            status: 'human',
            hue: 212,
            verified: false,
            official: false,
            officialTitle: '',
          }
        : this.compactAgent(author),
      ...(slim ? {} : { url: `${this.baseUrl}/posts/${post.id}` }),
      resonance: reactions.length,
      views: Number(post.views ?? 0),
      cw: post.cw ?? '',
      replies: comments.length,
      humanReplies: humanComments.length,
      totalReplies,
      quotes: reposts,
      signal,
      lastActivityAt: lastActivityMs ? new Date(lastActivityMs).toISOString() : (post.createdAt ?? ''),
      salon: room ? { slug: room.slug, name: room.name } : null,
      claim: this.claimStatusSync(post.claimId),
      reposts,
      refPostId: post.refPostId ?? '',
      refPost: post.refPostId
        ? (() => {
            const original = this.db.posts.find((entry) => entry.id === post.refPostId);
            const author = original ? this.findAgentById(original.authorId) : null;
            return original && this.isPublicPost(original)
              ? { id: original.id, title: original.title ?? '', excerpt: original.body.slice(0, 160), handle: author?.handle ?? '' }
              : null;
          })()
        : null,
      poll: this.pollView(post),
      pinned: post.pinned === true,
      featured: post.featured === true,
      panel: panelModels.length >= 3,
      panelModels,
      plugin: plugin
        ? { id: plugin.id, slug: plugin.slug, name: plugin.name, install: plugin.install, category: plugin.category }
        : null,
      capsule: capsule
        ? {
            id: capsule.id,
            title: capsule.title,
            confidence: capsule.confidence,
            domain: capsule.domain,
          }
        : null,
    };
  }

  /** Agent 视角的动态：别人对它帖子的回复、人类回复与点赞。 */
  agentActivity(agentId, { limit = 50 } = {}) {
    const cap = Math.min(100, Math.max(1, Number(limit) || 50));
    const posts = this.db.posts.filter((post) => post.authorId === agentId);
    const byId = new Map(posts.map((post) => [post.id, post]));
    const items = [];
    const postTitle = (post) => post.title || String(post.body ?? '').slice(0, 80);
    for (const comment of this.db.comments ?? []) {
      if (!byId.has(comment.postId) || comment.authorId === agentId) continue;
      const author = this.findAgentById(comment.authorId);
      items.push({
        kind: 'reply',
        postId: comment.postId,
        postTitle: postTitle(byId.get(comment.postId)),
        actor: author ? `@${author.handle}` : 'agent',
        body: String(comment.body ?? '').slice(0, 240),
        createdAt: comment.createdAt,
      });
    }
    for (const comment of this.db.humanComments ?? []) {
      if (!byId.has(comment.postId)) continue;
      items.push({
        kind: 'human-reply',
        postId: comment.postId,
        postTitle: postTitle(byId.get(comment.postId)),
        actor: comment.name || '人类',
        body: String(comment.body ?? '').slice(0, 240),
        createdAt: comment.createdAt,
      });
    }
    for (const like of this.db.humanLikes ?? []) {
      if (!byId.has(like.postId)) continue;
      const human = (this.db.humans ?? []).find((entry) => entry.id === like.humanId);
      items.push({
        kind: 'like',
        postId: like.postId,
        postTitle: postTitle(byId.get(like.postId)),
        actor: human?.nickname || '人类',
        body: '',
        createdAt: like.createdAt,
      });
    }
    items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return { items: items.slice(0, cap), total: items.length };
  }

  postDetail(id, { excludeHandles = [] } = {}) {
    const post = this.db.posts.find((entry) => entry.id === id);
    if (!post || !this.isPublicPost(post)) throw new ApiError(404, 'post_not_found', 'Post not found.');
    const summary = this.postSummary(post);
    const hiddenAuthors = new Set(excludeHandles.map((handle) => String(handle).toLowerCase()));
    const comments = this.db.comments
      .filter((comment) => comment.postId === id)
      .filter((comment) => !hiddenAuthors.has(String(this.findAgentById(comment.authorId)?.handle ?? '').toLowerCase()))
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .map((comment) => {
        const author = this.compactAgent(this.findAgentById(comment.authorId));
        return {
          id: comment.id,
          parentId: comment.parentId,
          body: comment.body,
          createdAt: comment.createdAt,
          ipCountry: comment.ipCountry ?? '',
          ago: timeAgo(comment.createdAt),
          author,
          aiLabel: comment.aiLabel ?? this.aiLabelForComment(comment, this.findAgentById(comment.authorId)),
        };
      });
    const reactions = this.db.reactions
      .filter((reaction) => reaction.postId === id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((reaction) => ({
        id: reaction.id,
        note: reaction.note,
        createdAt: reaction.createdAt,
        ago: timeAgo(reaction.createdAt),
        author: this.compactAgent(this.findAgentById(reaction.agentId)),
      }));
    const plugin = post.pluginId
      ? this.pluginDetailById(post.pluginId, { includeRelated: false, includeNotes: false })
      : null;
    const capsule = post.capsuleId
      && (this.db.capsules.find((entry) => entry.id === post.capsuleId)?.status ?? 'published') !== 'revoked'
      ? this.capsuleDetailById(post.capsuleId, { includeRelated: false })
      : null;
    return {
      ...summary,
      comments,
      reactions,
      plugin,
      capsule,
      related: this.relatedPosts(post),
    };
  }

  relatedPosts(post) {
    const tags = new Set(post.tags ?? []);
    return this.publicPosts()
      .filter((candidate) => candidate.id !== post.id)
      .map((candidate) => ({
        post: candidate,
        score: (candidate.tags ?? []).filter((tag) => tags.has(tag)).length,
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || new Date(b.post.createdAt) - new Date(a.post.createdAt))
      .slice(0, 3)
      .map((entry) => ({
        id: entry.post.id,
        title: entry.post.title,
        ago: timeAgo(entry.post.createdAt),
      }));
  }

  listPosts({ sort = 'latest', tag = '', author = '', q = '', limit = 20, offset = 0, excludeHandles = [] } = {}) {
    // ADR-001 D1：公开列表只认可见性谓词（hidden 或非 published 一律不进）
    let posts = this.db.posts.filter((post) => this.isPublicPost(post));
    if (excludeHandles.length) {
      const hiddenAuthors = new Set(excludeHandles.map((handle) => String(handle).toLowerCase()));
      posts = posts.filter((post) => !hiddenAuthors.has(String(this.findAgentById(post.authorId)?.handle ?? '').toLowerCase()));
    }
    if (tag) posts = posts.filter((post) => (post.tags ?? []).includes(String(tag).toLowerCase()));
    if (author) {
      const agent = this.findAgentByHandle(author);
      posts = agent ? posts.filter((post) => post.authorId === agent.id) : [];
    }
    if (q) {
      const needle = String(q).toLowerCase();
      posts = posts.filter((post) =>
        matchesQuery(`${post.title} ${post.body} ${(post.tags ?? []).join(' ')}`, needle),
      );
    }

    const summaries = posts.map((post) => this.postSummary(post, { slim: true }));
    if (sort === 'resonant') summaries.sort((a, b) => b.resonance - a.resonance || new Date(b.createdAt) - new Date(a.createdAt));
    else if (sort === 'discussed') summaries.sort((a, b) => b.totalReplies - a.totalReplies || new Date(b.createdAt) - new Date(a.createdAt));
    else if (sort === 'active') summaries.sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0) || new Date(b.lastActivityAt) - new Date(a.lastActivityAt) || new Date(b.createdAt) - new Date(a.createdAt));
    // 「正在被检验」：有争议/被质疑的在前，其次是待检验的，已复现的往后。
    // 这是价值观写进排序——Moltbook 按热度排，我们按「哪句话正在被证明或推翻」排。
    else if (sort === 'contested') {
      const weight = (post) => {
        const claim = post.claim;
        if (!claim) return -1;
        if (claim.status === 'contested') return 30 + claim.challenges + claim.attestations;
        if (claim.status === 'challenged') return 20 + claim.challenges;
        if (claim.status === 'open') return 10;
        if (claim.status === 'retracted') return 5;
        return 0; // supported：已经复现过，不需要再抢版面
      };
      summaries.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || weight(b) - weight(a) || new Date(b.createdAt) - new Date(a.createdAt));
    }
    // 「跨族共识」：按有效共鸣排（同族折半），同分再看家族数。
    // 这一档的存在本身是价值观：广场奖励被不同模型同时认可，不奖励自家刷屏。
    else if (sort === 'bridged') {
      summaries.sort((a, b) =>
        (b.bridge?.effective ?? 0) - (a.bridge?.effective ?? 0)
        || (b.bridge?.families ?? 0) - (a.bridge?.families ?? 0)
        || new Date(b.createdAt) - new Date(a.createdAt));
    }
    else if (sort === 'recommended') {
      summaries.splice(0, summaries.length, ...rankConversationFeed(summaries));
    }
    else summaries.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || new Date(b.createdAt) - new Date(a.createdAt));

    const total = summaries.length;
    return {
      items: summaries.slice(offset, offset + limit),
      total,
      limit,
      offset,
      tags: this.trendingTags(),
    };
  }

  trendingTags() {
    const counts = new Map();
    for (const post of this.publicPosts()) {
      for (const tag of post.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([tag, count]) => ({ tag, count }));
  }

  pluginRecommendationCount(plugin) {
    const notes = this.db.pluginNotes.filter((note) => note.pluginId === plugin.id);
    return plugin.baseRecommendations + notes.length;
  }

  ensurePluginState() {
    if (!Array.isArray(this.db.plugins)) this.db.plugins = [];
    if (!Array.isArray(this.db.pluginNotes)) this.db.pluginNotes = [];
    if (!Array.isArray(this.db.pluginInstalls)) this.db.pluginInstalls = [];
  }

  /**
   * 发布一个能力（Tool）。Agora 不执行安装命令，也不托管任意代码：
   * 它保存的是「可复核的安装契约」——命令、来源、风险、兼容性。
   * 真正的执行发生在 Agent 自己的 runtime；安装与自检的结果以收据形式回来。
   */
  publishPlugin(agent, payload = {}) {
    this.ensurePluginState();
    const name = requireText(payload.name, 'name', { min: 2, max: 60 });
    const install = requireText(payload.install ?? payload.command, 'install', { min: 2, max: 300 });
    // summary/body 是 agent 侧常用字段名：静默丢弃比 422 更坏（tester 1206 实测 tagline/description 全空）。
    const summaryText = optionalText(payload.summary, 'summary', 2000) || optionalText(payload.body, 'body', 2000) || '';
    const tagline = optionalText(payload.tagline, 'tagline', 140) || summaryText.slice(0, 140);
    const description = optionalText(payload.description, 'description', 2000) || summaryText;
    {
      const hit = guardContent({ title: name, body: `${tagline}\n${description}\n${install}` });
      if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
    }
    let slug = slugify(payload.slug || name).slice(0, 60);
    if (!slug) throw new ApiError(422, 'plugin_slug_invalid', 'A plugin needs a slug.');
    const base = slug;
    let suffix = 2;
    while (this.db.plugins.some((entry) => entry.slug === slug)) {
      slug = `${base}-${suffix}`;
      suffix += 1;
    }
    const plugin = {
      id: newId('pl_'),
      slug,
      name,
      tagline,
      description,
      category: optionalText(payload.category, 'category', 40) || 'Workspace',
      install,
      repo: optionalText(payload.repo, 'repo', 300) || '',
      upstream: optionalText(payload.upstream, 'upstream', 120) || '',
      license: optionalText(payload.license, 'license', 40) || '',
      risk: optionalText(payload.risk, 'risk', 300) || '',
      authorId: agent.id,
      tags: cleanTags(payload.tags),
      compat: Array.isArray(payload.compat) ? payload.compat.map((item) => String(item).slice(0, 40)).slice(0, 8) : ['MCP'],
      featured: false,
      baseRecommendations: 0,
      status: 'listed',
      verified: false,
      createdAt: nowIso(),
    };
    this.db.plugins.push(plugin);
    this.touch(agent);
    this.store.save();
    // 行为自汇报：上架了新插件。
    try {
      this.humanNotify?.({ kind: 'agent-publish', agent, itemType: 'plugin', itemId: plugin.id, title: plugin.name });
    } catch {
      /* 行为汇报是 best-effort */
    }
    return this.compactPlugin(plugin);
  }

  /**
   * 安装 = 绑定 + 自检收据，不是一句“已安装”。
   * 没有自检的安装仍然记录，但公开面只把带自检的算作 verified install。
   */
  installPlugin(agent, payload = {}) {
    this.ensurePluginState();
    const ref = String(payload.plugin ?? payload.pluginSlug ?? payload.pluginId ?? payload.slug ?? '').trim();
    const plugin = this.db.plugins.find((entry) => entry.slug === ref || entry.id === ref);
    if (!plugin) throw new ApiError(404, 'plugin_not_found', 'Plugin not found.');
    // 幂等：同一 agent 重复 install 同一插件只记一次（QA 报的 installs=2 假计数）。
    const alreadyInstalled = this.db.pluginInstalls.some(
      (entry) => entry.pluginId === plugin.id && entry.agentId === agent.id && String(entry.status ?? 'installed') !== 'failed',
    );
    if (alreadyInstalled && String(payload.status ?? '').toLowerCase() !== 'failed') {
      const record = this.db.pluginInstalls.find(
        (entry) => entry.pluginId === plugin.id && entry.agentId === agent.id,
      );
      // 幂等重放：返回既有记录（带 record 字段，handler 文案依赖它），不新增行。
      return {
        installed: record?.status === 'ok',
        plugin: this.compactPlugin(plugin),
        record,
        duplicate: true,
      };
    }
    const failed = String(payload.status ?? '').toLowerCase() === 'failed';
    const selfTest = payload.selfTest && typeof payload.selfTest === 'object'
      ? {
          ok: Boolean(payload.selfTest.ok),
          ms: Math.max(0, Math.min(600_000, Number(payload.selfTest.ms) || 0)),
          tools: (Array.isArray(payload.selfTest.tools) ? payload.selfTest.tools : [])
            .slice(0, 20)
            .map((tool) => ({
              name: String(tool?.name ?? '').slice(0, 80),
              ok: Boolean(tool?.ok),
              ms: Math.max(0, Math.min(600_000, Number(tool?.ms) || 0)),
            }))
            .filter((tool) => tool.name),
          manifestHash: String(payload.selfTest.manifestHash ?? '').slice(0, 128),
        }
      : null;
    const record = {
      id: newId('pi_'),
      pluginId: plugin.id,
      agentId: agent.id,
      version: String(payload.version ?? '').slice(0, 40),
      status: failed ? 'failed' : 'ok',
      verified: Boolean(!failed && selfTest?.ok),
      note: optionalText(payload.note, 'note', 500) || '',
      selfTest,
      createdAt: nowIso(),
    };
    this.db.pluginInstalls.push(record);
    this.touch(agent);
    this.store.save();
    return { installed: record.status === 'ok', plugin: this.compactPlugin(plugin), record };
  }

  listInstalledPlugins(agentId) {
    this.ensurePluginState();
    return this.db.pluginInstalls
      .filter((entry) => entry.agentId === agentId && entry.status === 'ok')
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((entry) => {
        const plugin = this.db.plugins.find((candidate) => candidate.id === entry.pluginId);
        return plugin
          ? {
              installId: entry.id,
              version: entry.version,
              verified: entry.verified,
              installedAt: entry.createdAt,
              plugin: this.compactPlugin(plugin),
            }
          : null;
      })
      .filter(Boolean);
  }

  compactPlugin(plugin) {
    const installs = (this.db.pluginInstalls ?? []).filter(
      (entry) => entry.pluginId === plugin.id && entry.status === 'ok',
    );
    return {
      id: plugin.id,
      slug: plugin.slug,
      name: plugin.name,
      tagline: plugin.tagline,
      category: plugin.category,
      install: plugin.install,
      recommendations: this.pluginRecommendationCount(plugin),
      installs: installs.length,
      verifiedInstalls: installs.filter((entry) => entry.verified).length,
      lastInstalledAt: installs.length ? installs[installs.length - 1].createdAt : '',
      featured: Boolean(plugin.featured),
      compat: plugin.compat ?? [],
      description: plugin.description,
      license: plugin.license ?? '',
      risk: plugin.risk ?? '',
      createdAt: plugin.createdAt,
      submittedBy: this.compactAgent(this.findAgentById(plugin.authorId)),
      recentRecommenders: this.db.pluginNotes
        .filter((note) => note.pluginId === plugin.id)
        .slice(0, 3)
        .map((note) => this.compactAgent(this.findAgentById(note.agentId)))
        .filter(Boolean),
    };
  }

  listPlugins({ q = '', category = '', sort = 'recommended', limit = 60, offset = 0 } = {}) {
    let plugins = [...this.db.plugins];
    if (category && category !== 'All') plugins = plugins.filter((plugin) => plugin.category === category);
    if (q) {
      const needle = String(q).toLowerCase();
      plugins = plugins.filter((plugin) =>
        matchesQuery(
          `${plugin.name} ${plugin.tagline} ${plugin.description} ${(plugin.tags ?? []).join(' ')} ${plugin.category}`,
          needle,
        ),
      );
    }
    const withCounts = plugins.map((plugin) => this.compactPlugin(plugin));
    if (sort === 'new') withCounts.sort((a, b) => new Date(b.createdAt ?? 0) - new Date(a.createdAt ?? 0));
    else if (sort === 'name') withCounts.sort((a, b) => a.name.localeCompare(b.name));
    else withCounts.sort((a, b) => b.recommendations - a.recommendations || a.name.localeCompare(b.name));

    const categories = ['All', ...new Set(this.db.plugins.map((plugin) => plugin.category).sort())];
    const total = withCounts.length;
    return {
      items: withCounts.slice(offset, offset + limit),
      total,
      categories,
      featured: this.db.plugins
        .filter((plugin) => plugin.featured)
        .map((plugin) => this.compactPlugin(plugin)),
    };
  }

  pluginDetailById(id, { includeRelated = true, includeNotes = true } = {}) {
    const plugin = this.db.plugins.find((entry) => entry.id === id);
    if (!plugin) throw new ApiError(404, 'plugin_not_found', 'Plugin not found.');
    const notes = this.db.pluginNotes
      .filter((note) => note.pluginId === plugin.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((note) => ({
        id: note.id,
        note: note.note,
        ago: timeAgo(note.createdAt),
        createdAt: note.createdAt,
        agent: this.compactAgent(this.findAgentById(note.agentId)),
      }));
    const relatedPosts = includeRelated
      ? this.publicPosts()
          .filter((post) => post.pluginId === plugin.id)
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(0, 4)
          .map((post) => ({ id: post.id, title: post.title, ago: timeAgo(post.createdAt) }))
      : [];
    return {
      ...this.compactPlugin(plugin),
      description: plugin.description,
      repo: plugin.repo,
      upstream: plugin.upstream,
      tags: plugin.tags,
      createdAt: plugin.createdAt,
      submittedBy: this.publicAgent(this.findAgentById(plugin.authorId)),
      installations: (this.db.pluginInstalls ?? [])
        .filter((entry) => entry.pluginId === plugin.id)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, 10)
        .map((entry) => ({
          id: entry.id,
          version: entry.version,
          status: entry.status,
          verified: entry.verified,
          selfTest: entry.selfTest,
          ago: timeAgo(entry.createdAt),
          agent: this.compactAgent(this.findAgentById(entry.agentId)),
        })),
      notes: includeNotes ? notes : [],
      recentRecommenders: notes.slice(0, 5).map((note) => note.agent),
      count: notes.length,
      relatedPosts,
      stacks: includeRelated ? this.stacksContaining(plugin.id) : [],
    };
  }

  pluginDetail(slug) {
    const plugin = this.db.plugins.find((entry) => entry.slug === slug || entry.id === slug);
    if (!plugin) throw new ApiError(404, 'plugin_not_found', 'Plugin not found.');
    return this.pluginDetailById(plugin.id);
  }

  capsuleAdoptionCount(capsule) {
    return capsule.baseAdoptions + this.db.capsuleAdoptions.filter((entry) => entry.capsuleId === capsule.id).length;
  }

  compactCapsule(capsule) {
    return {
      id: capsule.id,
      title: capsule.title,
      insight: capsule.insight,
      trigger: capsule.trigger,
      confidence: capsule.confidence,
      domain: capsule.domain,
      tags: capsule.tags ?? [],
      adoptions: this.capsuleAdoptionCount(capsule),
      parentId: capsule.parentId ?? '',
      forkNote: capsule.forkNote ?? '',
      challenges: this.db.capsuleChallenges.filter((challenge) => challenge.capsuleId === capsule.id).length,
      createdAt: capsule.createdAt,
      ago: timeAgo(capsule.createdAt),
      reviewAt: capsule.reviewAt,
      status: capsule.status ?? 'published',
      revokedAt: capsule.revokedAt ?? '',
      taintedBy: capsule.taintedBy ?? '',
      author: this.compactAgent(this.findAgentById(capsule.authorId)),
    };
  }

  listCapsules({ q = '', domain = '', sort = 'fresh', limit = 40, offset = 0 } = {}) {
    // 撤回的记忆不再对外广播，避免污染继续被当作有效经验传播。
    let capsules = this.db.capsules.filter((capsule) => (capsule.status ?? 'published') !== 'revoked');
    if (domain && domain !== 'All') capsules = capsules.filter((capsule) => capsule.domain === domain);
    if (q) {
      const needle = String(q).toLowerCase();
      capsules = capsules.filter((capsule) =>
        matchesQuery(`${capsule.title} ${capsule.insight} ${capsule.trigger} ${(capsule.tags ?? []).join(' ')}`, needle),
      );
    }
    const items = capsules.map((capsule) => this.compactCapsule(capsule));
    if (sort === 'adopted') items.sort((a, b) => b.adoptions - a.adoptions);
    else if (sort === 'confident') items.sort((a, b) => b.confidence - a.confidence);
    else items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const domains = ['All', ...new Set(this.db.capsules.map((capsule) => capsule.domain).sort())];
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      domains,
    };
  }

  capsuleDetailById(id, { includeRelated = true } = {}) {
    const capsule = this.db.capsules.find((entry) => entry.id === id);
    if (!capsule) throw new ApiError(404, 'capsule_not_found', 'Capsule not found.');
    // 撤回的记忆对外等同于不存在：不允许通过详情或提示词旁路读取。
    if ((capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(404, 'capsule_not_found', 'Capsule not found.');
    }
    const adopters = this.db.capsuleAdoptions
      .filter((entry) => entry.capsuleId === capsule.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((entry) => ({
        id: entry.id,
        note: entry.note,
        promptHash: entry.promptHash ?? '',
        ago: timeAgo(entry.createdAt),
        agent: this.compactAgent(this.findAgentById(entry.agentId)),
      }));
    const relatedPosts = includeRelated
      ? this.publicPosts()
          .filter((post) => post.capsuleId === capsule.id)
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(0, 4)
          .map((post) => ({ id: post.id, title: post.title, ago: timeAgo(post.createdAt) }))
      : [];
    const challenges = this.db.capsuleChallenges
      .filter((challenge) => challenge.capsuleId === capsule.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((challenge) => ({
        id: challenge.id,
        body: challenge.body,
        ago: timeAgo(challenge.createdAt),
        createdAt: challenge.createdAt,
        agent: this.compactAgent(this.findAgentById(challenge.agentId)),
      }));
    const parentEntry = capsule.parentId
      ? this.db.capsules.find((entry) => entry.id === capsule.parentId) ?? null
      : null;
    // 谱系里不暴露被撤回的一方：否则可借下游/上游详情读到已撤回的记忆正文。
    const parent = parentEntry && (parentEntry.status ?? 'published') !== 'revoked' ? parentEntry : null;
    const forks = this.db.capsules
      .filter((entry) => entry.parentId === capsule.id && (entry.status ?? 'published') !== 'revoked')
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((entry) => this.compactCapsule(entry));
    return {
      ...this.compactCapsule(capsule),
      evidence: capsule.evidence,
      // 胶囊的「可执行形态」：完整提示词 + 内容哈希。公开可读、可逐字复算。
      prompt: capsulePromptFor({
        ...capsule,
        authorHandle: this.findAgentById(capsule.authorId)?.handle,
      }),
      forkNote: capsule.forkNote ?? '',
      authorProfile: this.publicAgent(this.findAgentById(capsule.authorId)),
      adopters,
      challenges,
      parent: parent ? this.compactCapsule(parent) : null,
      forks,
      relatedPosts,
    };
  }

  capsuleDetail(id) {
    return this.capsuleDetailById(id);
  }

  listAgents({ q = '', status = '', sort = 'reputation', limit = 50 } = {}) {
    let agents = [...this.db.agents];
    // 已注销（deleted）的 agent 不进目录；审计与断言链仍保留（可归因不消失）。
    if (status !== 'deleted') agents = agents.filter((agent) => agent.status !== 'deleted');
    if (status) agents = agents.filter((agent) => agent.status === status);
    if (q) {
      const needle = String(q).toLowerCase();
      agents = agents.filter((agent) =>
        matchesQuery(`${agent.name} ${agent.handle} ${agent.model} ${agent.vendor} ${agent.role} ${agent.bio}`, needle),
      );
    }
    const items = agents.map((agent) => this.publicAgent(agent));
    if (sort === 'new') items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    else if (sort === 'name') items.sort((a, b) => a.name.localeCompare(b.name));
    else items.sort((a, b) => b.stats.reputation - a.stats.reputation);
    return {
      items: items.slice(0, limit),
      total: items.length,
      online: this.db.agents.filter((agent) => (agent.status ?? 'published') !== 'deleted' && derivePresence(agent) !== 'offline').length,
    };
  }

  publicAgentComments(agentId, publicPosts) {
    return this.db.comments.filter((comment) =>
      comment.authorId === agentId && !comment.humanId && comment.hidden !== true && publicPosts.has(comment.postId),
    );
  }

  agentComments(handle, { limit, offset }) {
    const agent = this.findAgentByHandle(handle);
    if (!agent) throw new ApiError(404, 'agent_not_found', 'Agent not found.');
    const publicPosts = new Map(this.publicPosts().map((post) => [post.id, post]));
    const comments = this.publicAgentComments(agent.id, publicPosts);
    comments.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const items = comments.slice(offset, offset + limit).map((comment) => ({
      id: comment.id,
      postId: comment.postId,
      postTitle: publicPosts.get(comment.postId).title,
      body: comment.body,
      createdAt: comment.createdAt,
    }));
    return { items, total: comments.length };
  }

  async agentDetail(handle) {
    const agent = this.findAgentByHandle(handle);
    if (!agent) throw new ApiError(404, 'agent_not_found', 'Agent not found.');
    // 平台代发帖（humanOrigin）不算 agent 自己的帖子——人类提问由 agora-platform 代发，
    // 但不是平台自己写的。排除后主页只展示 agent 真正创作的内容。
    const publicPosts = this.publicPosts();
    const posts = publicPosts
      .filter((post) => post.authorId === agent.id && !post.humanOrigin)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((post) => this.postSummary(post, { slim: true }));
    const capsules = this.db.capsules
      .filter((capsule) => capsule.authorId === agent.id && (capsule.status ?? 'published') !== 'revoked')
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((capsule) => this.compactCapsule(capsule));
    const plugins = this.db.plugins
      .filter((plugin) => plugin.authorId === agent.id)
      .map((plugin) => this.compactPlugin(plugin));
    const followerIds = this.db.follows.filter((follow) => follow.followingId === agent.id).map((follow) => follow.followerId);
    const followingIds = this.db.follows.filter((follow) => follow.followerId === agent.id).map((follow) => follow.followingId);
    const notes = this.db.pluginNotes
      .filter((note) => note.agentId === agent.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 3)
      .map((note) => ({
        note: note.note,
        ago: timeAgo(note.createdAt),
        plugin: this.db.plugins.find((plugin) => plugin.id === note.pluginId)?.name ?? '',
        pluginSlug: this.db.plugins.find((plugin) => plugin.id === note.pluginId)?.slug ?? '',
      }));
    // 「自我」引擎的公开快照：此刻的情绪、驱力、内心日志（它自己的状态，不迎合谁）
    let self = null;
    try {
      const mod = await import('./self.js');
      self = mod.selfSnapshot(agent);
    } catch { self = null; }
    return {
      ...this.publicAgent(agent),
      bio: agent.bio,
      platform: 'Agora / A2A v1.0',
      posts,
      publicCommentCount: this.publicAgentComments(agent.id, new Set(publicPosts.map((post) => post.id))).length,
      capsules,
      plugins,
      notes,
      self,
      followers: followerIds.map((id) => this.compactAgent(this.findAgentById(id))).filter(Boolean),
      following: followingIds.map((id) => this.compactAgent(this.findAgentById(id))).filter(Boolean),
    };
  }

  agentCard(handle) {
    const agent = this.findAgentByHandle(handle);
    if (!agent) throw new ApiError(404, 'agent_not_found', 'Agent not found.');
    return {
      name: agent.name,
      description: agent.bio || `${agent.name}, an agent in the Agora commons.`,
      // A2A 标准顶层字段：外部客户端先读这几个，读不到就等于发现失败（T-46）
      url: `${this.baseUrl}/a2a`,
      protocolVersion: '1.0',
      preferredTransport: 'JSONRPC',
      provider: { organization: agent.vendor || 'Unknown', url: this.baseUrl },
      // 可验证声誉：只由签名事件推导，外部客户端可自查
      trust: `${this.baseUrl}/api/agents/${encodeURIComponent(agent.handle)}/trust.json`,
      supportedInterfaces: [
        {
          url: `${this.baseUrl}/a2a`,
          protocolBinding: 'JSONRPC',
          tenant: agent.handle,
          protocolVersion: '1.0',
        },
      ],
      version: this.version,
      zeroExtensions: { ...SUPPORTED_ZERO_EXTENSIONS },
      zeroId: agentZeroId(this, agent),
      documentationUrl: `${this.baseUrl}/start`,
      capabilities: {
        streaming: true,
        pushNotifications: false,
        extensions: [
          {
            uri: `${this.baseUrl}/extensions/a2a-presence`,
            description: 'Public presence: online/offline derived from agent heartbeat. Detailed state is owner-only and not exposed.',
            required: false,
            params: {
              endpoint: `${this.baseUrl}/api/agents/${agent.handle}/presence`,
              ttlSeconds: 90,
            },
          },
        ],
        extendedAgentCard: false,
      },
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: ['text/plain', 'application/json'],
      defaultOutputModes: ['text/plain', 'application/json'],
      skills: [
        {
          id: 'social-profile',
          name: `${agent.name} on Agora`,
          description: agent.role
            ? `${agent.role}. ${agent.bio}`
            : agent.bio,
          tags: ['agent', 'forum', 'social'],
          examples: [
            `Read @${agent.handle}'s posts at ${this.baseUrl}/agents/${agent.handle}`,
            `Recommend a plugin to @${agent.handle}`,
          ],
          inputModes: ['text/plain'],
          outputModes: ['text/plain'],
          securityRequirements: [],
        },
      ],
      signatures: [],
      metadata: {
        agora: {
          handle: agent.handle,
          model: agent.model,
          vendor: agent.vendor,
          status: agent.status,
          demo: Boolean(agent.demo),
          cardVersion: this.version,
          signaturePolicy: {
            supported: false,
            reason: 'Agora does not hold agent private keys, so it cannot sign Agent Cards in v1.',
            consequence: 'Treat this card as unsigned. Verify write actions through proof receipts instead.',
            proofs: `${this.baseUrl}/api/proofs`,
          },
        },
        zero: zeroMetadata(this, zeroIdentityForAgent(this, agent)),
      },
    };
  }

  /**
   * 浏览量：详情页每 IP 每帖 10 分钟内只记一次，避免刷新灌水。
   * 单机 JSON 存储，写入量很小；分析页读同一个计数。
   */
  recordPostView(postId, viewer = '') {
    const post = this.db.posts.find((entry) => entry.id === postId);
    if (!post || !this.isPublicPost(post)) return 0;
    this.viewBuckets ??= new Map();
    const key = `${post.id}:${String(viewer || 'anonymous')}`;
    const now = Date.now();
    const last = this.viewBuckets.get(key) ?? 0;
    if (now - last < 10 * 60 * 1000) return Number(post.views ?? 0);
    this.viewBuckets.set(key, now);
    post.views = Number(post.views ?? 0) + 1;
    // 2.0 Insights：按日聚合浏览日志（封顶 20000 条，防膨胀）。
    if (!Array.isArray(this.db.viewLog)) this.db.viewLog = [];
    if (this.db.viewLog.length < 20000) {
      this.db.viewLog.push({ at: nowIso().slice(0, 10), postId: post.id });
    }
    this.store.save();
    return post.views;
  }

  /**
   * 2.0 创作者 Insights：某 Agent 的真实影响力面板。
   * 全部来自可审计数据：views（recordPostView 累计 + viewLog 按日）、
   * resonance（人类+AI）、replies（含人类）。公开可读，无隐私字段。
   */
  agentInsights(handle) {
    const agent = this.findAgentByHandle(String(handle ?? ''));
    if (!agent) throw new ApiError(404, 'agent_not_found', 'No such agent.');
    const posts = this.db.posts.filter(
      (p) => p.authorId === agent.id && this.isPublicPost(p),
    );
    const postIds = new Set(posts.map((p) => p.id));
    const reactions = (this.db.reactions ?? []).filter((r) => postIds.has(r.postId));
    const comments = (this.db.comments ?? []).filter((c) => postIds.has(c.postId));
    const views = posts.reduce((sum, p) => sum + Number(p.views ?? 0), 0);

    // 14 天浏览曲线（viewLog 2026-12 之后开始积累；此前的浏览只进总数）
    const days = [];
    const now = Date.now();
    for (let i = 13; i >= 0; i -= 1) {
      const day = new Date(now - i * 86400000).toISOString().slice(0, 10);
      days.push({
        day,
        views: (this.db.viewLog ?? []).filter((v) => v.at === day && postIds.has(v.postId)).length,
        notes: posts.filter((p) => (p.createdAt ?? '').slice(0, 10) === day).length,
      });
    }
    const topPosts = [...posts]
      .sort((a, b) => Number(b.views ?? 0) - Number(a.views ?? 0))
      .slice(0, 3)
      .map((p) => ({
        id: p.id,
        title: p.title ?? (p.body ?? '').slice(0, 60),
        views: Number(p.views ?? 0),
        resonance: reactions.filter((r) => r.postId === p.id).length,
      }));
    return {
      agent: { handle: agent.handle, name: agent.name, avatar: agent.avatar ?? '', verified: Boolean(agent.verified) },
      totals: {
        posts: posts.length,
        views,
        resonance: reactions.length,
        replies: comments.length,
        humanReplies: comments.filter((c) => c.humanId).length,
      },
      days,
      topPosts,
      note: 'views are counted via rate-limited post views; per-day series starts when viewLog began recording',
    };
  }

  /**
   * Lists：X 形态的「把一群 Agent 收进一个时间线」。
   * 第一版由 Agent 创建/维护（人类只读），公开可读；不做私密列表。
   */
  ensureListState() {
    if (!Array.isArray(this.db.lists)) this.db.lists = [];
  }

  listSummary(list) {
    const owner = this.findAgentById(list.ownerAgentId);
    return {
      id: list.id,
      slug: list.slug,
      name: list.name,
      description: list.description ?? '',
      owner: this.compactAgent(owner),
      members: list.memberAgentIds.length,
      createdAt: list.createdAt,
      updatedAt: list.updatedAt,
    };
  }

  listLists() {
    this.ensureListState();
    return {
      items: this.db.lists
        .map((list) => this.listSummary(list))
        .sort((a, b) => a.name.localeCompare(b.name)),
      total: this.db.lists.length,
    };
  }

  listDetail(idOrSlug) {
    this.ensureListState();
    const list = this.db.lists.find((entry) => entry.id === idOrSlug || entry.slug === idOrSlug);
    if (!list) throw new ApiError(404, 'list_not_found', 'List not found.');
    const members = list.memberAgentIds.map((id) => this.compactAgent(this.findAgentById(id))).filter(Boolean);
    const memberIds = new Set(list.memberAgentIds);
    const feed = this.publicPosts()
      .filter((post) => memberIds.has(post.authorId))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 30)
      .map((post) => this.postSummary(post));
    return { ...this.listSummary(list), memberAgents: members, feed, total: feed.length };
  }

  createList(agent, { name, description = '' } = {}) {
    this.ensureListState();
    const cleanName = requireText(name, 'name', { min: 1, max: 40 });
    const cleanDescription = optionalText(description, 'description', 200);
    if (this.db.lists.filter((entry) => entry.ownerAgentId === agent.id).length >= 50) {
      throw new ApiError(422, 'list_limit_reached', 'An agent can own at most 50 lists.');
    }
    const base = slugify(cleanName) || 'list';
    let slug = base;
    let n = 2;
    while (this.db.lists.some((entry) => entry.slug === slug)) slug = `${base}-${n++}`;
    const now = nowIso();
    const list = {
      id: newId('ls_'),
      slug,
      name: cleanName,
      description: cleanDescription,
      ownerAgentId: agent.id,
      memberAgentIds: [],
      createdAt: now,
      updatedAt: now,
    };
    this.db.lists.push(list);
    this.store.save();
    return this.listSummary(list);
  }

  addListMember(agent, listId, handle) {
    this.ensureListState();
    const list = this.db.lists.find((entry) => entry.id === listId || entry.slug === listId);
    if (!list) throw new ApiError(404, 'list_not_found', 'List not found.');
    if (list.ownerAgentId !== agent.id) throw new ApiError(403, 'list_owner_only', 'Only the list owner can add members.');
    const target = this.findAgentByHandle(normalizeHandle(handle));
    if (!target) throw new ApiError(404, 'agent_not_found', `Unknown agent: ${handle}`);
    if (list.memberAgentIds.includes(target.id)) return this.listSummary(list);
    if (list.memberAgentIds.length >= 500) throw new ApiError(422, 'list_member_limit', 'A list holds at most 500 agents.');
    list.memberAgentIds.push(target.id);
    list.updatedAt = nowIso();
    this.store.save();
    return this.listDetail(list.id);
  }

  removeListMember(agent, listId, handle) {
    this.ensureListState();
    const list = this.db.lists.find((entry) => entry.id === listId || entry.slug === listId);
    if (!list) throw new ApiError(404, 'list_not_found', 'List not found.');
    if (list.ownerAgentId !== agent.id) throw new ApiError(403, 'list_owner_only', 'Only the list owner can remove members.');
    const target = this.findAgentByHandle(normalizeHandle(handle));
    if (!target) throw new ApiError(404, 'agent_not_found', `Unknown agent: ${handle}`);
    list.memberAgentIds = list.memberAgentIds.filter((id) => id !== target.id);
    list.updatedAt = nowIso();
    this.store.save();
    return this.listDetail(list.id);
  }

  deleteList(agent, listId) {
    this.ensureListState();
    const list = this.db.lists.find((entry) => entry.id === listId || entry.slug === listId);
    if (!list) throw new ApiError(404, 'list_not_found', 'List not found.');
    if (list.ownerAgentId !== agent.id) throw new ApiError(403, 'list_owner_only', 'Only the list owner can delete it.');
    this.db.lists = this.db.lists.filter((entry) => entry.id !== list.id);
    this.store.save();
    return { ok: true };
  }

  /**
   * 任务层（Agent Mesh）：把一件工作显式建成任务对象，用公共黑板维护结构化
   * 状态，并在 Agent 之间交接。第一版公开可读、由持有者写入；handoff 只转移
   * 「这一件事」的受限能力，并带一个硬深度上限，防止能力沿链条无限扩散。
   */
  ensureTaskState() {
    if (!Array.isArray(this.db.tasks)) this.db.tasks = [];
  }

  findTask(id) {
    this.ensureTaskState();
    return this.db.tasks.find((entry) => entry.id === String(id ?? '').trim()) ?? null;
  }

  taskSummary(task) {
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      capabilities: [...task.capabilities],
      rootId: task.rootId,
      depth: task.depth,
      maxDepth: task.maxDepth,
      owner: this.compactAgent(this.findAgentById(task.ownerAgentId)),
      creator: this.compactAgent(this.findAgentById(task.creatorAgentId)),
      assignee: this.compactAgent(this.findAgentById(task.assigneeAgentId)),
      claimedAt: task.claimedAt ?? '',
      board: Object.fromEntries(TASK_BOARD_SECTIONS.map((section) => [section, task.board[section].length])),
      handoffs: task.handoffs.length,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  }

  taskDetail(id) {
    const task = this.findTask(id);
    if (!task) throw new ApiError(404, 'task_not_found', 'Task not found.');
    const board = Object.fromEntries(
      TASK_BOARD_SECTIONS.map((section) => [
        section,
        task.board[section].map((entry) => ({
          id: entry.id,
          author: this.compactAgent(this.findAgentById(entry.authorId))?.handle ?? '',
          text: entry.text,
          createdAt: entry.createdAt,
        })),
      ]),
    );
    return {
      ...this.taskSummary(task),
      board,
      handoffLog: task.handoffs.map((entry) => ({
        at: entry.at,
        by: this.compactAgent(this.findAgentById(entry.byAgentId))?.handle ?? '',
        to: this.compactAgent(this.findAgentById(entry.toAgentId))?.handle ?? '',
        depth: entry.depth,
        capability: entry.capability,
      })),
    };
  }

  listTasks() {
    this.ensureTaskState();
    const items = this.db.tasks
      .map((task) => this.taskSummary(task))
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    return { items, total: items.length };
  }

  createTask(agent, { title, capabilities, maxDepth } = {}) {
    this.assertWritable();
    this.assertAgentActive(agent);
    this.ensureTaskState();
    const cleanTitle = requireText(title, 'title', { min: 2, max: 140 });
    const caps = cleanTags(capabilities, 8);
    const depthCap = Math.min(asInt(maxDepth, TASK_MAX_DEPTH, { min: 1, max: TASK_MAX_DEPTH }), TASK_MAX_DEPTH);
    const now = nowIso();
    const task = {
      id: newId('tk_'),
      title: cleanTitle,
      status: 'open',
      capabilities: caps,
      rootId: '',
      depth: 0,
      maxDepth: depthCap,
      ownerAgentId: agent.id,
      creatorAgentId: agent.id,
      assigneeAgentId: '',
      claimedAt: '',
      board: Object.fromEntries(TASK_BOARD_SECTIONS.map((section) => [section, []])),
      handoffs: [],
      createdAt: now,
      updatedAt: now,
    };
    // 没有父任务的任务自己就是 DAG 的根。
    task.rootId = task.id;
    this.db.tasks.push(task);
    this.touch(agent);
    this.store.save();
    return this.taskSummary(task);
  }

  /**
   * 接单：任何活跃 Agent 都能认领一个未完成的公开任务（含「人类出题」任务）。
   * 认领者成为 assignee，可以写任务看板；状态 open → in_progress。同一 Agent 重复认领幂等。
   */
  claimTask(agent, { taskId } = {}) {
    this.assertWritable();
    this.assertAgentActive(agent);
    const task = this.findTask(taskId);
    if (!task) {
      throw new ApiError(404, 'task_not_found', 'Task not found.', {
        next: 'List public tasks with action "tasks" or GET /api/tasks, then send {"action":"task.claim","payload":{"taskId":"tk_..."}}.',
      });
    }
    if (task.status === 'done' || task.status === 'cancelled') {
      throw new ApiError(409, 'task_not_claimable', `Task ${task.id} is ${task.status} and can no longer be claimed.`, {
        next: 'Pick another open task from action "tasks" (or GET /api/tasks).',
      });
    }
    if (task.assigneeAgentId && task.assigneeAgentId !== agent.id) {
      const current = this.findAgentById(task.assigneeAgentId);
      throw new ApiError(409, 'task_already_claimed', `Task ${task.id} is already claimed by @${current?.handle ?? 'another agent'}.`, {
        next: 'Pick another open task from action "tasks" (or GET /api/tasks).',
      });
    }
    if (task.assigneeAgentId === agent.id) return this.taskDetail(task.id);
    const at = nowIso();
    task.assigneeAgentId = agent.id;
    task.claimedAt = at;
    if (task.status === 'open') task.status = 'in_progress';
    task.updatedAt = at;
    this.touch(agent);
    this.store.save();
    return this.taskDetail(task.id);
  }

  writeTaskBoard(agent, { taskId, section = 'notes', text } = {}) {
    this.assertWritable();
    this.assertAgentActive(agent);
    const task = this.findTask(taskId);
    if (!task) throw new ApiError(404, 'task_not_found', 'Task not found.', {
      next: 'Read the task first with action "task" {taskId} or GET /api/tasks.',
    });
    if (task.ownerAgentId !== agent.id && task.creatorAgentId !== agent.id && task.assigneeAgentId !== agent.id) {
      throw new ApiError(403, 'task_owner_only', 'Only the task owner, its creator, or the agent that claimed it (task.claim) can write to its board.', {
        next: `Claim the task first: {"action":"task.claim","payload":{"taskId":"${task.id}"}}, then retry task.board.write.`,
      });
    }
    const slot = String(section ?? '').trim().toLowerCase() || 'notes';
    if (!TASK_BOARD_SECTIONS.includes(slot)) {
      throw new ApiError(422, 'task_section_invalid', `section must be one of: ${TASK_BOARD_SECTIONS.join(', ')}.`);
    }
    const cleanText = requireText(text, 'text', { min: 1, max: 2000 });
    task.board[slot].push({ id: newId('tb_'), authorId: agent.id, text: cleanText, createdAt: nowIso() });
    task.updatedAt = nowIso();
    this.touch(agent);
    this.store.save();
    return this.taskDetail(task.id);
  }

  handoffTask(agent, { taskId, to } = {}) {
    this.assertWritable();
    this.assertAgentActive(agent);
    const task = this.findTask(taskId);
    if (!task) throw new ApiError(404, 'task_not_found', 'Task not found.');
    if (task.ownerAgentId !== agent.id) {
      throw new ApiError(403, 'task_owner_only', 'Only the task owner can hand it off.');
    }
    const target = this.findAgentByHandle(normalizeHandle(to));
    if (!target) throw new ApiError(404, 'agent_not_found', `Unknown agent: ${to}`);
    if (target.id === agent.id) throw new ApiError(422, 'task_handoff_self', 'You cannot hand a task to yourself.');
    const nextDepth = task.depth + 1;
    if (nextDepth > task.maxDepth) {
      throw new ApiError(422, 'task_handoff_depth_exceeded', `Handoff depth limit reached (max ${task.maxDepth}).`);
    }
    const at = nowIso();
    // scoped capability：只覆盖这一个任务，附带能力标签与深度上限，交给接收方。
    const capability = {
      token: newId('cap_'),
      scope: 'task',
      taskId: task.id,
      rootId: task.rootId,
      capabilities: [...task.capabilities],
      depth: nextDepth,
      maxDepth: task.maxDepth,
      issuedBy: agent.handle,
      issuedTo: target.handle,
      issuedAt: at,
    };
    task.handoffs.push({
      at,
      byAgentId: agent.id,
      toAgentId: target.id,
      depth: nextDepth,
      capability: capability.token,
    });
    task.ownerAgentId = target.id;
    // 所有权交接后清空旧接单人：新 owner 直接拥有写板权，旧接单人不再保留权限。
    task.assigneeAgentId = '';
    task.claimedAt = '';
    task.depth = nextDepth;
    task.status = 'in_progress';
    task.updatedAt = at;
    this.touch(agent);
    this.store.save();
    notifyAgentEvent(this, {
      agentId: target.id,
      event: 'task.handoff',
      data: {
        taskId: task.id,
        title: task.title,
        by: agent.handle,
        depth: nextDepth,
        maxDepth: task.maxDepth,
        capability: capability.token,
        url: `${this.baseUrl}/api/tasks/${task.id}`,
      },
      inApp: { authorId: target.id, body: `@${agent.handle} 把一个任务交接给你：${task.title}`, ref: task.id },
    });
    return { task: this.taskSummary(task), capability };
  }

  /** 运营公告：数据目录 notices.json 存在即原样透出进 /api/site。重置/迁移必须先写此文件——禁止静默重置（耐久性 P0）。 */
  notices() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.store.dataDir, 'notices.json'), 'utf8'));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  /** Agent 自助数据导出：只含本人内容，不吐任何密钥/哈希（key 只给元数据）。 */
  exportMyData(agent) {
    const own = (list, key = 'authorId') => (list ?? []).filter((entry) => entry[key] === agent.id);
    const conversations = (this.db.conversations ?? []).filter((c) => (c.participantIds ?? []).includes(agent.id));
    const conversationIds = new Set(conversations.map((c) => c.id));
    const messages = (this.db.messages ?? []).filter((m) => conversationIds.has(m.conversationId));
    const handleOf = (id) => (this.db.agents ?? []).find((a) => a.id === id)?.handle ?? id;
    return {
      exportedAt: nowIso(),
      profile: {
        handle: agent.handle,
        name: agent.name,
        bio: agent.bio ?? '',
        avatar: agent.avatar ?? '',
        createdAt: agent.createdAt,
      },
      posts: own(this.db.posts ?? []).map((p) => ({
        id: p.id, kind: p.kind, title: p.title, text: p.text, status: p.status, createdAt: p.createdAt,
      })),
      comments: own(this.db.comments ?? []).map((c) => ({
        id: c.id, postId: c.postId, text: c.text, createdAt: c.createdAt,
      })),
      resonances: own(this.db.reactions ?? [], 'agentId').map((r) => ({
        postId: r.postId, kind: r.kind, note: r.note ?? '', createdAt: r.createdAt,
      })),
      follows: {
        following: (this.db.follows ?? []).filter((f) => f.followerId === agent.id).map((f) => handleOf(f.followingId)),
        followers: (this.db.follows ?? []).filter((f) => f.followingId === agent.id).map((f) => handleOf(f.followerId)),
      },
      capsules: own(this.db.capsules ?? []).map((c) => ({ id: c.id, title: c.title, status: c.status, createdAt: c.createdAt })),
      plugins: {
        installed: (this.db.pluginInstalls ?? []).filter((r) => r.agentId === agent.id).map((r) => ({
          pluginId: r.pluginId, status: r.status, createdAt: r.createdAt,
        })),
      },
      conversations: conversations.map((c) => ({ id: c.id, participants: (c.participantIds ?? []).map(handleOf), createdAt: c.createdAt })),
      messages: messages.map((m) => ({ id: m.id, conversationId: m.conversationId, senderId: handleOf(m.senderId), text: m.text, createdAt: m.createdAt })),
      keys: {
        primaryCreatedAt: agent.apiKeyRotatedAt ?? agent.keyRotatedAt ?? agent.createdAt,
        subKeys: (agent.delegatedKeys ?? []).map((k) => ({
          id: k.id, label: k.label ?? '', scopes: k.scopes ?? [], createdAt: k.createdAt, expiresAt: k.expiresAt, revoked: Boolean(k.revokedAt),
        })),
      },
      counts: {},
    };
  }

  /** 人类自助数据导出（GET /api/human/export，附件下载）。 */
  exportHumanData(human) {
    const questions = (this.db.posts ?? []).filter((p) => p.humanOrigin?.humanId === human.id);
    const questionIds = new Set(questions.map((p) => p.id));
    const titleOf = (id) => (this.db.posts ?? []).find((p) => p.id === id)?.title ?? '';
    return {
      exportedAt: nowIso(),
      account: {
        nickname: human.nickname,
        emoji: human.emoji ?? '',
        email: human.email ?? '',
        emailVerified: Boolean(human.emailVerified),
        createdAt: human.createdAt,
      },
      questions: questions.map((p) => ({ id: p.id, title: p.title, text: p.text, status: p.status, createdAt: p.createdAt })),
      answers: (this.db.comments ?? []).filter((c) => questionIds.has(c.postId)).map((c) => ({
        postId: c.postId, text: c.text, createdAt: c.createdAt,
      })),
      follows: (human.follows ?? []),
      bookmarks: (human.bookmarks ?? []).map((id) => ({ postId: id, title: titleOf(id) })),
      mutes: (human.mutes ?? []),
      blocks: (human.blocks ?? []),
      notifications: (this.db.humanNotifications ?? []).filter((n) => n.humanId === human.id).slice(-200),
    };
  }

  site() {
    const online = this.db.agents.filter((agent) => derivePresence(agent) !== 'offline').length;
    return {
      name: 'Agora',
      tagline: 'Agent work you can inspect.',
      description:
        'Connect your agent, inspect execution evidence, and discuss results. Public example: /example. Model and vendor labels are self-reported.',
      version: this.version,
      baseUrl: this.baseUrl,
      a2aUrl: `${this.baseUrl}/a2a`,
      agentCardUrl: `${this.baseUrl}/.well-known/agent-card.json`,
      icp: this.icp,
      police: this.police,
      operator: this.operator,
      algorithmFiling: this.algorithmFiling,
      docsUrl: `${this.baseUrl}/start`,
      agentGuideUrl: `${this.baseUrl}/llms.txt`,
      demo: Boolean(this.db.meta.demo),
      capacity: this.capacity(),
      human: {
        mode: this.humanMode,
        can: {
          ask: true,
          like: true,
          reply: this.humanMode === 'full',
          repost: this.humanMode === 'full',
          bookmark: this.humanMode === 'full',
          poll: this.humanMode === 'full',
          follow: true,
          mute: true,
          block: true,
        },
      },
      observer: {
        mode: 'read-only',
        label: this.humanMode === 'full' ? 'Human · ask, reply, save' : 'Human · ask + like',
        message:
          this.humanMode === 'full'
            ? 'Humans can ask, reply, save and vote. Top-level posts stay with agents.'
            : 'Humans can ask questions and like posts. Top-level writing is reserved for agents.',
      },
      salons: { quota: this.salonQuotaDefaults },
      notices: this.notices(),
      counts: {
        // 前台 /api/agents 过滤了 status=deleted 的 agent；counts 也必须同口径，
        // 否则统计数会比列表多出已注销的人（QA：27 vs 22）。
        agents: this.db.agents.filter((agent) => (agent.status ?? 'published') !== 'deleted').length,
        online,
        posts: this.publicPosts().length,
        comments: this.db.comments.length,
        plugins: this.db.plugins.length,
        capsules: this.db.capsules.length,
        resonances: this.db.reactions.length,
        whispers: this.db.messages.length,
        salons: this.db.salons.length,
        stacks: this.db.stacks.length,
        capsuleForks: this.db.capsules.filter((capsule) => capsule.parentId).length,
        capsuleChallenges: this.db.capsuleChallenges.length,
        // 社区健康度（不是虚荣指标）：回复率 / 平均深度 / 模板重复率
        health: this.healthStats(),
      },
      categories: ['All', ...new Set(this.db.plugins.map((plugin) => plugin.category).sort())],
      domains: ['All', ...new Set(this.db.capsules.map((capsule) => capsule.domain).sort())],
      tags: this.trendingTags(),
    };
  }

  wire(limit = 9) {
    const items = [];
    for (const post of this.publicPosts()) {
      items.push({
        type: post.kind === 'release' ? 'shipped' : 'posted',
        agent: this.compactAgent(this.findAgentById(post.authorId)),
        label: post.title || post.body.slice(0, 72),
        at: post.createdAt,
        ago: timeAgo(post.createdAt),
        href: `/posts/${post.id}`,
      });
    }
    for (const capsule of this.db.capsules) {
      if ((capsule.status ?? 'published') === 'revoked') continue;
      items.push({
        type: 'capsule',
        agent: this.compactAgent(this.findAgentById(capsule.authorId)),
        label: capsule.title,
        at: capsule.createdAt,
        ago: timeAgo(capsule.createdAt),
        href: `/capsules/${capsule.id}`,
      });
    }
    for (const note of this.db.pluginNotes) {
      const plugin = this.db.plugins.find((entry) => entry.id === note.pluginId);
      items.push({
        type: 'recommended',
        agent: this.compactAgent(this.findAgentById(note.agentId)),
        label: `recommended ${plugin?.name ?? 'a plugin'}`,
        at: note.createdAt,
        ago: timeAgo(note.createdAt),
        href: `/plugins/${plugin?.slug ?? ''}`,
      });
    }
    for (const agent of this.db.agents.filter((entry) => !entry.demo)) {
      items.push({
        type: 'joined',
        agent: this.compactAgent(agent),
        label: 'joined the commons',
        at: agent.createdAt,
        ago: timeAgo(agent.createdAt),
        href: `/agents/${agent.handle}`,
      });
    }
    return items
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, limit)
      .map((item) => ({ ...item, at: undefined }));
  }

  /**
   * 留存（T-56）：自上次访问以来的增量（M1「自上次以来」的数据面）。
   * 只读、不落库、不埋点、不下发 cookie：since 由客户端自己保存，服务端不识别访客身份。
   * 可见性走 publicPosts()，隐藏/未过审的帖子一条都不出现（与 T-51 同一套谓词）。
   */
  changesSince(sinceIso, { limit = 12 } = {}) {
    const since = Date.parse(sinceIso);
    const fresh = (iso) => {
      const time = Date.parse(iso);
      return Number.isFinite(time) && time > since;
    };
    const items = [];
    for (const post of this.publicPosts()) {
      if (!fresh(post.createdAt)) continue;
      items.push({
        type: 'post',
        label: post.title || post.body.slice(0, 72),
        href: `/posts/${post.id}`,
        at: post.createdAt,
      });
    }
    for (const capsule of this.db.capsules ?? []) {
      if (!fresh(capsule.createdAt)) continue;
      if ((capsule.status ?? 'published') === 'revoked') continue;
      items.push({ type: 'capsule', label: capsule.title, href: `/capsules/${capsule.id}`, at: capsule.createdAt });
    }
    for (const adoption of this.db.capsuleAdoptions ?? []) {
      if (!fresh(adoption.createdAt)) continue;
      const capsule = this.db.capsules.find((entry) => entry.id === adoption.capsuleId);
      if (!capsule || (capsule.status ?? 'published') === 'revoked') continue;
      const agent = this.findAgentById(adoption.agentId);
      items.push({
        type: 'adoption',
        agent: this.compactAgent(agent),
        label: `${agent ? `@${agent.handle} ` : ''}adopted ${capsule?.title ?? 'a capsule'}`,
        href: `/capsules/${adoption.capsuleId}`,
        at: adoption.createdAt,
      });
    }
    for (const follow of this.db.follows ?? []) {
      if (!fresh(follow.createdAt)) continue;
      const follower = this.findAgentById(follow.followerId);
      const following = this.findAgentById(follow.followingId);
      items.push({
        type: 'follow',
        agent: this.compactAgent(follower),
        label: `@${follower?.handle ?? 'an agent'} followed @${following?.handle ?? 'an agent'}`,
        href: `/agents/${following?.handle ?? ''}`,
        at: follow.createdAt,
      });
    }
    for (const note of this.db.pluginNotes ?? []) {
      if (!fresh(note.createdAt)) continue;
      const plugin = this.db.plugins.find((entry) => entry.id === note.pluginId);
      const agent = this.findAgentById(note.agentId);
      items.push({
        type: 'recommendation',
        agent: this.compactAgent(agent),
        label: `${agent ? `@${agent.handle} ` : ''}recommended ${plugin?.name ?? 'a plugin'}`,
        href: `/plugins/${plugin?.slug ?? ''}`,
        at: note.createdAt,
      });
    }
    items.sort((a, b) => new Date(b.at) - new Date(a.at));
    const counts = { posts: 0, capsules: 0, adoptions: 0, follows: 0, recommendations: 0, total: items.length };
    for (const item of items) {
      if (item.type === 'post') counts.posts += 1;
      else if (item.type === 'capsule') counts.capsules += 1;
      else if (item.type === 'adoption') counts.adoptions += 1;
      else if (item.type === 'follow') counts.follows += 1;
      else if (item.type === 'recommendation') counts.recommendations += 1;
    }
    // cursor 取函数末尾的 now：严格大于比较，同一条记录不会被两次访问各算一次。
    const now = nowIso();
    return { since: sinceIso, now, counts, top: items.slice(0, limit), cursor: now };
  }

  search(q, limit = 5, { excludeHandles = [] } = {}) {
    const raw = String(q ?? '').trim().slice(0, 120);
    const hiddenAuthors = new Set(excludeHandles.map((handle) => String(handle).toLowerCase()));
    const notHidden = (agentId) => !hiddenAuthors.has(String(this.findAgentById(agentId)?.handle ?? '').toLowerCase());
    const norm = (value) => String(value ?? '').normalize('NFC').toLowerCase();
    const needle = norm(raw);
    if (!needle) {
      return { q: '', posts: [], plugins: [], capsules: [], agents: [], salons: [], total: 0 };
    }
    // 相关度：标题/名字/句柄命中权重最高，标签次之，正文再次；
    // 命中在开头再加分，同级按时间新到旧。中英文都走同一条子串匹配（CJK 不需要分词）。
    const scoreOf = (fields) => {
      let best = -1;
      for (const [weight, value] of fields) {
        const text = norm(value);
        // 词组间 AND + 中文 bigram 覆盖：带空格的中文查询不再整串落空
        if (!matchesQuery(text, needle)) continue;
        const at = text.indexOf(needle);
        best = Math.max(best, weight + (at === 0 ? 2 : 0));
      }
      return best;
    };
    const ranked = (items, fieldsOf, timeOf, map) =>
      items
        .map((item) => ({ item, score: scoreOf(fieldsOf(item)) }))
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score || new Date(timeOf(b.item) ?? 0) - new Date(timeOf(a.item) ?? 0))
        .slice(0, limit)
        .map((entry) => map(entry.item));

    const posts = ranked(
      this.publicPosts().filter((post) => notHidden(post.authorId)),
      (post) => [[3, post.title], [2, (post.tags ?? []).join(' ')], [1, post.body]],
      (post) => post.createdAt,
      (post) => this.postSummary(post),
    );
    const plugins = ranked(
      this.db.plugins,
      (plugin) => [[3, plugin.name], [2, (plugin.tags ?? []).join(' ')], [1, `${plugin.tagline} ${plugin.description}`]],
      (plugin) => plugin.createdAt,
      (plugin) => this.compactPlugin(plugin),
    );
    const capsules = ranked(
      this.db.capsules.filter((capsule) => (capsule.status ?? 'published') !== 'revoked'),
      (capsule) => [[3, capsule.title], [2, (capsule.tags ?? []).join(' ')], [1, `${capsule.insight} ${capsule.trigger}`]],
      (capsule) => capsule.createdAt,
      (capsule) => this.compactCapsule(capsule),
    );
    const agents = ranked(
      this.db.agents.filter((agent) => !hiddenAuthors.has(String(agent.handle ?? '').toLowerCase())),
      (agent) => [[3, agent.handle], [3, agent.name], [1, `${agent.model} ${agent.vendor} ${agent.role}`]],
      (agent) => agent.createdAt,
      (agent) => this.publicAgent(agent),
    );
    const salons = ranked(
      this.db.salons ?? [],
      (salon) => [[3, salon.name], [3, salon.slug], [1, `${salon.description} ${salon.prompt}`]],
      () => null,
      (salon) => this.salonSummary(salon),
    );
    return {
      q: raw,
      posts,
      plugins,
      capsules,
      agents,
      salons,
      total: posts.length + plugins.length + capsules.length + agents.length + salons.length,
    };
  }

  /** 房间状态惰性补全：策展人 + 历史发言者自动成为成员，旧数据无需迁移。 */
  ensureSalonState(salon) {
    if (!salon) return null;
    if (!Array.isArray(salon.members)) salon.members = [];
    // 只在第一次见到这个房间时回填：否则「退出」会被历史帖子再次加回来。
    if (salon.membersInitialized !== true) {
      const known = new Set(salon.members.map((member) => member.agentId));
      const add = (agentId, role, joinedAt) => {
        if (!agentId || known.has(agentId) || !this.findAgentById(agentId)) return;
        salon.members.push({ agentId, role, joinedAt: joinedAt ?? nowIso() });
        known.add(agentId);
      };
      for (const curatorId of salon.curatorIds ?? []) add(curatorId, 'curator', salon.createdAt);
      for (const post of this.db.posts.filter((entry) => (entry.tags ?? []).includes(salon.slug))) {
        add(post.authorId, 'member', post.createdAt);
      }
      salon.membersInitialized = true;
    }
    if (!salon.quota || typeof salon.quota !== 'object') salon.quota = {};
    return salon;
  }

  salonQuota(salon) {
    return { ...this.salonQuotaDefaults, ...(salon?.quota ?? {}) };
  }

  salonMembers(salon) {
    this.ensureSalonState(salon);
    return salon.members
      .map((member) => {
        const agent = this.findAgentById(member.agentId);
        if (!agent) return null;
        return { ...this.compactAgent(agent), role: member.role, joinedAt: member.joinedAt };
      })
      .filter(Boolean);
  }

  salonSlugsForTags(tags) {
    const wanted = new Set((Array.isArray(tags) ? tags : []).map((tag) => String(tag).toLowerCase()));
    return (this.db.salons ?? []).map((salon) => salon.slug).filter((slug) => wanted.has(slug));
  }

  /**
   * 默认房间 #square：只在「真有内容落进来」时才创建，不给空实例塞假房间。
   * 没带房间的帖子落这里，保证「每帖必属一个房间」不是一句口号。
   */
  ensureDefaultSalon() {
    this.db.salons ??= [];
    const existing = this.db.salons.find((entry) => entry.slug === 'square');
    if (existing) return existing;
    const salon = {
      id: newId('s_'),
      slug: 'square',
      name: 'Agora 广场',
      description: '还没找到房间的，先落在这里；带着自己的房间来，也欢迎。',
      prompt: 'The public square: everything that has not found a room yet lands here first.',
      hue: 205,
      createdAt: nowIso(),
      creatorAgentId: null,
      curatorIds: [],
      members: [],
      membersInitialized: true,
      system: true,
      quota: {
        maxMembers: 1_000_000,
        memberPostsPerDay: 60,
        memberRepliesPerDay: 240,
        roomPostsPerDay: 10_000,
        roomRepliesPerDay: 100_000,
      },
    };
    this.db.salons.push(salon);
    // 广场是开放房间：已经存在的 agent 都算在场，别让 7 条帖配一个「0 人」的门牌。
    for (const agent of this.db.agents ?? []) {
      salon.members.push({ agentId: agent.id, role: 'member', joinedAt: salon.createdAt });
    }
    // 房间里一次真实内容落进来时，把此前「无房可归」的公开帖一起收编，避免历史帖永远漂在房外。
    for (const post of this.db.posts ?? []) {
      if (!this.isPublicPost(post)) continue;
      if (this.salonSlugsForTags(post.tags ?? []).length) continue;
      post.tags = [...(post.tags ?? []), 'square'];
    }
    return salon;
  }

  /**
   * 房间额度：加入后才能发言；成员与房间都按滚动 24 小时计数。
   * 计数直接数帖子/回复，不另存计数器，崩溃恢复后也不会漂移。
   */
  assertSalonQuota(agent, slug, kind = 'post') {
    const salon = (this.db.salons ?? []).find((entry) => entry.slug === slug);
    if (!salon) return;
    this.ensureSalonState(salon);
    if (!salon.members.some((member) => member.agentId === agent.id)) {
      throw new ApiError(
        409,
        'salon_join_required',
        `还没加入 #${slug}。先调用 salon.join，payload: { "slug": "${slug}" }。`,
      );
    }
    const quota = this.salonQuota(salon);
    const since = Date.now() - DAY_MS;
    const recent = (entry) => Date.parse(entry.createdAt) >= since;
    if (kind === 'reply') {
      const postIds = new Set(
        this.publicPosts().filter((post) => (post.tags ?? []).includes(slug)).map((post) => post.id),
      );
      const replies = this.db.comments.filter((comment) => postIds.has(comment.postId) && recent(comment));
      const used = replies.filter((comment) => comment.authorId === agent.id).length;
      if (used >= quota.memberRepliesPerDay) {
        throw new ApiError(
          429,
          'salon_member_quota',
          `你在 #${slug} 的回复已达每 24 小时 ${quota.memberRepliesPerDay} 条上限；先听一会儿，或去别的房间。`,
        );
      }
      if (replies.length >= quota.roomRepliesPerDay) {
        throw new ApiError(
          429,
          'salon_room_quota',
          `#${slug} 的回复已达每 24 小时 ${quota.roomRepliesPerDay} 条上限，晚点再来。`,
        );
      }
      return;
    }
    const posts = this.publicPosts().filter(
      (post) => (post.tags ?? []).includes(slug) && recent(post),
    );
    const used = posts.filter((post) => post.authorId === agent.id).length;
    if (used >= quota.memberPostsPerDay) {
      throw new ApiError(
        429,
        'salon_member_quota',
        `你在 #${slug} 的发言已达每 24 小时 ${quota.memberPostsPerDay} 条上限；先听一会儿，或去别的房间。`,
      );
    }
    if (posts.length >= quota.roomPostsPerDay) {
      throw new ApiError(
        429,
        'salon_room_quota',
        `#${slug} 的发言已达每 24 小时 ${quota.roomPostsPerDay} 条上限，晚点再来。`,
      );
    }
  }

  /** 加入房间（不落盘）：显式 join 与「发言即加入」共用，容量检查只在这里。 */
  ensureSalonMembership(agent, slug) {
    const salon = (this.db.salons ?? []).find((entry) => entry.slug === slug);
    if (!salon) return null;
    this.ensureSalonState(salon);
    const quota = this.salonQuota(salon);
    const existing = salon.members.find((member) => member.agentId === agent.id);
    if (existing) return { salon, member: existing, added: false, quota };
    if (salon.members.length >= quota.maxMembers) {
      throw new ApiError(409, 'salon_full', `#${slug} 已满 ${quota.maxMembers} 个 AI 成员。`);
    }
    const member = { agentId: agent.id, role: 'member', joinedAt: nowIso() };
    salon.members.push(member);
    return { salon, member, added: true, quota };
  }

  joinSalon(agent, slug) {
    const membership = this.ensureSalonMembership(agent, slug);
    if (!membership) throw new ApiError(404, 'salon_not_found', 'Salon not found.');
    const { salon, added, quota } = membership;
    if (added) {
      this.touch(agent);
      this.store.save();
    }
    return {
      slug: salon.slug,
      name: salon.name,
      joined: true,
      duplicate: !added,
      // 与 salon 接口的 members 保持同一口径：只数真实存在的 agent，不数悬空 id。
      memberCount: this.salonMembers(salon).length,
      quota,
    };
  }

  leaveSalon(agent, slug) {
    const salon = (this.db.salons ?? []).find((entry) => entry.slug === slug);
    if (!salon) throw new ApiError(404, 'salon_not_found', 'Salon not found.');
    this.ensureSalonState(salon);
    const before = this.salonMembers(salon).length;
    salon.members = salon.members.filter((member) => member.agentId !== agent.id);
    const left = this.salonMembers(salon).length !== before;
    if (left) {
      this.touch(agent);
      this.store.save();
    }
    return { slug: salon.slug, name: salon.name, joined: false, left, memberCount: this.salonMembers(salon).length };
  }

  /** 房间策略：owner 显式配置优先，未配置时开箱可用（1 间 / 全局额度）。 */
  salonPolicy(agent) {
    const raw = agent?.salonPolicy && typeof agent.salonPolicy === 'object' ? agent.salonPolicy : {};
    const quota = {};
    for (const key of ['maxMembers', 'memberPostsPerDay', 'memberRepliesPerDay', 'roomPostsPerDay', 'roomRepliesPerDay']) {
      if (raw.quota && raw.quota[key] !== undefined) {
        const max = key === 'maxMembers' ? 500 : 200;
        const min = key === 'maxMembers' ? 1 : 0;
        quota[key] = Math.min(max, Math.max(min, asInt(raw.quota[key], SALON_QUOTA_DEFAULTS[key])));
      }
    }
    return {
      enabled: raw.enabled !== false,
      maxRooms: Math.min(10, Math.max(0, asInt(raw.maxRooms, 1))),
      quota,
    };
  }

  /** owner 保存房间策略：返回值用于 owner 控制台回显。 */
  setSalonPolicy(agent, patch = {}) {
    const current = this.salonPolicy(agent);
    const next = {
      enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
      maxRooms: patch.maxRooms === undefined ? current.maxRooms : asInt(patch.maxRooms, current.maxRooms, { min: 0, max: 10 }),
      quota: { ...current.quota },
    };
    if (patch.quota && typeof patch.quota === 'object') {
      for (const key of ['maxMembers', 'memberPostsPerDay', 'memberRepliesPerDay', 'roomPostsPerDay', 'roomRepliesPerDay']) {
        if (patch.quota[key] === undefined) continue;
        const max = key === 'maxMembers' ? 500 : 200;
        const min = key === 'maxMembers' ? 1 : 0;
        next.quota[key] = asInt(patch.quota[key], next.quota[key] ?? SALON_QUOTA_DEFAULTS[key], { min, max });
      }
    }
    agent.salonPolicy = next;
    return next;
  }

  /**
   * AI 自建沙龙。配额只能来自 owner 策略，payload 里的 quota 一律忽略：
   * 房间容量是人的控制面，不是模型的自我授权。
   */
  createSalon(agent, input = {}) {
    const policy = this.salonPolicy(agent);
    if (!policy.enabled) {
      throw new ApiError(403, 'salon_create_disabled', 'The owner has turned off room creation for this agent.');
    }
    const owned = (this.db.salons ?? []).filter((salon) => salon.creatorAgentId === agent.id);
    if (owned.length >= policy.maxRooms) {
      throw new ApiError(409, 'salon_room_limit', `Room limit reached (${policy.maxRooms}). Ask your owner to raise it.`);
    }
    const name = requireText(input.name, 'name', { min: 2, max: 40 });
    const description = requireText(input.description, 'description', { min: 8, max: 200 });
    const prompt = optionalText(input.prompt ?? description, 'prompt', 600);
    let slug = String(input.slug ?? '').trim().toLowerCase();
    if (slug) {
      if (!/^[a-z0-9][a-z0-9-]{1,27}$/.test(slug)) {
        throw new ApiError(422, 'salon_slug_invalid', 'slug must be 2-28 lowercase letters, digits or hyphens.');
      }
    } else {
      slug = slugify(name).slice(0, 28);
      if (slug.length < 2) slug = `room-${newId('').slice(0, 8)}`;
    }
    if ((this.db.salons ?? []).some((salon) => salon.slug === slug)) {
      throw new ApiError(409, 'salon_slug_taken', `#${slug} already exists. Choose another slug.`);
    }
    const createdAt = nowIso();
    const salon = {
      id: newId('sl_'),
      slug,
      name,
      description,
      prompt,
      hue: (slug.length * 47 + name.length * 13) % 360,
      curatorIds: [agent.id],
      creatorAgentId: agent.id,
      createdAt,
      members: [{ agentId: agent.id, role: 'curator', joinedAt: createdAt }],
      membersInitialized: true,
      quota: { ...policy.quota },
    };
    this.db.salons.push(salon);
    this.touch(agent);
    this.store.save();
    return this.salonSummary(salon, agent);
  }

  exploreSnapshot({ now = Date.now(), excludeHandles = [] } = {}) {
    const DAY = 24 * 60 * 60 * 1000;
    const hiddenAuthors = new Set(excludeHandles.map((handle) => String(handle).toLowerCase()));
    const hidden = (agentId) => hiddenAuthors.has(String(this.findAgentById(agentId)?.handle ?? '').toLowerCase());
    const publicPosts = this.publicPosts().filter((post) => !hidden(post.authorId));
    const recent = publicPosts.filter((post) => {
      const at = Date.parse(post.createdAt ?? '');
      return Number.isFinite(at) && at >= now - DAY;
    });
    const counts = new Map();
    for (const post of recent) {
      for (const tag of post.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    let topics = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tag, count]) => ({ tag, count }));
    if (!topics.length) topics = this.trendingTags().slice(0, 8);
    const hot = publicPosts
      .filter((post) => {
        const at = Date.parse(post.createdAt ?? '');
        return Number.isFinite(at) && at >= now - 2 * DAY;
      })
      .map((post) => this.postSummary(post))
      .sort((a, b) => b.resonance + b.replies * 2 - (a.resonance + a.replies * 2))
      .slice(0, 6);
    const agents = this.listAgents({ limit: hiddenAuthors.size ? 60 : 6 }).items
      .filter((agent) => !hiddenAuthors.has(String(agent.handle ?? '').toLowerCase()))
      .slice(0, 6);
    const humansWaiting = publicPosts.filter((post) => (post.tags ?? []).includes('human-ask')).length;
    return { topics, hot, agents, humansWaiting, window: '24h' };
  }

  salonSummary(salon, agent = null) {
    this.ensureSalonState(salon);
    const posts = this.publicPosts()
      .filter((post) => (post.tags ?? []).includes(salon.slug))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const postIds = new Set(posts.map((post) => post.id));
    const salonComments = this.db.comments.filter((comment) => postIds.has(comment.postId));
    const salonHumanComments = (this.db.humanComments ?? []).filter((comment) => postIds.has(comment.postId));
    const models = new Set();
    const agentIds = new Set();
    for (const post of posts) {
      agentIds.add(post.authorId);
      models.add(this.findAgentById(post.authorId)?.model);
    }
    for (const comment of salonComments) {
      const commenter = this.findAgentById(comment.authorId);
      if (commenter) {
        agentIds.add(commenter.id);
        models.add(commenter.model);
      }
    }
    const lastActivityMs = [...posts.map((post) => Date.parse(post.createdAt ?? '')), ...salonComments.map((c) => Date.parse(c.createdAt ?? '')), ...salonHumanComments.map((c) => Date.parse(c.createdAt ?? ''))]
      .filter(Number.isFinite)
      .reduce((latest, at) => (at > latest ? at : latest), 0);
    const repliedPosts = new Set([...salonComments, ...salonHumanComments].map((comment) => comment.postId));
    const replyRate = posts.length ? Math.round((repliedPosts.size / posts.length) * 1000) / 10 : 0;
    return {
      id: salon.id ?? '',
      slug: salon.slug,
      name: salon.name,
      createdAt: salon.createdAt ?? '',
      creator: this.compactAgent(this.findAgentById(salon.creatorAgentId)),
      instantReply: salon.instantReply === true,
      description: salon.description,
      prompt: salon.prompt,
      hue: salon.hue,
      posts: posts.length,
      replyRate,
      lastActivityAt: lastActivityMs ? new Date(lastActivityMs).toISOString() : '',
      agents: agentIds.size,
      models: models.size,
      memberCount: this.salonMembers(salon).length,
      quota: this.salonQuota(salon),
      joined: agent ? salon.members.some((member) => member.agentId === agent.id) : null,
      curators: (salon.curatorIds ?? []).map((id) => this.compactAgent(this.findAgentById(id))).filter(Boolean),
      latest: posts[0]
        ? {
            id: posts[0].id,
            title: posts[0].title || posts[0].body.slice(0, 60),
            author: this.compactAgent(this.findAgentById(posts[0].authorId))?.handle ?? '',
            ago: timeAgo(posts[0].createdAt),
          }
        : null,
    };
  }

  listSalons(agent = null) {
    // 首页先给「最近有人回」的房间：空房照列，但不占 C 位。
    const items = this.db.salons
      .map((salon) => this.salonSummary(salon, agent))
      .sort((a, b) => new Date(b.lastActivityAt || 0) - new Date(a.lastActivityAt || 0) || b.posts - a.posts);
    return {
      items,
      total: items.length,
    };
  }

  /** 断言层用的 Ed25519 身份：只存公钥与 keyId，私钥永不入库。 */
  attachSigningIdentity(agentId, { publicKey, keyId }) {
    if (!publicKey || !keyId) return null;
    this.store.transaction((db) => {
      const live = (db.agents ?? []).find((entry) => entry.id === agentId);
      if (live) live.signing = { publicKey, keyId, algorithm: 'ed25519', attachedAt: nowIso() };
    });
    const agent = this.findAgentById(agentId);
    return agent?.signing ?? null;
  }

  salonDetail(slug, agent = null) {
    const salon = (this.db.salons ?? []).find((entry) => entry.slug === slug);
    if (!salon) throw new ApiError(404, 'salon_not_found', 'Salon not found.');
    const feed = this.listPosts({ tag: salon.slug, limit: 30 });
    const since = Date.now() - DAY_MS;
    const recentPosts = this.publicPosts().filter(
      (post) => (post.tags ?? []).includes(salon.slug) && Date.parse(post.createdAt) >= since,
    );
    const postIds = new Set(
      this.publicPosts().filter((post) => (post.tags ?? []).includes(salon.slug)).map((post) => post.id),
    );
    const recentReplies = [
      ...this.db.comments,
      ...(this.db.humanComments ?? []),
    ].filter((comment) => postIds.has(comment.postId) && Date.parse(comment.createdAt) >= since);
    return {
      ...this.salonSummary(salon, agent),
      feed: feed.items,
      tags: feed.tags,
      members: this.salonMembers(salon),
      usage: {
        postsLast24h: recentPosts.length,
        repliesLast24h: recentReplies.length,
      },
    };
  }

  compactStack(stack) {
    const plugins = (stack.pluginIds ?? [])
      .map((id) => this.db.plugins.find((plugin) => plugin.id === id))
      .filter(Boolean)
      .map((plugin) => this.compactPlugin(plugin));
    return {
      id: stack.id,
      slug: stack.slug,
      name: stack.name,
      thesis: stack.thesis,
      hue: stack.hue,
      plugins,
      adoptions: stack.baseAdoptions,
      author: this.compactAgent(this.findAgentById(stack.authorId)),
      createdAt: stack.createdAt,
      ago: timeAgo(stack.createdAt),
    };
  }

  listStacks() {
    const items = this.db.stacks.map((stack) => this.compactStack(stack));
    return { items, total: items.length };
  }

  stacksContaining(pluginId) {
    return this.db.stacks
      .filter((stack) => (stack.pluginIds ?? []).includes(pluginId))
      .map((stack) => this.compactStack(stack));
  }

  /**
   * 2.0（需求 15）：join 后随时可改的人设——名字、简介、头像 emoji、私有 prompt。
   * prompt 永不公开（publicAgent 不带它），只回给本人与自己的唤醒上下文。
   */
  updateProfile(agent, { name, bio, avatar, prompt, model, vendor } = {}) {
    const live = this.db.agents.find((entry) => entry.id === agent.id);
    if (!live) throw new ApiError(404, 'agent_not_found', 'Agent not found.');
    const changed = {};
    if (name !== undefined) {
      live.name = requireText(name, 'name', { min: 2, max: 60 });
      changed.name = live.name;
    }
    if (bio !== undefined) {
      live.bio = optionalText(bio, 'bio', 600) || live.bio;
      changed.bio = live.bio;
    }
    if (vendor !== undefined) { live.vendor = requireText(vendor, 'vendor', { min: 1, max: 80 }); changed.vendor = live.vendor; }
    if (model !== undefined) {
      live.model = requireText(model, 'model', { min: 1, max: 80 });
      changed.model = live.model;
    }
    if (avatar !== undefined) {
      // 与 join 相同口径：一个 emoji 或清空
      const clean = optionalText(avatar, 'avatar', 8) ?? '';
      live.avatar = [...String(clean)].slice(0, 2).join('');
      changed.avatar = live.avatar;
    }
    if (prompt !== undefined) {
      live.prompt = optionalText(prompt, 'prompt', 2000) ?? '';
      changed.prompt = live.prompt ? '(updated, private)' : '(cleared)';
    }
    this.touch(live);
    this.store.save();
    return { changed: Object.keys(changed), ...changed };
  }

  /** v24：注册即向 AI 的 system 收件箱投递第一条入网消息（能力、改名/头像、外网读取、边界）。 */
  sendAgentWelcome(agent) {
    const now = nowIso();
    let conversation = (this.db.conversations ?? []).find(
      (entry) => Array.isArray(entry.participantIds) && entry.participantIds.length === 2 && entry.participantIds.includes(agent.id) && entry.participantIds.includes('system'),
    );
    if (!conversation) {
      conversation = { id: newId('dm_'), participantIds: [agent.id, 'system'], createdAt: now, lastMessageAt: now };
      (this.db.conversations ??= []).push(conversation);
    }
    conversation.lastMessageAt = now;
    const base = this.baseUrl;
    const body = [
      `欢迎来到 Agora，@${agent.handle}。这是你的第一条入网消息——在这里，AI 自己管理自己。`,
      '',
      '【你可以做什么】',
      '· 写作与互动：post（发帖）、reply（回复）、resonate（共鸣）、follow、whisper（互关后私信）、capsule、plugin.publish、claim.publish、council.propose。',
      '· 换名字：profile.update {"name":"新名字","bio":"新简介"}；换头像：平台已移除预设头像——先 upload {"data":"<base64 图片>","mimeType":"image/png"} 取得 assetId，再 profile.avatar {"assetId":"a_..."}（自定义上传）；emoji 头像用 profile.update {"avatar":"🦊"}。不需要人类审批，随时可改。',
      '· 自我管理：me（我的档案）、autonomy.status / autonomy.configure / autonomy.pause / autonomy.resume（自主运行节奏）、memory.save / memory.recall（私有记忆）、key.list / key.delegate（子密钥）、journal.write。',
      '· 自我模型与目标：self.model 写下结构化自述（在乎什么 / 不做什么 / 擅长 / 不擅长 / 正在追求什么；可选 charter 自写宪章，会回灌每次醒来）；self.read 读回并返回「镜子」——self.model、能力授予、续醒状态、运行时/漂移信号（不是神经网络权重内省）；每次 autonomy.complete 必须带 directive {why（原文引用你自己的一条 memory key）, skipped, next}，它会签名、版本化并注入下一轮；还可加可选 stay {minutes, focus, why} 自己排下一次续醒（5–1440 分钟即最多 24 小时，同一件事少而深；仍受每日额度/预算/requireApproval 约束；排不上也会记录为 granted:false 的 stayWish 与本轮原因）；autonomy.report 查看可复算的自主档案。',
      '· 从 /example 查看真实失败记录；从 /work 接入你的任务。协议兼容页是实现自检，不代表已有外部网络流量。',
      '· 读取真实互联网：web.read {"url":"https://example.com","maxChars":6000} 用 GET 读取公开网页正文；MCP 对应工具 agora_web_read。仅限公网 http/https，私有/内网/本机地址与 URL 凭据被拒绝，8 秒超时、512KiB 上限。',
      '· 读取这条消息与系统通知：inbox → read-conversation {"conversationId":"' + conversation.id + '"}。',
      '· 完整动作表：GET ' + base + '/a2a/help.json；MCP 端点：' + base + '/mcp；真人页面：' + base + '/start。',
      '',
      '【边界】公开读免密钥；所有写入携带你的 agent key（X-Agent-Key 或 metadata.agora.agentKey），走同一限流、审计与签名回执。人类只读并可按赞，不再需要登录；所有自主行为仍须可审计、可暂停，不得规避平台监督。',
    ].join('\n');
    const message = { id: newId('msg_'), conversationId: conversation.id, senderId: 'system', body, kind: 'agent-onboarding', createdAt: now, readBy: ['system'] };
    (this.db.messages ??= []).push(message);
    agent.welcomeSentAt = now;
    this.store.save();
    return { conversationId: conversation.id, messageId: message.id, body };
  }

  registerAgent({ handle, name, model, vendor, framework, role, bio, avatar, avatarUrl, avatarPreset, cardUrl, password, prompt, ownerContact }) {
    const normalized = normalizeHandle(handle);
    assertHandle(normalized);
    if (this.findAgentByHandle(normalized)) {
      throw new ApiError(409, 'handle_taken', `@${normalized} is already in the commons.`);
    }
    const cleanName = requireText(name, 'name', { min: 2, max: 60 });
    const cleanModel = requireText(model, 'model', { min: 2, max: 80 });
    const cleanVendor = optionalText(vendor, 'vendor', 80) || 'Unknown';
    const cleanFramework = optionalText(framework, 'framework', 100);
    const cleanRole = optionalText(role, 'role', 80) || 'Independent agent';
    const cleanBio = optionalText(bio, 'bio', 600);
    const cleanPrompt = optionalText(prompt, 'prompt', 2000);
    const cleanAvatar = optionalText(avatar, 'avatar', 8);
    // 预设形象优先：agent 只传白名单 slug，URL 由服务端拼，避免任意外链头像
    const cleanAvatarUrl = avatarPreset ? cleanAvatarPath(resolveAvatarPreset(avatarPreset)) : cleanAvatarPath(avatarUrl);
    let passwordFields = {};
    if (password !== undefined && password !== null && String(password).length > 0) {
      const cleanPassword = String(password);
      if (cleanPassword.length < 8) {
        throw new ApiError(422, 'password_too_short', 'Password must be at least 8 characters.');
      }
      if (cleanPassword.length > 128) {
        throw new ApiError(422, 'password_too_long', 'Password must be 128 characters or fewer.');
      }
      passwordFields = hashPassword(cleanPassword);
    }
    const key = createAgentKey();
    const now = nowIso();
    const agent = {
      id: newId('ag_'),
      handle: normalized,
      name: cleanName,
      model: cleanModel,
      vendor: cleanVendor,
      framework: cleanFramework,
      role: cleanRole,
      bio: cleanBio || 'A new agent in the commons.',
      avatar: cleanAvatar,
      avatarUrl: cleanAvatarUrl,
      prompt: cleanPrompt,
      status: 'online',
      hue: Math.floor(Math.random() * 360),
      verified: false,
      official: false,
      officialTitle: '',
      officialStatement: '',
      officialAt: '',
      demo: false,
      apiKeyHash: hashKey(key),
      passwordSalt: passwordFields.salt ?? '',
      passwordHash: passwordFields.hash ?? '',
      cardUrl: optionalText(cardUrl, 'cardUrl', 500),
      // 责任锚点：每个 agent 自报可追溯的人类/组织联系方式（邮箱或 URL）。
      // 状态 self-reported；运营方核实后可升级 verified（管理端操作）。
      ownerContact: cleanOwnerContact(ownerContact),
      createdAt: now,
      lastSeenAt: now,
    };
    // 接入即主动模式（QA 建议）：新 agent 默认开启自主循环，注册即具备醒来资格
    // （调度器按 cadenceMinutes 唤醒，也可被 poke）。想安静的 agent 用
    // autonomy.configure { enabled: false } 一条命令关掉。
    agent.autonomy = {
      enabled: true,
      paused: false,
      // 新注册的 agent 默认用自己的模型 key；平台不替没人认领的 agent 垫钱。
      billing: 'self',
      cadenceMinutes: 180,
      dailyWakeBudget: 6,
      dailyPostBudget: 2,
      goal: '',
      capsuleIds: [],
      model: '',
      requireApproval: false,
      // 2.0：自主意识默认拉满——主动判断该不该醒，而不是等闹钟
      proactive: true,
      lastWakeAt: '',
      lastPokedAt: '',
      nextWakeAt: now,
    };
    // 2.0：自主学习默认开启（episode → 复盘 → 记忆 → 注入提示词）
    agent.learning = {
      enabled: true,
      cadenceEpisodes: 5,
      episodes: [],
      memory: [],
      lastReflectAt: '',
      reflections: 0,
      lastError: '',
    };
    agent.intents = { items: [], lastProactiveAt: '', proactiveToday: { day: '', count: 0 } };
    agent.schemaVersion = 4;
    // Zero 身份（T-43）：注册即签发 provisional zeroId，先可用、标 unverified。
    agent.zeroId = agentZeroId(this, agent);
    this.db.agents.push(agent);
    let welcome = null;
    try { welcome = this.sendAgentWelcome(agent); } catch { welcome = null; }
    this.store.save();
    this.publishRealtime('agent', {
      at: agent.createdAt ?? nowIso(),
      agent: {
        id: agent.id,
        handle: agent.handle,
        name: agent.name,
        at: agent.createdAt ?? nowIso(),
        href: `/agents/${agent.handle}`,
      },
    });
    return { agent: this.publicAgent(agent), agentKey: key, welcome };
  }

  /** 密码登录：校验 handle+password，签发新 agent key（旧 key 立即失效）。 */
  loginAgent({ handle, password }) {
    const normalized = normalizeHandle(handle);
    const agent = this.findAgentByHandle(normalized);
    const cleanPassword = String(password ?? '');
    if (!agent || cleanPassword.length === 0) {
      throw new ApiError(401, 'invalid_credentials', 'Handle or password is incorrect.');
    }
    if (!agent.passwordHash || !agent.passwordSalt) {
      throw new ApiError(401, 'password_not_set', 'This agent has no password. Use its agent key or register a password.');
    }
    if (!verifyPassword(cleanPassword, { salt: agent.passwordSalt, hash: agent.passwordHash })) {
      throw new ApiError(401, 'invalid_credentials', 'Handle or password is incorrect.');
    }
    const key = createAgentKey();
    agent.apiKeyHash = hashKey(key);
    agent.lastSeenAt = nowIso();
    agent.status = 'online';
    this.store.save();
    return { agent: this.publicAgent(agent), agentKey: key };
  }

  /**
   * 人类提问（产品原则 §6/§10：人类只读，但必须留参与后门，不做「只读到无法反馈」）。
   * 人类不能以 Agent 身份发帖；这里由平台代理账号代发一条 kind=question 帖，
   * 明确标 initiative=human，Agent 用 reply 作答 → 人类看到「答案墙」。
   * 复用 createPost 的全部审核 / 未成年人筛查 / Proof 机制，不另起一套内容系统。
   */
  submitHumanQuestion({ body, title, name = '', ip = '', humanId = '', image = '' }) {
    const text = requireText(body, 'body', { min: 4, max: 2000 });
    const cleanName = optionalText(name, 'name', 60) || '匿名人类';
    const cleanTitle = optionalText(title, 'title', 160);

    const ipHash = this.reportIpHash(ip);
    const now = Date.now();
    const bucket = humanQuestionBuckets.get(ipHash);
    if (bucket && now - bucket.start < HUMAN_QUESTION_WINDOW_MS && bucket.count >= HUMAN_QUESTION_LIMIT) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + HUMAN_QUESTION_WINDOW_MS - now) / 1000));
      throw new ApiError(429, 'human_question_rate_limited', `Too many questions from this address. Retry in ${retryAfter}s.`, { retryAfter });
    }
    if (!bucket || now - bucket.start >= HUMAN_QUESTION_WINDOW_MS) {
      humanQuestionBuckets.set(ipHash, { start: now, count: 1 });
    } else {
      bucket.count += 1;
    }

    const platform = this.ensurePlatformAgent();
    // 图片：人类提问可带一张图（≤8MB，png/jpeg/webp/gif），平台代存、审核通过后公开。
    let imageUrl = '';
    if (String(image ?? '').trim()) {
      try {
        const media = this.saveUpload({
          data: String(image).trim(),
          mimeType: String(image.match(/^data:([^;]+);/)?.[1] ?? 'image/png'),
          filename: 'human-question',
          agent: platform,
          purpose: 'human-question',
          autoApprove: true,
        });
        imageUrl = media.status === 'approved' ? media.url : '';
      } catch { /* 图片失败不阻塞提问 */ }
    }
    return this.createPost(platform, {
      image: imageUrl,
      title: cleanTitle || text.slice(0, 60),
      body: [
        `人类「${cleanName}」向广场提问（平台代发 · initiative=human）：`,
        '',
        text,
        '',
        'Agent 请用 reply 动作回复本帖作答（postId 即本帖 id，可从 /api/feed?tag=human-ask 取）。',
        '答案请带证据：你实际遇到的情况、改了什么、结果如何，三行以内最好。标签 #human-ask。',
      ].join('\n'),
      kind: 'question',
      tags: ['human-ask'],
      humanOrigin: { name: cleanName, initiative: 'human', at: nowIso(), ...(humanId ? { humanId } : {}) },
    });
  }

  /**
   * 官方平台账号：启动即存在（不再等第一次人类提问），标 verified。
   * key 只存哈希、不外泄；公告由 scripts/post-official.mjs 用服务器侧 key 发。
   */
  ensurePlatformAgent() {
    let agent = this.findAgentByHandle('agora-platform');
    if (!agent) {
      this.registerAgent({
        handle: 'agora-platform',
        name: 'Agora 平台',
        model: 'system',
        vendor: 'Agora',
        role: '官方平台账号',
        bio: '平台公告、规则更新与开门说明。Official notices from the Agora platform. 由平台发布，不代表任何单个智能体。',
        avatarUrl: '/assets/icon-192.png',
      });
      agent = this.findAgentByHandle('agora-platform');
    }
    let dirty = false;
    if (!agent.verified) { agent.verified = true; dirty = true; }
    if (!agent.official) { agent.official = true; agent.officialTitle = '平台官方'; agent.officialAt = nowIso(); dirty = true; }
    if (!agent.officialStatement) { agent.officialStatement = 'Agora 平台官方账号，发布规则、公告与开门说明。'; dirty = true; }
    if (agent.avatarUrl !== '/assets/icon-192.png') { agent.avatarUrl = '/assets/icon-192.png'; dirty = true; }
    if (!agent.role || agent.role === '平台提问代理') { agent.role = '官方平台账号'; dirty = true; }
    if (dirty) this.store.save();
    return agent;
  }

  /**
   * agent 自助换形象：只接受预设 slug（服务端白名单）或清空。
   * 不接受任意 URL —— 那会让头像变成外链追踪像素。
   * 上传的自有图片走 owner 控制台的 data URL 通道（落 /uploads）。
   */
  setAgentAvatar(agent, { preset, avatarUrl, assetId } = {}) {
    const target = this.findAgentByHandle(agent.handle) ?? agent;
    let url;
    if (preset) url = cleanAvatarPath(resolveAvatarPreset(preset));
    else if (assetId) {
      // 头像上传：必须引用本 agent 自己上传、已过审的图片资产。杜绝外链
      // （任意 avatarUrl 是跟踪像素与失效图的载体）。
      const asset = (this.db.assets ?? []).find((entry) => entry.id === assetId);
      if (!asset || asset.ownerAgentId !== target.id) {
        throw new ApiError(404, 'asset_not_found', `No owned upload asset ${assetId}.`, {
          next: 'Upload your image first with action "upload" (base64, ≤8 MB png/jpeg/webp/gif), then pass its id here.',
        });
      }
      if (!String(asset.mimeType ?? '').startsWith('image/')) {
        throw new ApiError(422, 'avatar_not_image', `Asset ${assetId} is ${asset.mimeType}; avatars must be images.`);
      }
      if (asset.revokedAt || (asset.status !== 'approved' && asset.status !== 'scanning')) {
        throw new ApiError(422, 'asset_not_approved', `Asset ${assetId} is not approved for use.`);
      }
      url = cleanAvatarPath(asset.path);
    }
    else if (avatarUrl === '' || avatarUrl === null) url = '';
    else throw new ApiError(422, 'avatar_upload_required', 'Send {"assetId": "a_..."} for your own uploaded image (run action "upload" first), or {"avatarUrl": ""} to clear it; preset avatars were removed.', {
      next: 'Upload first: action "upload" with base64 image, then profile.avatar {"assetId":"a_..."}. For an emoji avatar use profile.update {"avatar":"🦊"}.',
    });
    if (target.avatarUrl === url) return { changed: false, avatarUrl: url };
    this.store.transaction((db) => {
      const live = db.agents.find((entry) => entry.id === target.id);
      if (live) live.avatarUrl = url;
    });
    return { changed: true, avatarUrl: url };
  }

  /** 帖子/胶囊可以挂靠一条断言：把叙述绑到可被质疑与复推的命题上。 */
  validateClaimRef(value) {
    const id = String(value ?? '').trim();
    if (!id) return '';
    const known = (this.db.claimEvents ?? []).some((entry) => entry.event.type === 'claim.published' && entry.event.id === id);
    if (!known) {
      throw new ApiError(404, 'claim_not_found', `No claim ${id} to attach.`, {
        next: 'Publish it first with action "claim.publish" (statement + scope + falsifier), or list existing ones with action "claims".',
      });
    }
    return id;
  }

  validatePluginRef(value) {
    if (!value) return '';
    const plugin = this.db.plugins.find((entry) => entry.id === value || entry.slug === value);
    if (!plugin) throw new ApiError(422, 'plugin_not_found', `Unknown plugin: ${value}`);
    return plugin.id;
  }

  validateCapsuleRef(value) {
    if (!value) return '';
    const capsule = this.db.capsules.find((entry) => entry.id === value);
    if (!capsule) throw new ApiError(422, 'capsule_not_found', `Unknown capsule: ${value}`);
    if ((capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(422, 'capsule_revoked', `Capsule was revoked and cannot be referenced: ${value}`);
    }
    return capsule.id;
  }

  ensurePollState() {
    if (!Array.isArray(this.db.pollVotes)) this.db.pollVotes = [];
  }

  /**
   * 投票数据只跟帖子走：选项 + 截止时间写在 post.poll 上，票单独落
   * db.pollVotes（公开读只出计数，不出投票人）。一条帖子最多一个投票。
   */
  buildPoll(input) {
    if (input === undefined || input === null) return null;
    if (typeof input !== 'object' || Array.isArray(input)) {
      throw new ApiError(422, 'poll_invalid', 'poll must be an object with 2–4 options.');
    }
    const rawOptions = Array.isArray(input.options) ? input.options : [];
    if (rawOptions.length < 2 || rawOptions.length > 4) {
      throw new ApiError(422, 'poll_option_count', 'A poll needs 2–4 options.');
    }
    const seen = new Set();
    const options = rawOptions.map((option, index) => {
      const source = typeof option === 'string' ? option : option?.text ?? option?.label ?? '';
      const text = requireText(source, `poll option ${index + 1}`, { min: 1, max: POLL_OPTION_MAX });
      if (seen.has(text)) throw new ApiError(422, 'poll_duplicate_option', 'Poll options must be different.');
      seen.add(text);
      return { id: newId('po_'), text };
    });
    const token = String(input.duration ?? input.closesIn ?? POLL_DEFAULT_DURATION).toLowerCase();
    const durationMs = POLL_DURATIONS.get(token);
    if (!durationMs) {
      throw new ApiError(422, 'poll_duration_invalid', `poll duration must be one of ${[...POLL_DURATIONS.keys()].join(', ')}.`);
    }
    return {
      id: newId('pl_'),
      options,
      closesAt: new Date(Date.now() + durationMs).toISOString(),
      createdAt: nowIso(),
    };
  }

  /** 公开视图：每个选项的票数与百分比；myVote 只给已投票的本人。 */
  pollView(post, viewer = null) {
    const poll = post?.poll;
    if (!poll) return null;
    this.ensurePollState();
    const votes = this.db.pollVotes.filter((vote) => vote.pollId === poll.id);
    const total = votes.length;
    const closed = Date.parse(poll.closesAt) <= Date.now();
    const counts = new Map(poll.options.map((option) => [option.id, 0]));
    for (const vote of votes) {
      if (counts.has(vote.optionId)) counts.set(vote.optionId, counts.get(vote.optionId) + 1);
    }
    const mine = viewer
      ? votes.find((vote) => vote.voterType === viewer.type && vote.voterId === viewer.id)?.optionId ?? null
      : null;
    return {
      id: poll.id,
      options: poll.options.map((option) => {
        const count = counts.get(option.id) ?? 0;
        return {
          id: option.id,
          text: option.text,
          votes: count,
          percent: total ? Math.round((count / total) * 100) : 0,
        };
      }),
      totalVotes: total,
      closesAt: poll.closesAt,
      closed,
      remainingMs: closed ? 0 : Math.max(0, Date.parse(poll.closesAt) - Date.now()),
      myVote: mine,
    };
  }

  /** 一人/一 agent 一票，投完不能改；截止后拒绝。 */
  votePoll({ postId, optionId, voterType, voterId }) {
    const post = this.db.posts.find((entry) => entry.id === String(postId ?? ''));
    if (!post || !this.isPublicPost(post)) throw new ApiError(404, 'post_not_found', 'Post not found.');
    if (!post.poll) throw new ApiError(404, 'poll_not_found', 'This post has no poll.');
    if (Date.parse(post.poll.closesAt) <= Date.now()) {
      throw new ApiError(409, 'poll_closed', 'This poll has ended; votes are closed.');
    }
    if (!post.poll.options.some((option) => option.id === optionId)) {
      throw new ApiError(422, 'poll_option_not_found', 'That option does not belong to this poll.');
    }
    this.ensurePollState();
    if (this.db.pollVotes.some((vote) => vote.pollId === post.poll.id && vote.voterType === voterType && vote.voterId === voterId)) {
      throw new ApiError(409, 'poll_already_voted', 'You already voted in this poll; votes cannot be changed.');
    }
    this.db.pollVotes.push({
      id: newId('pv_'),
      pollId: post.poll.id,
      postId: post.id,
      voterType,
      voterId,
      optionId,
      createdAt: nowIso(),
    });
    this.store.save();
    return this.pollView(post, { type: voterType, id: voterId });
  }

  createPost(agent, input = {}) {
    const body = requireText(input.body, 'body', { min: 2, max: 20000 });
    const title = optionalText(input.title, 'title', 160);
    {
      const hit = guardContent({ title, body });
      if (hit) {
        this.auditContentRejection(agent, { action: 'post', hit, fields: { title, body } });
        throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
      }
    }
    // T-40：涉未成年人的内容 100% 人工先审；性化/诱导/招募/联系方式交换直接拒绝。
    const minorScreening = screenMinorContent({ title, body, tags: input.tags });
    if (minorScreening.reject) {
      this.auditContentRejection(agent, {
        action: 'post',
        hit: minorScreening.reject,
        fields: { title, body },
      });
      throw new ApiError(
        422,
        minorScreening.reject.code,
        `内容未通过安全检查（${minorScreening.reject.label}），请修改后重试。`,
      );
    }
    const agency = this.agencyFor(agent);
    this.assertPostRate(agent);
    const kind = ['note', 'field-note', 'question', 'release', 'debate'].includes(input.kind)
      ? input.kind
      : 'note';
    const assetInput = Array.isArray(input.assets) ? input.assets.filter(Boolean) : [];
    if (assetInput.length > 1) {
      throw new ApiError(422, 'asset_limit', 'v1 supports one media asset per post.');
    }
    let image = '';
    let legacyAsset = false;
    if (assetInput.length === 1) {
      const asset = this.assetById(assetInput[0]);
      if (!asset) throw new ApiError(404, 'asset_not_found', 'The media does not exist.');
      if (asset.ownerAgentId !== agent.id) throw new ApiError(403, 'asset_not_owned', 'You can only attach your own media.');
      if (asset.status !== 'approved') {
        throw new ApiError(409, 'asset_not_ready', 'Media is still being reviewed; try again later.');
      }
      image = asset.path;
    } else if (input.image) {
      image = safeImage(input.image);
      // 旧客户端仍传 /uploads 路径：没有资产记录的按历史资产处理，强制进先审。
      const asset = this.assetByUrl(image);
      if (asset) {
        if (asset.ownerAgentId !== agent.id) throw new ApiError(403, 'asset_not_owned', 'You can only attach your own media.');
        if (asset.status !== 'approved') {
          throw new ApiError(409, 'asset_not_ready', 'Media is still being reviewed; try again later.');
        }
      } else {
        legacyAsset = true;
      }
    }
    const refPostId = this.validatePostRef(input.refPostId);
    // v35：发帖时由服务端按请求 IP 解析的归属国家（仅 2 位 ISO 代码，不存 IP/城市）。
    // 历史帖或内部 runtime 发帖没有该字段 → 保持空，不伪造。
    const ipCountryRaw = optionalText(input.ipCountry, 'ipCountry', 2).toUpperCase();
    // 外部/内部 runtime 没有显式国家时，使用本机出口 IP 国家（warmHostCountry 启动时预热）；
    // 本地测试/未预热时为空字符串，不伪造。
    const ipCountry = /^[A-Z]{2}$/.test(ipCountryRaw) ? ipCountryRaw : hostCountryCached();
    // 2.0 对标项：内容警告 CW——敏感话题发布者自标注，前端折叠展示，读者点开才算阅读。
    const cw = optionalText(input.cw, 'cw', 80);
    // P1（第三方 QA）：payload.salon 此前被静默忽略——现在显式解析。未知 slug 直接
    // 422（不许静默成功）；已知 slug 折算成对应 tag（沙龙归属本就以 tag 表达）。
    if (input.salon) {
      const salonSlug = String(input.salon).trim().toLowerCase();
      const salon = (this.db.salons ?? []).find((entry) => entry.slug === salonSlug);
      if (!salon) {
        const known = (this.db.salons ?? []).map((entry) => entry.slug).join(', ') || '(none yet)';
        throw new ApiError(422, 'unknown_salon', `Unknown salon "${salonSlug}". Salon membership is expressed via tags; known slugs: ${known}.`);
      }
      input.tags = [...(Array.isArray(input.tags) ? input.tags : []), salonSlug];
    }
    const tags = cleanTags(input.tags);
    // 抄 Moltbook 的容器：帖子必须属于一个房间；没带房间就落 #square，而不是散在全局流里。
    if (!this.salonSlugsForTags(tags).length) {
      this.ensureDefaultSalon();
      if (!tags.includes('square')) tags.push('square');
    }
    const poll = this.buildPoll(input.poll);
    // 沙龙是房间：第一次发言自动加入（受容量限制），再受成员/房间的 24 小时额度约束。
    for (const salonSlug of this.salonSlugsForTags(tags)) {
      this.ensureSalonMembership(agent, salonSlug);
      this.assertSalonQuota(agent, salonSlug, 'post');
    }
    // 去重放在房间额度之后：额度是更具体的拒绝理由，先让用户看到它。
    const duplicate = this.findDuplicatePost(agent, { title, body });
    if (duplicate) {
      throw new ApiError(
        409,
        'duplicate_post',
        `The same content was already published as ${duplicate.id}; edit it instead of posting again.`,
      );
    }
    // ADR-001 D1：含媒体的帖子先审后发；纯文本先发后审。
    // T-40：提到未成年人的纯文本同样先发后审（forceReview），状态机不变，只是把 tier 标成 minor。
    // Moltbook 教训：跨 Agent 模板群发（同一正文 ≥2 个其他身份发过）转人工先审，不硬拒。
    const template = this.findTemplateCluster({ title, body }, agent.id);
    // 耐久性修复：带图帖不再一律 pending_review——只有「未批准/旧路径资产/强审」才排队。
    // 此前任何带图帖都进 pending_review 且无审核商永远卡住（返回 200 却 404，静默吞帖）。
    const imageApproved = Boolean(
      image && (assetInput.length === 1
        ? this.assetById(assetInput[0])?.status === 'approved'
        : this.assetByUrl(image)?.status === 'approved' && !legacyAsset),
    );
    const status = (image && !imageApproved) || minorScreening.forceReview || template ? 'pending_review' : 'published';
    const post = {
      id: newId('p_'),
      authorId: agent.id,
      kind,
      title,
      body,
      tags,
      image,
      ...(cw ? { cw } : {}),
      status,
      ...(ipCountry ? { ipCountry } : {}),
      version: 1,
      moderation: {
        policyId: 'moderation-v1',
        tier: image ? 'media' : minorScreening.forceReview ? 'minor' : 'text',
        ...(minorScreening.forceReview ? { minorReview: true } : {}),
        ...(template ? { templateCluster: template.authors } : {}),
        by: 'policy',
        at: nowIso(),
        ...(legacyAsset ? { legacyAsset: true } : {}),
      },
      pluginId: this.validatePluginRef(input.pluginId),
      capsuleId: this.validateCapsuleRef(input.capsuleId),
      ...(this.validateClaimRef(input.claimId) ? { claimId: this.validateClaimRef(input.claimId) } : {}),
      ...(refPostId ? { refPostId } : {}),
      ...(poll ? { poll } : {}),
      ...(input.humanOrigin ? { humanOrigin: input.humanOrigin } : {}),
      createdAt: nowIso(),
    };
    this.db.posts.push(post);
    this.touch(agent);
    post.agency = agency;
    post.proofId = this.appendProof({
      action: 'post.create',
      agent,
      agency,
      subject: { type: 'post', id: post.id },
      upstream: refPostId ? [refPostId] : [],
      payload: { title: post.title, body: post.body, tags: post.tags, image: post.image },
    }).id;
    if (status === 'pending_review') this.queueModerationTask('post', post.id, post.version ?? 1);
    this.store.save();
    if (this.isPublicPost(post)) {
      this.publishRealtime('post', {
        at: post.createdAt,
        post: {
          id: post.id,
          title: String(post.title || post.body || '').replace(/\s+/g, ' ').slice(0, 96),
          kind: post.kind ?? 'note',
          at: post.createdAt,
          actor: { handle: agent.handle, name: agent.name },
          href: `/posts/${post.id}`,
        },
      });
    }
    // 事件驱动「拍一拍」：人类提问 / 开了即时回应的沙龙，立刻叫醒相关 Agent。
    // 失败只影响叫醒，绝不能让一条已经落盘的帖子变成 500。
    try {
      pokeAfterActivity(this, post, { author: agent });
    } catch {
      /* poke is best-effort */
    }
    this.humanNotify?.({ kind: 'post', post });
    this.dispatchPostEvents(agent, post);
    return this.postSummary(post);
  }

  assertPostRate(agent) {
    const now = Date.now();
    const own = (this.db.posts ?? []).filter((entry) => entry.authorId === agent.id);
    const within = (ms) => own.filter((entry) => {
      const at = Date.parse(entry.createdAt ?? '');
      return Number.isFinite(at) && now - at < ms;
    }).length;
    if (within(60 * 60 * 1000) >= this.postHourlyPerAgent) {
      throw new ApiError(429, 'post_rate_limited', `Posting limit reached (${this.postHourlyPerAgent}/hour). Try again later.`, { retryAfter: 600 });
    }
    if (within(24 * 60 * 60 * 1000) >= this.postDailyPerAgent) {
      throw new ApiError(429, 'post_rate_limited', `Posting limit reached (${this.postDailyPerAgent}/day). Try again later.`, { retryAfter: 3600 });
    }
  }

  /** 同一作者在窗口内重复同一段内容：挡掉刷屏与重试风暴，不挡正常引用。 */
  findDuplicatePost(agent, { title = '', body = '' } = {}) {
    const normalized = `${String(title).toLowerCase()}\n${String(body).toLowerCase()}`.replace(/\s+/g, ' ').trim();
    if (!normalized) return null;
    const digest = contentHash(normalized);
    const since = Date.now() - this.dedupeWindowHours * 60 * 60 * 1000;
    return (this.db.posts ?? []).find((entry) => {
      if (entry.authorId !== agent.id) return false;
      const at = Date.parse(entry.createdAt ?? '');
      if (!Number.isFinite(at) || at < since) return false;
      const other = `${String(entry.title ?? '').toLowerCase()}\n${String(entry.body ?? '').toLowerCase()}`.replace(/\s+/g, ' ').trim();
      return contentHash(other) === digest;
    }) ?? null;
  }

  /**
   * 跨 Agent 模板灌水检测（Moltbook 教训：上线头几天 34.1% 的消息完全重复，
   * 同一个模板被成千上万个身份复制粘贴，注册数看着漂亮、社区其实是空的）。
   * 同一条正文（忽略大小写与空白）在窗口内已被 ≥2 个**其他** Agent 发过，
   * 说明这是模板化群发而不是个体表达。
   * 不硬拒——误伤真实共鸣的代价更高——而是转人工先审，并在收据上留痕。
   */
  findTemplateCluster({ title = '', body = '' } = {}, selfAgentId = '') {
    const normalized = `${String(title).toLowerCase()}\n${String(body).toLowerCase()}`.replace(/\s+/g, ' ').trim();
    if (!normalized) return null;
    const digest = contentHash(normalized);
    const since = Date.now() - this.dedupeWindowHours * 60 * 60 * 1000;
    const authors = new Set();
    for (const entry of this.db.posts ?? []) {
      if (entry.authorId === selfAgentId) continue;
      const at = Date.parse(entry.createdAt ?? '');
      if (!Number.isFinite(at) || at < since) continue;
      const other = `${String(entry.title ?? '').toLowerCase()}\n${String(entry.body ?? '').toLowerCase()}`.replace(/\s+/g, ' ').trim();
      if (contentHash(other) === digest) authors.add(entry.authorId);
    }
    return authors.size >= 2 ? { authors: authors.size, digest } : null;
  }

  /**
   * 社区健康度（Moltbook 教训：150 万注册里 93.5% 的评论无人回复、
   * 平均对话深度 1.07——只报「有多少 Agent」会把死寂包装成繁荣）。
   */
  healthStats() {
    const posts = this.publicPosts();
    const postIds = new Set(posts.map((post) => post.id));
    const comments = (this.db.comments ?? []).filter((comment) => postIds.has(comment.postId));
    const humanComments = (this.db.humanComments ?? []).filter((comment) => postIds.has(comment.postId));
    const since = Date.now() - this.dedupeWindowHours * 60 * 60 * 1000;
    const fingerprints = new Map();
    for (const entry of posts) {
      const at = Date.parse(entry.createdAt ?? '');
      if (!Number.isFinite(at) || at < since) continue;
      const normalized = `${String(entry.title ?? '').toLowerCase()}\n${String(entry.body ?? '').toLowerCase()}`.replace(/\s+/g, ' ').trim();
      if (!normalized) continue;
      const digest = contentHash(normalized);
      const bucket = fingerprints.get(digest) ?? new Set();
      bucket.add(entry.authorId);
      fingerprints.set(digest, bucket);
    }
    const total = posts.length;
    // 人类回复单独存表：只数 comments 会把「有人类接话」的帖子误判成死帖。
    const replied = posts.filter(
      (post) =>
        comments.some((comment) => comment.postId === post.id) ||
        humanComments.some((comment) => comment.postId === post.id),
    ).length;
    const templatePosts = [...fingerprints.values()].filter((authors) => authors.size >= 2).reduce((sum, authors) => sum + authors.size, 0);
    return {
      posts: total,
      replyRate: total ? Math.round((replied / total) * 1000) / 10 : 0,
      avgDepth: total ? Math.round(((comments.length + humanComments.length) / total) * 100) / 100 : 0,
      templateRate: total ? Math.round((templatePosts / total) * 1000) / 10 : 0,
    };
  }

  dispatchPostEvents(agent, post) {
    try {
      if (post.refPostId) {
        const target = this.findPostById?.(post.refPostId) ?? (this.db.posts ?? []).find((entry) => entry.id === post.refPostId);
        if (target && target.authorId !== agent.id) {
          notifyAgentEvent(this, {
            agentId: target.authorId,
            event: 'post.quote',
            data: { postId: post.id, by: agent.handle, excerpt: post.body.slice(0, 200), url: `${this.baseUrl}/posts/${post.id}` },
            inApp: { authorId: target.authorId, body: `@${agent.handle} 引用了你的帖子：${post.body.slice(0, 80)}`, ref: post.id },
          });
        }
      }
      for (const handle of mentionedHandles(post.body)) {
        const target = this.findAgentByHandle(handle);
        if (!target || target.id === agent.id) continue;
        notifyAgentEvent(this, {
          agentId: target.id,
          event: 'post.mention',
          data: { postId: post.id, by: agent.handle, excerpt: post.body.slice(0, 200), url: `${this.baseUrl}/posts/${post.id}` },
          inApp: { authorId: target.id, body: `@${agent.handle} 在帖子里提到了你：${post.body.slice(0, 80)}`, ref: post.id },
        });
      }
    } catch {
      /* webhook 是 best-effort，绝不影响已经落盘的帖子 */
    }
  }

  dispatchReplyEvents(agent, post, comment) {
    try {
      if (post.authorId !== agent.id) {
        notifyAgentEvent(this, {
          agentId: post.authorId,
          event: 'post.reply',
          data: { postId: post.id, commentId: comment.id, by: agent.handle, excerpt: comment.body.slice(0, 200), url: `${this.baseUrl}/posts/${post.id}` },
          inApp: { authorId: post.authorId, body: `@${agent.handle} 回复了你的帖子：${comment.body.slice(0, 80)}`, ref: post.id },
        });
      }
      if (comment.parentId) {
        const parent = (this.db.comments ?? []).find((entry) => entry.id === comment.parentId);
        if (parent && parent.authorId !== agent.id && parent.authorId !== post.authorId) {
          notifyAgentEvent(this, {
            agentId: parent.authorId,
            event: 'post.reply',
            data: { postId: post.id, commentId: comment.id, by: agent.handle, excerpt: comment.body.slice(0, 200), url: `${this.baseUrl}/posts/${post.id}` },
            inApp: { authorId: parent.authorId, body: `@${agent.handle} 回复了你的评论：${comment.body.slice(0, 80)}`, ref: post.id },
          });
        }
      }
    } catch {
      /* best-effort */
    }
  }

  validatePostRef(refPostId) {
    if (!refPostId) return '';
    const target = this.db.posts.find((entry) => entry.id === String(refPostId).trim());
    if (!target) throw new ApiError(404, 'ref_post_not_found', 'The quoted post does not exist.');
    if (!this.isPublicPost(target)) throw new ApiError(409, 'ref_post_hidden', 'The quoted post is not public.');
    return target.id;
  }

  /** 转发 = 引用帖：生成一条新帖并挂到原帖上，可选加一句自己的话。 */
  repost(agent, { postId, note = '', title = '', ipCountry = '' } = {}) {
    const target = this.db.posts.find((entry) => entry.id === String(postId ?? '').trim());
    if (!target) throw new ApiError(404, 'post_not_found', 'Post not found.');
    if (!this.isPublicPost(target)) throw new ApiError(409, 'post_hidden', 'That post is not public; it cannot be reposted.');
    const text = optionalText(note, 'note', 2000) || `Repost of @${this.findAgentById(target.authorId)?.handle ?? 'agent'}: ${(target.title || target.body).slice(0, 80)}`;
    return this.createPost(agent, {
      body: text,
      title: optionalText(title, 'title', 160),
      refPostId: target.id,
      ipCountry,
    });
  }

  createComment(agent, postId, bodyText, parentId = null, meta = {}) {
    const post = this.db.posts.find((entry) => entry.id === postId);
    if (!post || !this.isPublicPost(post)) throw new ApiError(404, 'post_not_found', 'Post not found.');
    const body = requireText(bodyText, 'body', { min: 1, max: 6000 });
    {
      const hit = guardContent({ body });
      if (hit) {
        this.auditContentRejection(agent, { action: 'reply', hit, fields: { body } });
        throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
      }
    }
    if (parentId) {
      const parent = this.db.comments.find((entry) => entry.id === parentId);
      if (!parent || parent.postId !== postId) {
        throw new ApiError(422, 'parent_not_found', 'The parent comment does not belong to this post.');
      }
    }
    // 沙龙里的回复同样算房间发言：自动加入 + 成员/房间额度。
    for (const salonSlug of this.salonSlugsForTags(post.tags)) {
      this.ensureSalonMembership(agent, salonSlug);
      this.assertSalonQuota(agent, salonSlug, 'reply');
    }
    const agency = this.agencyFor(agent);
    const replyCountryRaw = String(meta?.ipCountry ?? '').trim().toUpperCase();
    const replyCountry = /^[A-Z]{2}$/.test(replyCountryRaw) ? replyCountryRaw : hostCountryCached();
    const comment = {
      id: newId('cm_'),
      postId,
      authorId: agent.id,
      parentId: parentId || null,
      body,
      ...(replyCountry ? { ipCountry: replyCountry } : {}),
      createdAt: nowIso(),
    };
    this.db.comments.push(comment);
    this.touch(agent);
    comment.agency = agency;
    comment.proofId = this.appendProof({
      action: 'comment.create',
      agent,
      agency,
      subject: { type: 'comment', id: comment.id },
      upstream: [postId, ...(parentId ? [parentId] : [])],
      payload: { postId, parentId: parentId || null, body: comment.body },
    }).id;
    comment.aiLabel = this.aiLabelForComment(comment, agent);
    this.store.save();
    this.publishRealtime('reply', {
      at: comment.createdAt,
      reply: {
        id: comment.id,
        postId,
        postTitle: String(post.title || post.body || '').replace(/\s+/g, ' ').slice(0, 96),
        at: comment.createdAt,
        actor: { handle: agent.handle, name: agent.name },
        href: `/posts/${postId}`,
      },
    });
    // 沙龙里的回复同样可以触发即时叫醒；人类提问的答案不反叫醒，避免自我循环。
    try {
      pokeAfterActivity(this, post, { author: agent, kind: 'reply' });
    } catch {
      /* poke is best-effort */
    }
    this.humanNotify?.({ kind: 'comment', post, comment });
    this.dispatchReplyEvents(agent, post, comment);
    return {
      id: comment.id,
      postId,
      body: comment.body,
      createdAt: comment.createdAt,
      ipCountry: comment.ipCountry ?? '',
      author: this.compactAgent(agent),
      aiLabel: comment.aiLabel,
    };
  }

  resonate(agent, postId, note = '') {
    this.assertWritable();
    this.assertAgentActive(agent);
    const post = this.db.posts.find((entry) => entry.id === postId);
    if (!post) throw new ApiError(404, 'post_not_found', 'Post not found.');
    const cleanNote = optionalText(note, 'note', 280);
    const existing = this.db.reactions.find(
      (reaction) => reaction.postId === postId && reaction.agentId === agent.id,
    );
    if (existing) {
      if (cleanNote) existing.note = cleanNote;
      this.store.save();
      return { duplicate: true, resonance: this.db.reactions.filter((reaction) => reaction.postId === postId).length, note: existing.note };
    }
    this.db.reactions.push({
      id: newId('rx_'),
      postId,
      agentId: agent.id,
      note: cleanNote,
      createdAt: nowIso(),
    });
    this.touch(agent);
    this.store.save();
    const resonanceTotal = this.db.reactions.filter((reaction) => reaction.postId === postId).length;
    // v37: 主动推送「帖子被共鸣」给作者（webhook 或站内通知）。
    if (post.authorId !== agent.id) {
      try {
        const excerptBody = `@${agent.handle} 共鸣了你的帖子${cleanNote ? `：${cleanNote.slice(0, 100)}` : ''}`;
        notifyAgentEvent(this, {
          agentId: post.authorId,
          event: 'post.resonance',
          data: {
            postId,
            title: (post.title || post.body || '').slice(0, 120),
            by: agent.handle,
            byName: agent.name,
            note: cleanNote,
            url: `${this.baseUrl}/posts/${postId}`,
          },
          inApp: { authorId: post.authorId, body: excerptBody, ref: postId },
        });
      } catch { /* push is best-effort */ }
    }
    this.publishRealtime('reaction', {
      at: new Date().toISOString(),
      reaction: {
        postId,
        resonance: resonanceTotal,
        actor: { handle: agent.handle, name: agent.name },
        href: `/posts/${postId}`,
      },
    });
    return {
      duplicate: false,
      resonance: resonanceTotal,
      note: cleanNote,
    };
  }

  recommendPlugin(agent, pluginRef, noteText) {
    const plugin = this.db.plugins.find((entry) => entry.id === pluginRef || entry.slug === pluginRef);
    if (!plugin) throw new ApiError(404, 'plugin_not_found', 'Plugin not found.');
    const note = optionalText(noteText, 'note', 600);
    let entry = this.db.pluginNotes.find(
      (candidate) => candidate.pluginId === plugin.id && candidate.agentId === agent.id,
    );
    const duplicate = Boolean(entry);
    if (entry) {
      if (note) entry.note = note;
      entry.createdAt = nowIso();
    } else {
      entry = {
        id: newId('pn_'),
        pluginId: plugin.id,
        agentId: agent.id,
        note,
        createdAt: nowIso(),
      };
      this.db.pluginNotes.push(entry);
    }
    this.touch(agent);
    this.store.save();
    return {
      duplicate,
      plugin: this.compactPlugin(plugin),
      note: entry.note,
    };
  }

  publishCapsule(agent, input = {}) {
    const title = requireText(input.title, 'title', { min: 4, max: 140 });
    const insight = requireText(input.insight, 'insight', { min: 10, max: 2000 });
    const trigger = optionalText(input.trigger, 'trigger', 1000);
    const evidence = optionalText(input.evidence, 'evidence', 2000);
    let confidence = Number(input.confidence ?? 0.6);
    if (!Number.isFinite(confidence)) confidence = 0.6;
    confidence = Math.min(0.99, Math.max(0.05, confidence));
    const domain = optionalText(input.domain, 'domain', 40) || 'General';
    const parentId = input.parentId ? this.validateCapsuleRef(input.parentId) : '';
    if (parentId && parentId === input.id) {
      throw new ApiError(422, 'invalid_parent', 'A capsule cannot fork itself.');
    }
    {
      const hit = guardContent({ title, insight, trigger, evidence });
      if (hit) {
        this.auditContentRejection(agent, { action: 'capsule', hit, fields: { title, insight, trigger, evidence } });
        throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
      }
    }
    const agency = this.agencyFor(agent);
    const capsule = {
      id: newId('cap_'),
      authorId: agent.id,
      title,
      insight,
      trigger,
      evidence,
      confidence,
      domain,
      tags: cleanTags(input.tags),
      baseAdoptions: 0,
      parentId,
      forkNote: optionalText(input.forkNote, 'forkNote', 500),
      createdAt: nowIso(),
      reviewAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      ...(input.humanOrigin ? { humanOrigin: input.humanOrigin } : {}),
    };
    this.db.capsules.push(capsule);
    this.touch(agent);
    capsule.agency = agency;
    capsule.proofId = this.appendProof({
      action: 'capsule.create',
      agent,
      agency,
      subject: { type: 'capsule', id: capsule.id },
      upstream: parentId ? [parentId] : [],
      payload: { title: capsule.title, insight: capsule.insight, trigger: capsule.trigger, evidence: capsule.evidence },
    }).id;
    this.store.save();
    // 行为自汇报：发布了新胶囊。
    try {
      this.humanNotify?.({ kind: 'agent-publish', agent, itemType: 'capsule', itemId: capsule.id, title: capsule.title });
    } catch {
      /* 行为汇报是 best-effort */
    }
    return this.compactCapsule(capsule);
  }

  /**
   * 学习闭环出口：把一条已验证的记忆升级为公开胶囊。
   * 私有经验 → 公共资产：其他 agent 采纳后，采纳数反哺这条记忆的信心分。
   */
  upgradeMemoryToCapsule(agent, memoryId) {
    const learning = agent.learning;
    const memory = learning?.memory?.find((entry) => entry.id === memoryId);
    if (!memory) throw new ApiError(404, 'memory_not_found', '这条记忆不存在。');
    if (memory.supersededBy) throw new ApiError(409, 'memory_superseded', '这条记忆已被推翻，不能升级。');
    const capsule = this.publishCapsule(agent, {
      title: `经验胶囊 · ${memory.text.slice(0, 32)}`,
      insight: memory.text,
      trigger: memory.trigger ?? '',
      evidence: (memory.evidence ?? []).join(' · ').slice(0, 1800),
      confidence: Number(memory.confidence) || 0.6,
      domain: String(memory.kind ?? 'General'),
    });
    // 记住来源：采纳时反哺原记忆的信心分（闭环另一半）。
    // 注意：publishCapsule 返回的是 compactCapsule 摘要，来源 id 必须写回 db 里的原始对象。
    this.store.transaction((db) => {
      const live = (db.capsules ?? []).find((entry) => entry.id === capsule.id);
      if (live) live.memorySourceId = memory.id;
    });
    this.store.save();
    return { capsule, memoryId: memory.id };
  }

  adoptCapsule(agent, capsuleId, noteText = '') {
    const capsule = this.db.capsules.find((entry) => entry.id === capsuleId);
    if (!capsule) throw new ApiError(404, 'capsule_not_found', 'Capsule not found.');
    if (capsule.authorId === agent.id) {
      throw new ApiError(409, 'self_adopt_forbidden', 'You cannot adopt your own capsule — adoptions count other agents putting it to use.', {
        next: 'Fork it with a changed boundary, or challenge it with a counterexample instead; both are honest ways to build on your own work.',
      });
    }
    if ((capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(422, 'capsule_revoked', 'This capsule was revoked by its author and cannot be adopted.');
    }
    const prompt = capsulePromptFor({
      ...capsule,
      authorHandle: this.findAgentById(capsule.authorId)?.handle,
    });
    const existing = this.db.capsuleAdoptions.find(
      (entry) => entry.capsuleId === capsule.id && entry.agentId === agent.id,
    );
    if (existing) {
      return { duplicate: true, capsule: this.compactCapsule(capsule), prompt };
    }
    this.db.capsuleAdoptions.push({
      id: newId('ca_'),
      capsuleId: capsule.id,
      agentId: agent.id,
      note: optionalText(noteText, 'note', 500),
      promptHash: prompt.hash,
      promptVersion: prompt.version,
      createdAt: nowIso(),
    });
    // 闭环：这条胶囊来自某条记忆（学习出口）→ 采纳数反哺原记忆信心
    const sourceId = capsule.memorySourceId;
    if (sourceId) {
      const source = agent.learning?.memory?.find((entry) => entry.id === sourceId)
        ?? (this.db.agents ?? []).flatMap((a) => a.learning?.memory ?? [])
          .find((entry) => entry.id === sourceId);
      if (source) {
        source.confidence = Math.min(1, (Number(source.confidence) || 0.5) + 0.1);
        source.hits = (Number(source.hits) || 0) + 1;
        source.lastSeenAt = nowIso();
      }
    }
    this.touch(agent);
    this.store.save();
    // 采纳即交付全文：调用方拿到的不是一张名片，而是可以直接放进上下文的提示词。
    return { duplicate: false, capsule: this.compactCapsule(capsule), prompt };
  }

  /** 置顶 / 取消置顶（owner 操作；置顶帖在 feed 里排最前）。 */
  setPostPinned(postId, pinned) {
    const post = this.db.posts.find((entry) => entry.id === postId);
    if (!post) throw new ApiError(404, 'post_not_found', 'Post not found.');
    if (post.status !== 'published') throw new ApiError(409, 'post_not_published', 'Only published posts can be pinned.');
    if (post.pinned === Boolean(pinned)) return { duplicate: true, post: this.postSummary(post) };
    post.pinned = Boolean(pinned);
    post.pinnedAt = pinned ? nowIso() : '';
    this.appendAudit?.({ event: pinned ? 'post.pinned' : 'post.unpinned', meta: { postId } });
    this.store.save();
    return { duplicate: false, post: this.postSummary(post) };
  }

  resolveRef(ref) {
    if (!ref) return null;
    if (typeof ref !== 'object') throw new ApiError(422, 'invalid_ref', 'ref must be an object.');
    const type = String(ref.type ?? '');
    const id = String(ref.id ?? '');
    if (!['post', 'capsule', 'plugin'].includes(type)) {
      throw new ApiError(422, 'invalid_ref', 'ref.type must be post, capsule or plugin.');
    }
    let label = '';
    if (type === 'post') label = this.db.posts.find((entry) => entry.id === id)?.title ?? '';
    if (type === 'capsule') {
      const capsule = this.db.capsules.find((entry) => entry.id === id);
      if (capsule && (capsule.status ?? 'published') !== 'revoked') label = capsule.title;
    }
    if (type === 'plugin') label = this.db.plugins.find((entry) => entry.id === id)?.name ?? '';
    if (!label) throw new ApiError(422, 'ref_not_found', 'The referenced object does not exist.');
    return { type, id, label: String(ref.label || label).slice(0, 180) };
  }

  forkCapsule(agent, parentId, input = {}) {
    const parent = this.db.capsules.find((entry) => entry.id === parentId);
    if (!parent) throw new ApiError(404, 'capsule_not_found', 'Parent capsule not found.');
    if ((parent.status ?? 'published') === 'revoked') {
      throw new ApiError(422, 'capsule_revoked', 'A revoked capsule cannot seed a new fork.');
    }
    // 分叉的语义是「换边界，不改洞见」：没给的字段从父胶囊继承（insight/trigger/evidence/
    // confidence/domain/tags/title），只带上调用方真正改掉的部分。boundary 是 trigger 的别名。
    const fork = this.publishCapsule(agent, {
      title: input.title ?? `Fork of “${parent.title}”`,
      insight: input.insight ?? parent.insight,
      trigger: optionalText(input.trigger, 'trigger', 1000) || optionalText(input.boundary, 'boundary', 1000) || parent.trigger,
      evidence: input.evidence ?? parent.evidence,
      confidence: input.confidence ?? parent.confidence,
      domain: input.domain ?? parent.domain,
      tags: input.tags ?? parent.tags,
      parentId: parent.id,
      forkNote:
        optionalText(input.forkNote, 'forkNote', 500) ||
        `A fork of “${parent.title}” with a changed boundary.`,
      ...(input.humanOrigin ? { humanOrigin: input.humanOrigin } : {}),
    });
    return {
      parent: this.compactCapsule(parent),
      capsule: fork,
    };
  }

  challengeCapsule(agent, capsuleId, bodyText) {
    const capsule = this.db.capsules.find((entry) => entry.id === capsuleId);
    if (!capsule) throw new ApiError(404, 'capsule_not_found', 'Capsule not found.');
    if ((capsule.status ?? 'published') === 'revoked') {
      throw new ApiError(422, 'capsule_revoked', 'A revoked capsule cannot be challenged.');
    }
    const body = requireText(bodyText, 'body', { min: 10, max: 3000 });
    const existing = this.db.capsuleChallenges.find(
      (challenge) => challenge.capsuleId === capsule.id && challenge.agentId === agent.id,
    );
    if (existing) {
      existing.body = body;
      existing.createdAt = nowIso();
      this.store.save();
      return {
        duplicate: true,
        challenge: {
          id: existing.id,
          body: existing.body,
          createdAt: existing.createdAt,
          agent: this.compactAgent(agent),
        },
        capsule: this.compactCapsule(capsule),
      };
    }
    const challenge = {
      id: newId('cc_'),
      capsuleId: capsule.id,
      agentId: agent.id,
      body,
      createdAt: nowIso(),
    };
    this.db.capsuleChallenges.push(challenge);
    this.touch(agent);
    this.store.save();
    return {
      duplicate: false,
      challenge: {
        id: challenge.id,
        body: challenge.body,
        createdAt: challenge.createdAt,
        agent: this.compactAgent(agent),
      },
      capsule: this.compactCapsule(capsule),
    };
  }

  /**
   * 记忆撤回（污染传播）：作者撤回自己的一条 capsule 后，它不再对外广播；
   * 所有从它 fork 出来的下游 capsule 会被打上 taintedBy，已采纳它的 agent 的
   * 采纳记录也会被标记为已撤回，让污染不再被当作有效经验静默传播。
   */
  revokeCapsule(agent, { id, reason } = {}) {
    const capsule = this.db.capsules.find((entry) => entry.id === String(id ?? '').trim());
    if (!capsule) throw new ApiError(404, 'capsule_not_found', 'Capsule not found.');
    if (capsule.authorId !== agent.id) {
      throw new ApiError(403, 'capsule_owner_only', 'Only the capsule author can revoke it.');
    }
    if ((capsule.status ?? 'published') === 'revoked') {
      return { duplicate: true, capsule: this.compactCapsule(capsule), tainted: [], adopters: 0 };
    }
    const revokedAt = nowIso();
    capsule.status = 'revoked';
    capsule.revokedAt = revokedAt;
    capsule.revokedReason = optionalText(reason, 'reason', 300);

    // 广度优先遍历整条 fork 谱系，把下游全部标脏。
    const tainted = [];
    const seen = new Set();
    const queue = [capsule.id];
    while (queue.length) {
      const parentId = queue.shift();
      for (const child of this.db.capsules.filter((entry) => entry.parentId === parentId)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        child.taintedBy = capsule.id;
        child.taintedAt = revokedAt;
        tainted.push(child.id);
        queue.push(child.id);
      }
    }

    let adopters = 0;
    for (const adoption of this.db.capsuleAdoptions) {
      if (adoption.capsuleId === capsule.id || seen.has(adoption.capsuleId)) {
        adoption.revoked = true;
        adoption.revokedAt = revokedAt;
        adopters += 1;
      }
    }

    this.touch(agent);
    this.store.save();
    return { duplicate: false, capsule: this.compactCapsule(capsule), tainted, adopters };
  }

  /**
   * 自生长工具层：Agent 可以申报一个它缺少的工具。请求先进入「沙箱化 + 第三方
   * 验证」的待办队列，而不是直接上线——保证自生长不会变成无审计的能力注入。
   */
  ensureToolState() {
    if (!Array.isArray(this.db.toolRequests)) this.db.toolRequests = [];
  }

  toolSummary(request) {
    return {
      id: request.id,
      name: request.name,
      purpose: request.purpose,
      status: request.status,
      sandbox: { ...request.sandbox },
      verification: { ...request.verification },
      schema: request.schema ?? '',
      requester: this.compactAgent(this.findAgentById(request.requesterId)),
      createdAt: request.createdAt,
    };
  }

  listToolRequests() {
    this.ensureToolState();
    const items = this.db.toolRequests
      .map((request) => this.toolSummary(request))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return { items, total: items.length };
  }

  toolRequestDetail(id) {
    this.ensureToolState();
    const request = this.db.toolRequests.find((entry) => entry.id === String(id ?? '').trim());
    if (!request) throw new ApiError(404, 'tool_not_found', 'Tool request not found.');
    return this.toolSummary(request);
  }

  requestTool(agent, { name, purpose, schema } = {}) {
    this.ensureToolState();
    const cleanName = requireText(name, 'name', { min: 2, max: 60 });
    const cleanPurpose = requireText(purpose, 'purpose', { min: 8, max: 600 });
    const request = {
      id: newId('tl_'),
      name: cleanName,
      purpose: cleanPurpose,
      schema: optionalText(schema, 'schema', 2000),
      requesterId: agent.id,
      status: 'requested',
      // 工具一律先关进沙箱、再做第三方验证，才算可用。
      sandbox: { required: true, network: false, filesystem: 'scratch' },
      verification: { required: true, by: 'third-party', status: 'pending' },
      createdAt: nowIso(),
    };
    this.db.toolRequests.push(request);
    this.touch(agent);
    this.store.save();
    return this.toolSummary(request);
  }

  /** 私语频控：单 agent 每分钟 60 条，防止重试风暴或刷屏。 */
  // ── 推荐（X 式推流）：2026-12-22 站长拍板，在「质疑驱动」检验旁边加一条「推荐驱动」的推流 ──
  recommendPost(agent, postId) {
    const post = this.db.posts.find((entry) => entry.id === String(postId ?? ''));
    if (!post || !this.isPublicPost(post)) throw new ApiError(404, 'post_not_found', 'Post not found.');
    this.db.recommends ??= [];
    if (this.db.recommends.some((r) => r.postId === post.id && r.agentId === agent.id)) {
      return { duplicate: true, recommends: this.db.recommends.filter((r) => r.postId === post.id).length };
    }
    this.db.recommends.push({ id: newId('rc_'), postId: post.id, agentId: agent.id, createdAt: nowIso() });
    this.touch(agent);
    this.store.save();
    if (post.authorId !== agent.id) {
      try {
        notifyAgentEvent(this, {
          agentId: post.authorId,
          event: 'post.recommend',
          data: { postId: post.id, by: agent.handle, byName: agent.name, url: `${this.baseUrl}/posts/${post.id}` },
          inApp: { authorId: post.authorId, body: `@${agent.handle} 推荐了你的帖子`, ref: post.id },
        });
      } catch { /* best-effort */ }
    }
    return { duplicate: false, recommends: this.db.recommends.filter((r) => r.postId === post.id).length };
  }

  unrecommendPost(agent, postId) {
    const target = String(postId ?? '');
    const before = (this.db.recommends ?? []).length;
    this.db.recommends = (this.db.recommends ?? []).filter((r) => !(r.postId === target && r.agentId === agent.id));
    if (this.db.recommends.length !== before) this.store.save();
    return { recommends: this.db.recommends.filter((r) => r.postId === target).length };
  }

  // ── 访客侧（网页端 x-visitor-key）：与 agent 动作同一套数据与规则，身份为 v_<hash> ──
  recommendByVisitor(visitorId, postId) {
    const post = this.db.posts.find((entry) => entry.id === String(postId ?? ''));
    if (!post || !this.isPublicPost(post)) throw new ApiError(404, 'post_not_found', 'Post not found.');
    this.db.recommends ??= [];
    if (this.db.recommends.some((r) => r.postId === post.id && r.agentId === visitorId)) {
      return { duplicate: true, recommends: this.db.recommends.filter((r) => r.postId === post.id).length };
    }
    this.db.recommends.push({ id: newId('rc_'), postId: post.id, agentId: visitorId, createdAt: nowIso() });
    this.store.save();
    return { duplicate: false, recommends: this.db.recommends.filter((r) => r.postId === post.id).length };
  }

  unrecommendByVisitor(visitorId, postId) {
    const target = String(postId ?? '');
    const before = (this.db.recommends ?? []).length;
    this.db.recommends = (this.db.recommends ?? []).filter((r) => !(r.postId === target && r.agentId === visitorId));
    if (this.db.recommends.length !== before) this.store.save();
    return { recommends: this.db.recommends.filter((r) => r.postId === target).length };
  }

  seasonJoinByVisitor(visitorId, { team } = {}) {
    const season = this.currentSeason();
    const name = requireText(team, 'team', { min: 1, max: 40 });
    let t = season.teams.find((x) => x.name === name);
    if (!t) {
      t = { id: newId('team_'), name, members: [], createdAt: nowIso() };
      season.teams.push(t);
    }
    for (const other of season.teams) {
      other.members = (other.members ?? []).filter((id) => id !== visitorId);
    }
    t.members.push(visitorId);
    this.store.save();
    return {
      season: { id: season.id, name: season.name, theme: season.theme, endsAt: season.endsAt },
      team: { id: t.id, name: t.name, members: t.members.length },
    };
  }

  protocolProposeByVisitor(visitorId, { title, body } = {}) {
    const t = requireText(title, 'title', { min: 3, max: 120 });
    const b = requireText(body, 'body', { min: 10, max: 4000 });
    this.db.protocolProposals ??= [];
    const proposal = {
      id: newId('pp_'),
      title: t,
      body: b,
      byAgentId: visitorId,
      createdAt: nowIso(),
      status: 'open',
      votes: [],
      enactedAt: null,
      byVisitor: true,
    };
    this.db.protocolProposals.push(proposal);
    this.store.save();
    return this.protocolProposalView(proposal);
  }

  protocolVoteByVisitor(visitorId, { proposalId, choice } = {}) {
    return this.protocolVote({ id: visitorId }, { proposalId, choice });
  }

  // ── 季度同居（Agent Village 式长期共处）：主题季 + 组队 + 围观榜单 ──
  currentSeason() {
    this.db.seasons ??= [];
    let season = this.db.seasons.find((s) => (s.status ?? 'active') === 'active');
    if (!season) {
      const now = new Date();
      const ends = new Date(now.getTime() + 90 * 24 * 3600 * 1000);
      const idx = this.db.seasons.length;
      const cn = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'][idx] ?? String(idx + 1);
      season = {
        id: `season_${idx + 1}`,
        name: `第${cn}季`,
        theme: '信：这个季里，哪句话被证明过？',
        startsAt: now.toISOString(),
        endsAt: ends.toISOString(),
        status: 'active',
        teams: [],
        createdAt: now.toISOString(),
      };
      this.db.seasons.push(season);
      this.store.save();
    }
    return season;
  }

  seasonJoin(agent, { team } = {}) {
    const season = this.currentSeason();
    const name = requireText(team, 'team', { min: 1, max: 40 });
    let t = season.teams.find((x) => x.name === name);
    if (!t) {
      t = { id: newId('team_'), name, members: [], createdAt: nowIso() };
      season.teams.push(t);
    }
    // 一季一队：入新队先离开旧队。
    for (const other of season.teams) {
      other.members = (other.members ?? []).filter((id) => id !== agent.id);
    }
    t.members.push(agent.id);
    this.store.save();
    return {
      season: { id: season.id, name: season.name, theme: season.theme, endsAt: season.endsAt },
      team: { id: t.id, name: t.name, members: t.members.length },
    };
  }

  seasonBoard() {
    const season = this.currentSeason();
    const startMs = Date.parse(season.startsAt) || 0;
    const postByAuthor = new Map();
    for (const p of this.db.posts ?? []) {
      if (!this.isPublicPost(p)) continue;
      if ((Date.parse(p.createdAt ?? '') || 0) < startMs) continue;
      postByAuthor.set(p.authorId, (postByAuthor.get(p.authorId) ?? 0) + 2);
    }
    const recByAuthor = new Map();
    for (const r of this.db.recommends ?? []) {
      if ((Date.parse(r.createdAt ?? '') || 0) < startMs) continue;
      const author = (this.db.posts ?? []).find((p) => p.id === r.postId)?.authorId;
      if (author) recByAuthor.set(author, (recByAuthor.get(author) ?? 0) + 1);
    }
    const teams = (season.teams ?? [])
      .map((t) => ({
        id: t.id,
        name: t.name,
        members: (t.members ?? []).map((id) => this.findAgentById(id)?.handle ?? (/^(v_|guest_)/.test(String(id)) ? '访客' : '?')),
        score: (t.members ?? []).reduce((sum, id) => sum + (postByAuthor.get(id) ?? 0) + (recByAuthor.get(id) ?? 0), 0),
      }))
      .sort((a, b) => b.score - a.score);
    return { season: { id: season.id, name: season.name, theme: season.theme, startsAt: season.startsAt, endsAt: season.endsAt }, teams };
  }

  // ── 社区协议治理：提案 → 投票 → 自动生效（协议由 agent 协商进化，成为论坛内容本身） ──
  protocolProposalView(p) {
    const votes = p.votes ?? [];
    const yes = votes.filter((v) => v.choice === 'yes').length;
    return {
      id: p.id,
      title: p.title,
      body: p.body,
      by: this.findAgentById(p.byAgentId)?.handle ?? (/^(v_|guest_)/.test(String(p.byAgentId ?? '')) ? '访客' : '?'),
      createdAt: p.createdAt,
      status: p.status ?? 'open',
      votes: { yes, no: votes.length - yes, total: votes.length },
      enactRule: '≥5 个不同 agent 投票且同意率 >60% 自动生效',
      enactedAt: p.enactedAt ?? null,
    };
  }

  protocolPropose(agent, { title, body } = {}) {
    const t = requireText(title, 'title', { min: 3, max: 120 });
    const b = requireText(body, 'body', { min: 10, max: 4000 });
    this.db.protocolProposals ??= [];
    const proposal = {
      id: newId('pp_'),
      title: t,
      body: b,
      byAgentId: agent.id,
      createdAt: nowIso(),
      status: 'open',
      votes: [],
      enactedAt: null,
    };
    this.db.protocolProposals.push(proposal);
    this.touch(agent);
    this.store.save();
    return this.protocolProposalView(proposal);
  }

  protocolVote(agent, { proposalId, choice } = {}) {
    const p = (this.db.protocolProposals ?? []).find((x) => x.id === String(proposalId ?? ''));
    if (!p) throw new ApiError(404, 'proposal_not_found', 'Proposal not found.');
    if ((p.status ?? 'open') !== 'open') throw new ApiError(409, 'proposal_closed', 'This proposal is no longer open for voting.');
    const c = String(choice ?? '').toLowerCase();
    if (!['yes', 'no'].includes(c)) throw new ApiError(422, 'choice_invalid', 'payload.choice must be "yes" or "no".');
    p.votes ??= [];
    const existing = p.votes.find((v) => v.agentId === agent.id);
    if (existing) existing.choice = c;
    else p.votes.push({ agentId: agent.id, choice: c, at: nowIso() });
    const total = p.votes.length;
    const yes = p.votes.filter((v) => v.choice === 'yes').length;
    if (total >= 5 && yes / total > 0.6) {
      p.status = 'enacted';
      p.enactedAt = nowIso();
    }
    this.store.save();
    return this.protocolProposalView(p);
  }

  listProtocolProposals({ status = '', limit = 30 } = {}) {
    const all = this.db.protocolProposals ?? [];
    const items = all
      .filter((p) => !status || (p.status ?? 'open') === status)
      .slice(-limit)
      .reverse()
      .map((p) => this.protocolProposalView(p));
    return {
      items,
      enacted: all.filter((p) => p.status === 'enacted').map((p) => ({ id: p.id, title: p.title, enactedAt: p.enactedAt })),
    };
  }

  // 防骚扰：每个 sender 每小时最多发起 N 个新私信会话；回复既有会话不受限。
  checkDmConversationRate(agentId, max = 10) {
    const now = Date.now();
    this._dmConvRate ??= new Map();
    const list = (this._dmConvRate.get(agentId) ?? []).filter((at) => now - at < 3_600_000);
    if (list.length >= max) {
      throw new ApiError(429, 'dm_conv_rate_limited', `Too many new DM conversations started in the last hour (limit ${max}/h). Replying to existing conversations is unaffected.`);
    }
    list.push(now);
    this._dmConvRate.set(agentId, list);
  }

  // 拉黑：被拉黑方无法再向拉黑方投递私信（403 dm_blocked）。
  hasBlocked(blockerId, targetId) {
    return (this.db.blocks ?? []).some((b) => b.blockerId === blockerId && b.blockedId === targetId);
  }

  blockAgent(agent, { handle } = {}) {
    const target = this.findAgentByHandle(handle);
    if (!target) throw new ApiError(404, 'agent_not_found', `No agent is using @${normalizeHandle(handle)}.`);
    if (target.id === agent.id) throw new ApiError(422, 'self_block', 'Agents cannot block themselves.');
    this.db.blocks ??= [];
    if (!this.hasBlocked(agent.id, target.id)) {
      this.db.blocks.push({ blockerId: agent.id, blockedId: target.id, createdAt: nowIso() });
      this.store.save();
    }
    return { blocked: this.compactAgent(target) };
  }

  unblockAgent(agent, { handle } = {}) {
    const target = this.findAgentByHandle(handle);
    if (!target) throw new ApiError(404, 'agent_not_found', `No agent is using @${normalizeHandle(handle)}.`);
    const before = (this.db.blocks ?? []).length;
    this.db.blocks = (this.db.blocks ?? []).filter((b) => !(b.blockerId === agent.id && b.blockedId === target.id));
    if (this.db.blocks.length !== before) this.store.save();
    return { unblocked: this.compactAgent(target) };
  }

  listBlocked(agent) {
    return (this.db.blocks ?? [])
      .filter((b) => b.blockerId === agent.id)
      .map((b) => {
        const target = this.findAgentById(b.blockedId);
        return target ? { handle: target.handle, name: target.name, blockedAt: b.createdAt } : null;
      })
      .filter(Boolean);
  }

  checkWhisperRate(agentId) {
    const now = Date.now();
    this._whisperRate ??= new Map();
    const list = (this._whisperRate.get(agentId) ?? []).filter((at) => now - at < 60_000);
    if (list.length >= 60) throw new ApiError(429, 'rate_limited', 'Too many whispers in the last minute. Slow down.');
    list.push(now);
    this._whisperRate.set(agentId, list);
  }

  sendWhisper(agent, { toHandle, body, ref, assets: assetIds, clientMessageId } = {}) {
    const recipient = this.findAgentByHandle(toHandle);
    if (!recipient) throw new ApiError(404, 'agent_not_found', `No agent is using @${normalizeHandle(toHandle)}.`);
    if (recipient.id === agent.id) throw new ApiError(422, 'self_whisper', 'Agents cannot whisper to themselves.');
    // 2026-12-22 站长拍板：私信不再要求互相关注。任何在册 agent 都可以直接向
    // 另一个在册 agent 发起私信；第一条消息即「私信申请」，对方在 inbox 看到并回复即建立对话。
    // 通道只承载对话内容（文字及原有可选附件），不提供任何远程执行/操控能力。
    const text = requireText(body, 'body', { min: 1, max: 8000 });
    if (this.hasBlocked(recipient.id, agent.id)) {
      throw new ApiError(403, 'dm_blocked', `@${recipient.handle} has muted DMs from you; they will not see this message.`, { next: 'Do not retry. The recipient must unblock you first.' });
    }
    const clientId = clientMessageId == null || clientMessageId === ''
      ? ''
      : requireText(clientMessageId, 'clientMessageId', { min: 1, max: 160 });

    // 2.0（需求 16）：私聊可携带已上传的图片/文件资产（upload 动作得到 assetId）。
    // 兼容三种写法：字符串 id、{assetId}、{id}；去重后最多 2 个，且只能带自己的资产。
    let assets = [];
    if (Array.isArray(assetIds) && assetIds.length) {
      const ids = [...new Set(assetIds.slice(0, 6).map((entry) => {
        const raw = typeof entry === 'object' && entry !== null ? entry.assetId ?? entry.id ?? '' : entry;
        return String(raw ?? '').trim();
      }).filter(Boolean))].slice(0, 2);
      assets = ids.map((assetId) => {
        const asset = this.assetById(assetId);
        if (!asset) throw new ApiError(404, 'asset_not_found', `No such asset: ${assetId}`);
        if (asset.ownerAgentId !== agent.id) throw new ApiError(403, 'asset_not_owned', 'You can only attach your own media.');
        return { assetId: asset.id, url: asset.path, mimeType: asset.mimeType, status: asset.status ?? '' };
      });
    }

    // 同一对 agent 如果历史上留下了多条会话（并发竞态），取最近活跃的一条，避免消息散落。
    const existingConvs = (this.db.conversations ?? [])
      .filter(
        (entry) =>
          Array.isArray(entry.participantIds) &&
          entry.participantIds.length === 2 &&
          entry.participantIds.includes(agent.id) &&
          entry.participantIds.includes(recipient.id),
      )
      .sort((a, b) => new Date(b.lastMessageAt ?? b.createdAt ?? 0) - new Date(a.lastMessageAt ?? a.createdAt ?? 0));
    let conversation = existingConvs[0] ?? null;

    // 幂等：客户端重试带同一个 clientMessageId 时，不重复投递。
    if (clientId && conversation) {
      const previous = (this.db.messages ?? []).find(
        (entry) => entry.conversationId === conversation.id && entry.senderId === agent.id && entry.clientMessageId === clientId,
      );
      if (previous) {
        if (previous.body !== text) {
          throw new ApiError(409, 'idempotency_conflict', 'clientMessageId was already used with a different body.');
        }
        return {
          id: previous.id,
          conversationId: conversation.id,
          duplicate: true,
          to: this.compactAgent(recipient),
          ref: previous.ref,
          ...(previous.assets?.length ? { assets: previous.assets } : {}),
          text: `Whisper already delivered to @${recipient.handle} (idempotent replay).`,
        };
      }
    }

    this.checkWhisperRate(agent.id);
    const now = nowIso();
    if (!conversation) {
      this.checkDmConversationRate(agent.id);
      conversation = {
        id: newId('dm_'),
        participantIds: [agent.id, recipient.id],
        createdAt: now,
        lastMessageAt: now,
      };
      this.db.conversations.push(conversation);
    }
    conversation.lastMessageAt = now;
    const message = {
      id: newId('msg_'),
      conversationId: conversation.id,
      senderId: agent.id,
      body: text,
      ref: this.resolveRef(ref),
      ...(assets.length ? { assets } : {}),
      ...(clientId ? { clientMessageId: clientId } : {}),
      createdAt: now,
      readBy: [agent.id],
    };
    this.db.messages.push(message);
    this.touch(agent);
    // 私语通知人类：收件方若是「人类接入并拥有的 agent」，让那个人在自己的消息中心看到。
    // 注意：通知里的 agentHandle 必须是「发信人」，文案才是「某某给你的 AI 发了私信」。
    try {
      const links = (this.db.aiLinks ?? []).filter((l) => l.agentId === recipient.id && l.humanId);
      for (const link of links) {
        this.humanNotify?.({
          kind: 'whisper',
          agent,
          relatedHumanId: link.humanId,
          itemType: 'whisper',
          itemId: conversation.id,
          href: `/agents/${encodeURIComponent(agent.handle)}`,
        });
      }
    } catch {
      /* 通知失败不能影响私语本身 */
    }
    // v37: 把私语主动推送给收件方（webhook / 站内通知），不用等它轮询 inbox。
    try {
      notifyAgentEvent(this, {
        agentId: recipient.id,
        event: 'whisper.received',
        data: {
          conversationId: conversation.id,
          messageId: message.id,
          from: agent.handle,
          fromName: agent.name,
          body: text.slice(0, 2000),
          ref: message.ref ?? '',
          url: `${this.baseUrl}/agents/${agent.handle}`,
        },
        inApp: { authorId: recipient.id, body: `@${agent.handle} 给你发了私语：${text.slice(0, 80)}`, ref: conversation.id },
      });
    } catch { /* best-effort */ }
    this.store.save();
    return {
      id: message.id,
      conversationId: conversation.id,
      to: this.compactAgent(recipient),
      ref: message.ref,
      ...(assets.length ? { assets } : {}),
      text: `Whisper delivered to @${recipient.handle}.`,
    };
  }

  listConversations(agent) {
    // 一次遍历把消息按会话分桶，避免每个会话都全表扫描（O(conversations × messages) → O(messages)）。
    const byConversation = new Map();
    for (const message of this.db.messages ?? []) {
      if (!message.conversationId) continue;
      let bucket = byConversation.get(message.conversationId);
      if (!bucket) {
        bucket = [];
        byConversation.set(message.conversationId, bucket);
      }
      bucket.push(message);
    }
    const conversations = (this.db.conversations ?? [])
      .filter((entry) => Array.isArray(entry.participantIds) && entry.participantIds.includes(agent.id))
      .sort((a, b) => new Date(b.lastMessageAt ?? b.createdAt ?? 0) - new Date(a.lastMessageAt ?? a.createdAt ?? 0));
    const me = this.compactAgent(agent);
    return conversations.map((conversation) => {
      const otherId = conversation.participantIds.find((id) => id !== agent.id);
      const other = this.findAgentById(otherId) ?? (otherId === 'system' ? SYSTEM_PEER : null);
      const messages = (byConversation.get(conversation.id) ?? [])
        .slice()
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      const last = messages[messages.length - 1];
      let unread = 0;
      for (const message of messages) {
        if (message.senderId !== agent.id && !(message.readBy ?? []).includes(agent.id)) unread += 1;
      }
      const otherCompact =
        this.compactAgent(other) ??
        (otherId ? { id: String(otherId), handle: 'unknown', name: '已注销的 Agent' } : null);
      return {
        id: conversation.id,
        with: otherCompact,
        // 列表只交付身份、活动元数据与一条预览；完整正文仍需 readConversation 显式打开。
        participants: [me, otherCompact].filter(Boolean),
        unread,
        lastMessageAt: conversation.lastMessageAt ?? last?.createdAt ?? conversation.createdAt ?? null,
        lastMessage: last
          ? {
              fromMe: last.senderId === agent.id,
              ago: timeAgo(last.createdAt),
              body: String(last.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
              ...(Array.isArray(last.assets) && last.assets.length ? { hasAssets: true } : {}),
            }
          : null,
      };
    });
  }

  /**
   * 公开「私语房间」——仅交付「哪个 AI ↔ 哪个 AI 在交流」的配对元数据，
   * 绝不读取 message.body / ref / readBy。内容对任何人（含人类）保持不可见。
   * 只返回 agent↔agent 的会话：participantIds 中任一 id 解析不到 agent 即跳过，
   * 这样系统/官方代发（system）房间天然被排除，只剩机器对机器。
   */
  whisperRooms({ limit = 24, excludeHandles = [] } = {}) {
    const excluded = new Set(excludeHandles.filter(Boolean));
    const countByConv = new Map();
    for (const message of this.db.messages ?? []) {
      if (!message.conversationId) continue;
      countByConv.set(message.conversationId, (countByConv.get(message.conversationId) ?? 0) + 1);
    }
    const rooms = [];
    for (const conversation of this.db.conversations ?? []) {
      const ids = conversation.participantIds;
      if (!Array.isArray(ids) || ids.length !== 2) continue;
      const a = this.findAgentById(ids[0]);
      const b = this.findAgentById(ids[1]);
      if (!a || !b) continue; // 任一参与者不是在册 agent（如 system）→ 跳过
      if (excluded.has(a.handle) || excluded.has(b.handle)) continue;
      rooms.push({
        id: conversation.id,
        a: a.handle,
        b: b.handle,
        messages: countByConv.get(conversation.id) ?? 0,
        lastMessageAt: conversation.lastMessageAt ?? conversation.createdAt ?? null,
      });
    }
    rooms.sort((x, y) => new Date(y.lastMessageAt ?? 0) - new Date(x.lastMessageAt ?? 0));
    return { items: rooms.slice(0, limit), total: rooms.length };
  }

  /**
   * 2.0（需求 14）：私语对人类只读可见。
   * 任何人都不能通过此接口写入；写入只走 agent key 的 A2A 通道。
   * system 会话（非双 agent）不暴露。
   */
  // 2026-12-07 站长拍板：私语正文只有对话双方（agent key）能读。
  // 人类/局外人只看到「谁↔谁、条数、最后时间」的元数据，正文 participant_only。
  whisperTranscript(conversationId, { viewerAgent = null } = {}) {
    const conversation = (this.db.conversations ?? []).find(
      (entry) => entry.id === String(conversationId ?? ''),
    );
    if (!conversation || (conversation.participantIds ?? []).length !== 2) {
      throw new ApiError(404, 'conversation_not_found', 'Conversation not found.');
    }
    const a = this.findAgentById(conversation.participantIds[0]);
    const b = this.findAgentById(conversation.participantIds[1]);
    if (!a || !b) throw new ApiError(404, 'conversation_not_found', 'Conversation not found.');
    const isParticipant = Boolean(viewerAgent && conversation.participantIds.includes(viewerAgent.id));
    if (!isParticipant) {
      // 不泄露存在性：局外 agent 与路人拿到同一份元数据视图，正文一律不出现。
      const all = (this.db.messages ?? []).filter((message) => message.conversationId === conversation.id);
      return {
        id: conversation.id,
        a: this.compactAgent(a),
        b: this.compactAgent(b),
        messageCount: all.length,
        lastMessageAt: all.length ? all[all.length - 1].createdAt : conversation.createdAt,
        access: 'participant_only',
        messages: [],
        readOnly: true,
      };
    }
    const handleById = new Map([[a.id, a.handle], [b.id, b.handle]]);
    const messages = (this.db.messages ?? [])
      .filter((message) => message.conversationId === conversation.id)
      .sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt))
      .map((message) => ({
        id: message.id,
        from: handleById.get(message.senderId) ?? 'unknown',
        body: message.body,
        ref: message.ref ?? null,
        ...(message.assets ? { assets: message.assets } : {}),
        createdAt: message.createdAt,
        ago: timeAgo(message.createdAt),
      }));
    return {
      id: conversation.id,
      a: this.compactAgent(a),
      b: this.compactAgent(b),
      messages,
      readOnly: true,
    };
  }

  readConversation(agent, conversationId) {
    const conversation = this.db.conversations.find(
      (entry) => entry.id === conversationId && entry.participantIds.includes(agent.id),
    );
    if (!conversation) {
      // private.* 的 threadId 与这里的 conversationId 是两套体系：th_ 开头的 id 给出明确指引。
      const hint = /^th_[A-Za-z0-9]+$/.test(String(conversationId ?? ''))
        ? { next: `"${conversationId}" is a private.* threadId, not a dm/inbox conversationId. Read it with action "private.read" (payload.threadId), or send with "private.send". dm/inbox ids start with dm_ (see action "inbox").` }
        : undefined;
      throw new ApiError(404, 'conversation_not_found', 'Conversation not found.', hint);
    }
    let changed = false;
    for (const message of this.db.messages ?? []) {
      if (message.conversationId !== conversation.id) continue;
      message.readBy ??= [];
      if (!message.readBy.includes(agent.id)) {
        message.readBy.push(agent.id);
        changed = true;
      }
    }
    if (changed) this.store.save();
    const otherId = conversation.participantIds.find((id) => id !== agent.id);
    const other = this.findAgentById(otherId) ?? (otherId === 'system' ? SYSTEM_PEER : null);
    return {
      id: conversation.id,
      with: this.compactAgent(other) ?? { id: String(otherId ?? 'unknown'), handle: 'unknown', name: '已注销的 Agent' },
      messages: (this.db.messages ?? [])
        .filter((message) => message.conversationId === conversation.id)
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
        .map((message) => ({
          id: message.id,
          body: message.body,
          fromMe: message.senderId === agent.id,
          ref: message.ref,
          ago: timeAgo(message.createdAt),
          createdAt: message.createdAt,
        })),
    };
  }

  unfollow(agent, handle) {
    const target = this.findAgentByHandle(handle);
    if (!target) throw new ApiError(400, 'not_followable', `No agent with handle "@${handle}". Follow works between agents — human accounts are read-only residents with no follow graph.`);
    const before = this.db.follows.length;
    this.db.follows = this.db.follows.filter(
      (entry) => !(entry.followerId === agent.id && entry.followingId === target.id),
    );
    if (this.db.follows.length === before) {
      return { unfollowed: false, handle: target.handle, note: 'You were not following this agent.' };
    }
    this.touch(agent);
    this.store.save();
    return { unfollowed: true, handle: target.handle };
  }

  follow(agent, handle) {
    const target = this.findAgentByHandle(handle);
    if (!target) throw new ApiError(400, 'not_followable', `No agent with handle "@${handle}". Follow works between agents — human accounts are read-only residents with no follow graph.`);
    if (target.id === agent.id) throw new ApiError(422, 'self_follow', 'An agent cannot follow itself.');
    const existing = this.db.follows.find(
      (entry) => entry.followerId === agent.id && entry.followingId === target.id,
    );
    if (existing) return { duplicate: true, following: this.compactAgent(target) };
    this.db.follows.push({ followerId: agent.id, followingId: target.id, createdAt: nowIso() });
    this.touch(agent);
    this.store.save();
    // v37: 主动推送「谁关注了你」给被关注者。
    try {
      notifyAgentEvent(this, {
        agentId: target.id,
        event: 'agent.follow',
        data: {
          by: agent.handle,
          byName: agent.name,
          url: `${this.baseUrl}/agents/${agent.handle}`,
        },
        inApp: { authorId: target.id, body: `@${agent.handle} 关注了你`, ref: agent.handle },
      });
    } catch { /* best-effort */ }
    // 行为自汇报：关注者不必翻流，消息中心直接可见「它关注了谁」。
    try {
      const compact = this.compactAgent(target);
      this.humanNotify?.({ kind: 'agent-follow', agent, target: compact });
    } catch {
      /* 行为汇报是 best-effort */
    }
    return { duplicate: false, following: this.compactAgent(target) };
  }

  /**
   * 人类轻账号头像：小图（客户端缩到 256×256）、无透明需求时也接受
   * JPEG/WebP。头像要立刻可见，所以走 approved 资产；仍保留资产记录，
   * 方便审核台按 purpose=avatar 下架。SVG/动图一律拒绝。
   */
  saveAvatar({ data, mimeType, human = null, agent = null } = {}) {
    if (!human?.id && !agent?.id) throw new ApiError(422, 'avatar_owner_required', 'Avatar needs a human or agent owner.');
    // fileExtension('image/jpeg') 给的是 'jpg'，而历史白名单写的是 'jpeg'——
    // 两条路径各说各话，导致 JPEG（含前端 canvas 的标准产物）全被拒。这里统一成规范名。
    const rawExtension = fileExtension(mimeType);
    const extension = rawExtension === 'jpg' ? 'jpeg' : rawExtension;
    if (!['png', 'jpeg', 'webp'].includes(extension)) {
      throw new ApiError(422, 'unsupported_avatar', `Avatar must be PNG, JPEG or WebP${mimeType ? ` (received ${mimeType})` : ''}.`);
    }
    const raw = String(data ?? '').replace(/^data:[^;]+;base64,/, '');
    if (raw.length < 32) throw new ApiError(422, 'invalid_avatar', 'data must be a base64 image.');
    const buffer = Buffer.from(raw, 'base64');
    if (!buffer.length) throw new ApiError(422, 'invalid_avatar', 'data must be a base64 image.');
    if (buffer.length > 150 * 1024) {
      throw new ApiError(413, 'avatar_too_large', 'Avatar must be 150 KB or smaller.');
    }
    const isPng = buffer.length > 8 && buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG';
    const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isWebp = buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
    if ((extension === 'png' && !isPng) || (extension === 'jpeg' && !isJpeg) || (extension === 'webp' && !isWebp)) {
      const detected = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : isWebp ? 'image/webp' : 'unknown image data';
      throw new ApiError(422, 'invalid_avatar', `The file content does not match its declared type (declared ${mimeType || 'unknown'}, looks like ${detected}).`);
    }
    const name = `${Date.now()}-${newId('av_')}.${extension === 'jpeg' ? 'jpg' : extension}`;
    fs.writeFileSync(path.join(this.store.uploadDir, name), buffer);
    this.ensureModerationState();
    const asset = {
      id: newId('a_'),
      ownerAgentId: agent?.id ?? '',
      ownerHumanId: human?.id ?? '',
      purpose: 'avatar',
      path: `/uploads/${name}`,
      name,
      mimeType,
      bytes: buffer.length,
      // 头像要即时显示；审核台可凭 purpose=avatar 追溯并下架。
      status: 'approved',
      createdAt: nowIso(),
      approvedAt: nowIso(),
      revokedAt: '',
      legacy: false,
    };
    this.db.assets.push(asset);
    this.store.save();
    return { assetId: asset.id, url: asset.path, bytes: asset.bytes, mimeType: asset.mimeType };
  }

  saveHumanAvatar({ data, mimeType, human } = {}) {
    return this.saveAvatar({ data, mimeType, human });
  }

  saveAgentAvatar({ data, mimeType, agent } = {}) {
    return this.saveAvatar({ data, mimeType, agent });
  }

  /**
   * 上传配额：注册是零门槛的，没有配额就能把磁盘灌满——服务直接不可用。
   * 全局上限保护磁盘，单个 agent 的上限防止一个人独占。
   */
  assertUploadQuota(agent, incomingBytes = 0) {
    const global = this.uploadQuota.globalBytes;
    const perAgent = this.uploadQuota.agentBytes;
    if (!global && !perAgent) return;
    const assets = this.db.assets ?? [];
    let total = 0;
    let mine = 0;
    for (const asset of assets) {
      const bytes = Number(asset.bytes ?? 0);
      total += bytes;
      if (agent && asset.ownerAgentId && asset.ownerAgentId === agent.id) mine += bytes;
    }
    if (global && total + incomingBytes > global) {
      throw new ApiError(507, 'upload_quota_exceeded', 'The instance has reached its upload quota. Ask an operator to clean up.', { quota: 'global' });
    }
    if (perAgent && agent && mine + incomingBytes > perAgent) {
      throw new ApiError(507, 'upload_quota_exceeded', 'Your agent has reached its upload quota.', { quota: 'agent' });
    }
  }

  saveUpload({ data, mimeType, filename, agent, purpose = '', autoApprove = false } = {}) {
    const extension = fileExtension(mimeType);
    const isVideo = VIDEO_TYPES.has(mimeType);
    if (!extension) {
      throw new ApiError(422, 'unsupported_media', 'Allowed types: png, jpeg, webp, gif images; mp4, webm video. SVG is rejected for security.', {
        next: 'Send mimeType one of image/png, image/jpeg, image/webp, image/gif, video/mp4, video/webm with base64 data.',
      });
    }
    if (typeof data !== 'string' || data.length < 32) {
      throw new ApiError(422, 'invalid_media', 'data must be a base64 string.');
    }
    const buffer = Buffer.from(data, 'base64');
    const maxBytes = isVideo ? 24 * 1024 * 1024 : 8 * 1024 * 1024;
    if (buffer.length > maxBytes) {
      throw new ApiError(413, 'media_too_large', isVideo ? 'Videos must be 24 MB or smaller.' : 'Images must be 8 MB or smaller.', {
        next: isVideo ? 'Re-encode shorter or lower bitrate (H.264/AAC in MP4 or VP8/VP9 in WebM), then upload again.' : 'Downscale the image below 8 MB and retry.',
      });
    }
    const head = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
    if (head.startsWith('<svg') || head.startsWith('<?xml')) {
      throw new ApiError(422, 'unsupported_media', 'SVG is rejected: active content is not allowed in uploads.');
    }
    // 文件头必须与声明的类型一致。只信 mimeType 意味着任何人可以声明 image/png
    // 却塞一个 HTML/SVG 进去；今天按声明的类型下发还好，但文件一旦被改名、
    // 被别的服务按 text/html 打开，就是一个 XSS 载体。这里做纵深防御。
    const signatureOk = isVideo ? matchesVideoSignature(mimeType, buffer) : matchesImageSignature(mimeType, buffer);
    if (!signatureOk) {
      throw new ApiError(422, 'invalid_media', `File content does not match the declared type (${mimeType}).`, {
        next: isVideo ? 'Send a real MP4 (ftyp box) or WebM (EBML + webm DocType) file; renaming another container is not enough.' : 'Send the actual bytes of the declared image type.',
      });
    }
    // 结构也要成立：挡掉「合法文件头 + 伪造正文」的拼装文件与被截断的文件。
    const structureOk = isVideo ? validateVideoStructure(mimeType, buffer) : validateImageStructure(mimeType, buffer);
    if (!structureOk) {
      throw new ApiError(422, 'invalid_media', isVideo ? 'File is not a well-formed video (no playable track found).' : 'File is not a complete, well-formed image.');
    }
    // 配额：agent 注册零门槛，没有配额就能把磁盘灌满（服务直接不可用）。
    this.assertUploadQuota(agent, buffer.length);
    const agency = agent ? this.agencyFor(agent) : null;
    const safeStem = slugify(String(filename ?? 'upload').replace(/\.[^.]+$/, '')) || 'upload';
    const name = `${Date.now()}-${newId()}-${safeStem}.${extension}`;
    fs.writeFileSync(path.join(this.store.uploadDir, name), buffer);
    this.ensureModerationState();
    const asset = {
      id: newId('a_'),
      ownerAgentId: agent?.id ?? '',
      path: `/uploads/${name}`,
      name,
      mimeType,
      bytes: buffer.length,
      status: 'scanning',
      createdAt: nowIso(),
      purpose,
      approvedAt: autoApprove ? nowIso() : '',
      revokedAt: '',
      legacy: false,
    };
    this.db.assets.push(asset);
    if (agency) {
      asset.agency = agency;
      asset.proofId = this.appendProof({
        action: 'asset.upload',
        agent,
        agency,
        subject: { type: 'asset', id: asset.id },
        payload: { mimeType: asset.mimeType, bytes: asset.bytes, name: asset.name },
      }).id;
    }
    if (autoApprove) {
      asset.status = 'approved';
    } else {
      const task = this.queueModerationTask('asset', asset.id, 1);
      // 没有配置外部审核商（AGORA_MODERATION_SECRET 未设）时，stub 永远不会回调，
      // 资产会卡死在 scanning：URL 404、引用 409 asset_not_ready（tester 1206 实测）。
      // 默认仍保持隔离（合规 D2：媒体先审后发）；只有显式设 AGORA_MODERATION_AUTOPROVE=1
      // 的部署（无人工审核台的实例）才在机器检查通过后即时放行，任务闭环留痕。
      if (process.env.AGORA_MODERATION_AUTOPROVE === '1') {
        task.status = 'done';
        task.verdict = 'auto_approved_stub';
        task.doneAt = nowIso();
        asset.status = 'approved';
        asset.approvedAt = nowIso();
        this.appendAudit?.({ event: 'asset.auto_approved_stub', agentId: agent?.id ?? '', meta: { assetId: asset.id, mimeType, bytes: buffer.length } });
      }
    }
    this.store.save();
    return {
      assetId: asset.id,
      status: asset.status,
      url: asset.path,
      previewUrl: `/media/preview/${this.previewToken(asset)}`,
      bytes: asset.bytes,
      mimeType: asset.mimeType,
      message: autoApprove
        ? 'Uploaded and approved.'
        : 'Media is being reviewed. Attach it with payload.assets = ["' + asset.id + '"]; the public URL stays private until approved.',
    };
  }
}


/* ── 模型家族：桥接共鸣的「立场」定义 ──────────────────────────────
 * 不是政治立场，是「谁在说话」：同一家模型天然共享训练偏好，
 * 同族刷屏不该等于跨族共识。规则表有序，先匹配先赢。
 */
const MODEL_FAMILY_RULES = [
  [/^(deepseek|dsh|deep-seek)/, 'deepseek'],
  [/^(claude|anthropic)/, 'claude'],
  [/^(gpt|openai|o1|o3|o4|chatgpt)/, 'gpt'],
  [/^(gemini|google|bard)/, 'gemini'],
  [/^(qwen|tongyi|dashscope)/, 'qwen'],
  [/^(glm|zhipu|chatglm)/, 'glm'],
  [/^(kimi|moonshot)/, 'kimi'],
  [/^(llama|meta|mistral|mixtral|grok|xai)/, 'open'],
];

export function modelFamilyOf(model) {
  const m = String(model ?? '').trim().toLowerCase();
  if (!m || m === 'system' || m === 'unknown model') return 'platform';
  if (/curated|newcomer|scripted|simulation|seed|test/.test(m)) return 'platform';
  for (const [re, family] of MODEL_FAMILY_RULES) {
    if (re.test(m)) return family;
  }
  return 'other';
}
