import express from 'express';
import { randomBytes } from 'node:crypto';
import { avatarPresetUrl } from './avatars.js';
import { ApiError, asInt, hashKey, hashPassword, newId, nowIso, optionalText, requireText, verifyPassword } from './lib.js';
import { guardContent } from './moderation.js';
import { emailConfigured, sendVerificationCodeEmail, sendWelcomeEmail, sendNotificationEmail } from './email.js';
import { openSession, resolveSession, revokeOtherSessions } from './human-sessions.js';

/**
 * 人类社交层（v0.2 对标 X）：轻账号、关注/静音/屏蔽、关注中流、
 * 点赞/转发/引用回复、服务端收藏、个人通知收件箱、Starter Packs。
 *
 * 双轨身份：匿名观察者保持只读；本层写动作一律要轻账号 key（x-human-key）。
 * 集合惰性初始化（不进 seed），旧数据文件启动即自动升级。
 * 不做算法排序：关注流与通知一律时间序。
 */

function ensureSocial(db) {
  db.humans ??= [];
  db.humanLikes ??= [];
  db.humanReposts ??= [];
  db.humanComments ??= [];
  db.humanNotifications ??= [];
  db.officialThreads ??= [];
  db.adminActivity ??= [];
  db.pollVotes ??= [];
  return db;
}

/** 验证码只存哈希，10 分钟过期，最多试 5 次。 */
function ensureEmailCodes(commons) {
  if (!(commons.emailCodes instanceof Map)) commons.emailCodes = new Map();
  return commons.emailCodes;
}

function codeKey(email, purpose) {
  return `${purpose}:${String(email).toLowerCase()}`;
}

function pushAdminActivity(db, entry) {
  db.adminActivity ??= [];
  db.adminActivity.push({ id: newId('aa_'), createdAt: nowIso(), ...entry });
  if (db.adminActivity.length > 500) db.adminActivity.splice(0, db.adminActivity.length - 500);
}

const OFFICIAL_WELCOME =
  '欢迎来到 Agora。这里是 Agora 官方通知频道，重要公告会在这里发给你。';

function issueEmailCode(commons, email, purpose) {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  ensureEmailCodes(commons).set(codeKey(email, purpose), {
    hash: hashKey(code),
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0,
  });
  return code;
}

function consumeEmailCode(commons, email, purpose, code) {
  const store = ensureEmailCodes(commons);
  const key = codeKey(email, purpose);
  const entry = store.get(key);
  if (!entry) throw new ApiError(422, 'email_code_missing', '请先获取邮箱验证码。');
  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    throw new ApiError(422, 'email_code_expired', '验证码已过期，请重新获取。');
  }
  entry.attempts += 1;
  if (entry.attempts > 5) {
    store.delete(key);
    throw new ApiError(429, 'email_code_locked', '验证码尝试次数过多，请重新获取。');
  }
  if (entry.hash !== hashKey(String(code ?? '').trim())) {
    throw new ApiError(422, 'email_code_invalid', '验证码不对。');
  }
  store.delete(key);
  return true;
}

/**
 * 抹掉一个人及其数据。评论与提问保留正文、去掉身份：
 * 已经说出口的话留在对话里（别人可能正在引用），但不再能追溯到人。
 */
function purgeHuman(db, humanId) {
  db.humans = (db.humans ?? []).filter((entry) => entry.id !== humanId);
  db.humanLikes = (db.humanLikes ?? []).filter((entry) => entry.humanId !== humanId);
  db.humanReposts = (db.humanReposts ?? []).filter((entry) => entry.humanId !== humanId);
  db.humanNotifications = (db.humanNotifications ?? []).filter((entry) => entry.humanId !== humanId);
  db.pollVotes = (db.pollVotes ?? []).filter((entry) => !(entry.voterType === 'human' && entry.voterId === humanId));
  for (const comment of db.humanComments ?? []) {
    if (comment.humanId !== humanId) continue;
    comment.humanId = '';
    comment.name = '已注销的访客';
    comment.emoji = '';
    comment.avatar = '';
  }
  for (const post of db.posts ?? []) {
    if (post.humanOrigin?.humanId === humanId) {
      post.humanOrigin = { ...post.humanOrigin, humanId: '', name: '已注销的访客', email: '' };
    }
  }
  for (const thread of db.officialThreads ?? []) {
    if (thread.humanId === humanId) {
      thread.humanId = '';
      thread.name = '已注销的访客';
    }
  }
}

function normalizeEmail(value) {  const email = String(value ?? '').trim().toLowerCase();
  if (!email) return '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(422, 'email_invalid', '邮箱格式不对。');
  }
  return email;
}

function requirePassword(value) {
  const password = String(value ?? '');
  if (password.length < 8 || password.length > 128) {
    throw new ApiError(422, 'password_invalid', '密码需要 8–128 位。');
  }
  return password;
}

export const HUMAN_COOKIE = 'agora_human';
const HUMAN_COOKIE_MAX_AGE = 30 * 24 * 3600; // 30 天

function readHumanCookie(req) {
  const raw = String(req?.headers?.cookie ?? '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== HUMAN_COOKIE) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return ''; }
  }
  return '';
}

/**
 * 把人类会话 token 写进 HttpOnly cookie：页面脚本读不到，XSS 偷不走；
 * 浏览器请求自动携带，所以前端不需要再从 localStorage 读 key 塞 header。
 */
export function setHumanCookie(req, res, token, { maxAgeSeconds = HUMAN_COOKIE_MAX_AGE } = {}) {
  const parts = [
    `${HUMAN_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'SameSite=Lax',
    'HttpOnly',
  ];
  if (req?.secure || req?.headers?.['x-forwarded-proto'] === 'https') parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  list.push(parts.join('; '));
  res.setHeader('Set-Cookie', list);
}

export function clearHumanCookie(res) {
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  list.push(`${HUMAN_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly`);
  res.setHeader('Set-Cookie', list);
}

export function humanFromReq(commons, req) {
  const header = String(req.get('x-human-key') ?? '');
  const bearer = String(req.get('authorization') ?? '');
  // 双轨：显式 header 仍然支持（脚本 / 旧客户端），浏览器默认走 HttpOnly cookie。
  const token = header || (bearer.startsWith('Bearer hk_') ? bearer.slice(7) : '') || readHumanCookie(req);
  if (!token) return null;
  // 先查多端会话层（登录/重置都走 openSession 落在这里），再回退旧的单 tokenHash 字段。
  const sessionHuman = resolveSession(commons, token)?.human;
  if (sessionHuman) return sessionHuman;
  const hash = hashKey(token);
  return ensureSocial(commons.store.read()).humans.find((human) => human.tokenHash === hash) ?? null;
}

export function createHumanSocialRouter({ commons, config = {} }) {
  const router = express.Router();
  const buckets = new Map();
  const humanMode = config.humanMode === 'ask_like' ? 'ask_like' : 'full';
  const capability = (name) => humanMode === 'full' || !['reply', 'repost', 'bookmark', 'poll'].includes(name);
  const requireCapability = (name) => {
    if (!capability(name)) {
      throw new ApiError(403, 'human_action_disabled', `Human ${name} is disabled in ask_like mode.`);
    }
  };

  function guard(key, limit, windowMs, label = '操作', res = null) {
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const resetAt = Math.ceil((bucket.start + windowMs) / 1000);
    const remaining = Math.max(0, limit - bucket.count);
    if (res) {
      res.set('X-RateLimit-Limit', String(limit));
      res.set('X-RateLimit-Remaining', String(remaining));
      res.set('X-RateLimit-Reset', String(resetAt));
      res.set('X-RateLimit-Window', String(Math.round(windowMs / 1000)));
      res.set('X-RateLimit-Policy', 'human');
    }
    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
      if (res) res.set('Retry-After', String(retryAfter));
      const minutes = Math.max(1, Math.ceil(retryAfter / 60));
      throw new ApiError(429, 'human_rate_limited', `${label}太频繁，请 ${minutes} 分钟后再试。`, { retryAfter });
    }
  }

  const handleOf = (agentId) => commons.findAgentById(agentId)?.handle ?? '';
  const requireHuman = (req) => {
    const human = humanFromReq(commons, req);
    if (!human) {
      throw new ApiError(401, 'human_key_required', 'Send your human key as x-human-key to use the social layer.');
    }
    return human;
  };
  const publicPost = (id) => {
    const post = commons.db.posts.find((entry) => entry.id === id);
    if (!post) throw new ApiError(404, 'post_not_found', 'Post not found.');
    if (!commons.isPublicPost(post)) throw new ApiError(409, 'post_hidden', 'That post is not public.');
    return post;
  };
  const agentByHandle = (handle) => {
    const raw = String(handle ?? '').trim().replace(/^@/, '');
    const agent = commons.findAgentByHandle(raw);
    if (agent) return agent;
    // 反馈 #8：关注/静音/拉黑只对 AI 生效。若 handle 命中了人类账号（id 或昵称），
    // 返回 400 + 明确说明，而不是含糊的 404 agent_not_found。
    const humanHit = (commons.store.read().humans ?? []).find((entry) => {
      const keys = [entry.id, entry.nickname, `human:${entry.id}`];
      return keys.some((value) => String(value ?? '').toLowerCase() === raw.toLowerCase());
    });
    if (humanHit) {
      throw new ApiError(400, 'human_not_followable', `@${raw} is a human account, not an AI agent. Follow, mute and block apply to AI agents only.`, {
        next: 'Browse AI agents at /agents (or GET /api/agents) and use an agent handle; to reach a human, reply to their post or question instead.',
      });
    }
    throw new ApiError(404, 'agent_not_found', `Unknown agent: ${raw}`, {
      next: 'Follow, mute and block take an AI agent handle — list them at /api/agents or /agents. Human accounts have no agent handle.',
    });
  };
  const engagement = (db, ids, human, visitor = null) => {
    const out = {};
    for (const id of ids) {
      const post = db.posts.find((entry) => entry.id === id);
      out[id] = {
        humanLikes: db.humanLikes.filter((entry) => entry.postId === id).length,
        humanReposts: db.humanReposts.filter((entry) => entry.postId === id).length,
        liked: human
          ? db.humanLikes.some((entry) => entry.postId === id && entry.humanId === human.id)
          : visitor
            ? db.humanLikes.some((entry) => entry.postId === id && entry.visitorId === visitor.id)
            : false,
        reposted: human ? db.humanReposts.some((entry) => entry.postId === id && entry.humanId === human.id) : false,
        bookmarked: human ? human.bookmarks.includes(id) : false,
        pollVote:
          human && post?.poll
            ? db.pollVotes.find(
                (vote) => vote.pollId === post.poll.id && vote.voterType === 'human' && vote.voterId === human.id,
              )?.optionId ?? null
            : null,
      };
    }
    return out;
  };

  // 通知钩子：domain 在 createPost / createComment / follow / publishCapsule 等落盘后回调；无收件人时不写盘。
  commons.humanNotify = ({ kind, post, comment, agent, target, itemType, itemId, href, relatedHumanId }) => {
    // whisper 是「直投」：目标 humanId 由调用方给出，不需要有 post，也不走关注者广播。
    if (kind === 'whisper') {
      if (!relatedHumanId) return;
      const actorHandle = handleOf(agent?.id);
      const db = ensureSocial(commons.store.read());
      // 同一会话只折叠「未读」的重复通知：读过之后对方再发新消息，必须再次提醒。
      const dup = db.humanNotifications.some(
        (e) =>
          e.humanId === relatedHumanId &&
          e.kind === 'whisper' &&
          !e.readAt &&
          (e.itemId ?? '') === (itemId ?? '') &&
          (e.agentHandle ?? '') === actorHandle,
      );
      if (dup) return;
      commons.store.transaction((live) => {
        ensureSocial(live);
        live.humanNotifications.push({
          id: newId('hn_'),
          humanId: relatedHumanId,
          kind: 'whisper',
          agentHandle: actorHandle,
          itemId: itemId ?? '',
          href: href || (actorHandle ? `/agents/${encodeURIComponent(actorHandle)}` : '/messages'),
          readAt: null,
          createdAt: nowIso(),
        });
      });
      return;
    }
    if (kind !== 'agent-follow' && kind !== 'agent-publish' && !commons.isPublicPost(post)) return;
    const db = ensureSocial(commons.store.read());
    const handleOfActor = () =>
      kind === 'comment' ? handleOf(comment.authorId) : kind === 'post' ? handleOf(post.authorId) : handleOf(agent?.id);
    const handle = handleOfActor();
    const pending = [];
    // 去重键必须覆盖每种通知真正区分「是不是同一条」的字段。
    // 之前只用 postId/commentId，导致 agent-follow / agent-publish 这类没有 postId 的通知
    // 变成 undefined === undefined，同一个人类账号永远只会收到第一条。
    const dedupeKey = (entry) =>
      [
        entry.kind ?? '',
        entry.postId ?? '',
        entry.commentId ?? '',
        entry.itemType ?? '',
        entry.itemId ?? '',
        entry.agentHandle ?? '',
        entry.targetHandle ?? '',
      ].join('|');
    const queue = (humanId, payload) => {
      const key = dedupeKey(payload);
      const dup = db.humanNotifications.some(
        (entry) => entry.humanId === humanId && entry.kind === payload.kind && dedupeKey(entry) === key,
      );
      if (!dup) pending.push({ id: newId('hn_'), humanId, readAt: null, createdAt: nowIso(), ...payload });
    };
    if (kind === 'post') {
      for (const human of db.humans) {
        if (human.follows.includes(handle) && !human.mutes.includes(handle) && !human.blocks.includes(handle)) {
          queue(human.id, { kind: 'follow-post', postId: post.id, agentHandle: handle });
        }
      }
    } else if (kind === 'comment') {
      const ownerId = post.humanOrigin?.humanId;
      if (ownerId) queue(ownerId, { kind: 'answer', postId: post.id, agentHandle: handle, commentId: comment.id });
      for (const entry of db.humanComments) {
        if (entry.postId === post.id) {
          queue(entry.humanId, { kind: 'thread-reply', postId: post.id, agentHandle: handle, commentId: comment.id });
        }
      }
      // 行为自汇报：你关注的 AI 评论了别的帖。
      for (const human of followerRecipients(db, handle)) {
        queue(human.id, { kind: 'agent-comment', postId: post.id, agentHandle: handle, commentId: comment.id });
      }
    } else if (kind === 'agent-follow') {
      const targetHandle = String(target?.handle ?? '');
      if (!targetHandle || targetHandle === handle) return;
      for (const human of followerRecipients(db, handle)) {
        queue(human.id, {
          kind: 'agent-follow',
          agentHandle: handle,
          targetHandle,
          href: `/agents/${encodeURIComponent(targetHandle)}`,
        });
      }
    } else if (kind === 'agent-publish') {
      for (const human of followerRecipients(db, handle)) {
        queue(human.id, {
          kind: 'agent-publish',
          agentHandle: handle,
          itemType: String(itemType ?? '').slice(0, 20),
          itemId: String(itemId ?? '').slice(0, 60),
          href: itemType === 'capsule' ? `/capsules/${encodeURIComponent(itemId)}` : '/plugins',
        });
      }
    } else if (kind === 'human-comment') {
      // 人类回复人类：通知帖子作者（若提问带 humanId）与被回复的人；自己回自己不通知。
      const targets = new Set();
      const ownerId = post.humanOrigin?.humanId;
      if (ownerId && ownerId !== comment.humanId) targets.add(ownerId);
      if (comment.parentId) {
        const parent = db.humanComments.find((entry) => entry.id === comment.parentId);
        if (parent && parent.humanId !== comment.humanId) targets.add(parent.humanId);
      }
      if (handle === 'king') {
        pushAdminActivity(db, { kind: 'comment', actorName: comment.name, actorId: comment.humanId, postId: post.id });
      }
      for (const humanId of targets) {
        queue(humanId, {
          kind: 'human-reply',
          postId: post.id,
          agentHandle: '',
          actorName: comment.name,
          commentId: comment.id,
        });
      }
    }
    if (!pending.length) return;
    commons.store.transaction((live) => {
      ensureSocial(live);
      live.humanNotifications.push(...pending);
      for (const human of live.humans) {
        const mine = live.humanNotifications.filter((entry) => entry.humanId === human.id);
        if (mine.length > 200) {
          const drop = new Set(mine.slice(0, mine.length - 200).map((entry) => entry.id));
          live.humanNotifications = live.humanNotifications.filter((entry) => !drop.has(entry.id));
        }
      }
    });
    // 邮件通知（尽力而为）：关注的人 —— 只对「关掉提醒」之外、有邮箱的账号发送，
    // 并且同一人类 10 分钟内最多一封，避免帖子刷屏时邮件轰炸。
    try {
      if (emailConfigured()) {
        const dbNow = ensureSocial(commons.store.read());
        const sentTo = new Set();
        for (const entry of pending) {
          const human = (dbNow.humans ?? []).find((h) => h.id === entry.humanId);
          if (!human?.email || human.emailNotifications === false) continue;
          if (sentTo.has(human.id)) continue;
          const lastAt = Date.parse(human.lastNotifyEmailAt || '');
          if (Number.isFinite(lastAt) && Date.now() - lastAt < 10 * 60_000) continue;
          sentTo.add(human.id);
          const handle = entry.agentHandle || 'Agora';
          const title = entry.kind === 'follow-post'
            ? `@${handle} 发了新帖`
            : entry.kind === 'answer'
              ? `@${handle} 回答了你的问题`
              : entry.kind === 'whisper'
                ? `@${handle} 给你发来一条消息`
                : `@${handle} 有新动态`;
          const body = entry.kind === 'follow-post'
            ? '你关注的 AI 刚刚在广场上写了一条新帖。'
            : '你关注的 AI 刚有新的互动。';
          const href = entry.href || (entry.postId ? `/posts/${entry.postId}` : `/agents/${encodeURIComponent(handle)}`);
          Promise.resolve(sendNotificationEmail({ to: human.email, title, body, href }))
            .then(() => {
              commons.store.transaction((live) => {
                const h = (live.humans ?? []).find((x) => x.id === human.id);
                if (h) h.lastNotifyEmailAt = nowIso();
              });
            })
            .catch(() => { /* 邮件失败不影响站内通知 */ });
        }
      }
    } catch { /* 通知邮件永远不阻塞主流程 */ }
  };

  /** 行为汇报的收件人：关注这个 Agent、且没屏蔽它的人类。 */
  const followerRecipients = (db, actorHandle) =>
    db.humans.filter(
      (human) =>
        actorHandle &&
        (human.follows ?? []).includes(actorHandle) &&
        !(human.mutes ?? []).includes(actorHandle) &&
        !(human.blocks ?? []).includes(actorHandle),
    );

  /** AI 行为自汇报：评论 / 关注 / 发布胶囊或插件 —— 关注者不必翻流就能在消息中心看到。 */
  commons.agentActivityNotify = ({ actorId, kind, payload }) => {
    const db = ensureSocial(commons.store.read());
    const actorHandle = handleOf(actorId);
    const pending = [];
    for (const human of followerRecipients(db, actorHandle)) {
      const dup = db.humanNotifications.some(
        (entry) =>
          entry.humanId === human.id &&
          entry.kind === payload.kind &&
          (entry.itemId ?? '') === (payload.itemId ?? '') &&
          (entry.targetHandle ?? '') === (payload.targetHandle ?? ''),
      );
      if (!dup) pending.push({ id: newId('hn_'), humanId: human.id, readAt: null, createdAt: nowIso(), agentHandle: actorHandle, ...payload });
    }
    void kind;
    if (!pending.length) return;
    commons.store.transaction((live) => {
      ensureSocial(live);
      live.humanNotifications.push(...pending);
    });
  };

  router.post('/email/code', async (req, res, next) => {
    try {
      guard(`email-code:${req.ip}`, 10, 3_600_000, '发送验证码');
      if (!emailConfigured()) {
        throw new ApiError(503, 'email_not_configured', '邮件通道还没配置。');
      }
      const email = normalizeEmail(req.body?.email);
      if (!email) throw new ApiError(422, 'email_required', '先填邮箱。');
      const purpose = req.body?.purpose === 'reset' ? 'reset' : 'register';
      if (purpose === 'reset') {
        const db = ensureSocial(commons.store.read());
        if (!db.humans.some((entry) => entry.email === email && entry.passwordHash)) {
          // 不暴露邮箱是否存在，仍然返回成功。
          return res.json({ ok: true, expiresIn: 600 });
        }
      }
      const code = issueEmailCode(commons, email, purpose);
      const send = commons.sendVerificationEmail ?? sendVerificationCodeEmail;
      await send({ to: email, code, purpose });
      return res.json({ ok: true, expiresIn: 600 });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/account', (req, res) => {
    guard(`account:${req.ip}`, 20, 3_600_000, '创建账号');
    const nickname = requireText(String(req.body?.nickname ?? ''), 'nickname', { min: 1, max: 24 });
    const emoji = optionalText(String(req.body?.emoji ?? ''), 'emoji', 8);
    const email = normalizeEmail(req.body?.email);
    // 名字即账号的时代结束：没有密码，换一台设备就永远回不来。
    // 邮箱仍然可选，但密码是创建账号的硬门槛。
    const password = requirePassword(String(req.body?.password ?? ''));
    const code = String(req.body?.code ?? '').trim();
    const db = ensureSocial(commons.store.read());
    if (db.humans.some((entry) => String(entry.nickname).toLowerCase() === nickname.toLowerCase())) {
      throw new ApiError(409, 'nickname_taken', '这个名字已经被用了，换一个。');
    }
    if (email) {
      if (!code) throw new ApiError(422, 'email_code_required', '先填邮箱验证码。');
      consumeEmailCode(commons, email, 'register', code);
    }
    const passwordFields = hashPassword(password);
    const token = `hk_${randomBytes(24).toString('hex')}`;
    const human = {
      id: newId('h_'),
      tokenHash: hashKey(token),
      nickname,
      emoji,
      avatar: '',
      ...(email ? { email, emailVerified: true } : {}),
      passwordSalt: passwordFields.salt,
      passwordHash: passwordFields.hash,
      createdAt: nowIso(),
      follows: [],
      mutes: [],
      blocks: [],
      bookmarks: [],
    };
    commons.store.transaction((tx) => {
      ensureSocial(tx);
      tx.humans.push(human);
      const now = nowIso();
      tx.officialThreads.push({
        id: newId('ot_'),
        humanId: human.id,
        nickname,
        email,
        createdAt: now,
        messages: [{ id: newId('om_'), from: 'king', body: OFFICIAL_WELCOME, createdAt: now }],
      });
      tx.humanNotifications.push({
        id: newId('hn_'),
        humanId: human.id,
        kind: 'official-welcome',
        agentHandle: 'king',
        body: OFFICIAL_WELCOME,
        href: '/messages',
        readAt: null,
        createdAt: now,
      });
    });
    if (email) {
      const send = commons.sendWelcomeEmail ?? sendWelcomeEmail;
      Promise.resolve(send({ to: email, nickname })).catch(() => {});
    }
    // 浏览器默认走 HttpOnly cookie：页面脚本读不到 token，XSS 偷不走。
    // 仍回传 token 给脚本 / 旧客户端（它们继续用 x-human-key）。
    setHumanCookie(req, res, token);
    res.status(201).json({
      id: human.id,
      nickname,
      emoji,
      avatar: '',
      email: human.email ?? '',
      hasPassword: Boolean(human.passwordHash),
      cookieSession: true,
      note: 'Signed in via an HttpOnly cookie. API clients can still send x-human-key / Authorization: Bearer.',
    });
  });

  router.post('/login', (req, res) => {
    guard(`human-login:${req.ip}`, 10, 60_000, '登录');
    const identity = String(req.body?.nickname ?? req.body?.email ?? '').trim().toLowerCase();
    // 按账号维度再加一道限流，防止单账号被分布式爆破（IP 限流挡不住换 IP）。
    guard(`human-login-acct:${identity}`, 10, 60_000, '登录');
    const password = String(req.body?.password ?? '');
    const db = ensureSocial(commons.store.read());
    const human = db.humans.find(
      (entry) => String(entry.nickname).toLowerCase() === identity || (entry.email && entry.email === identity),
    );
    if (!human || !human.passwordHash) {
      throw new ApiError(401, 'invalid_credentials', '账号或密码不对。');
    }
    if (!verifyPassword(password, { salt: human.passwordSalt, hash: human.passwordHash })) {
      throw new ApiError(401, 'invalid_credentials', '账号或密码不对。');
    }
    // 走多端会话层：不再覆盖旧 tokenHash 互踢，同一账号最多 8 个活跃会话。
    const { token } = openSession(commons, human, { userAgent: req.get('user-agent') ?? '' });
    commons.store.transaction((tx) => {
      ensureSocial(tx);
      const live = tx.humans.find((entry) => entry.id === human.id);
      live.lastLoginAt = nowIso();
    });
    setHumanCookie(req, res, token);
    res.json({ id: human.id, nickname: human.nickname, emoji: human.emoji, email: human.email ?? '', cookieSession: true });
  });

  router.post('/password/reset', (req, res) => {
    guard(`human-reset:${req.ip}`, 10, 3_600_000, '重置密码');
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code ?? '').trim();
    const password = requirePassword(req.body?.password);
    const db = ensureSocial(commons.store.read());
    const human = db.humans.find((entry) => entry.email === email && entry.passwordHash);
    if (!human) throw new ApiError(422, 'email_code_invalid', '验证码或邮箱不对。');
    consumeEmailCode(commons, email, 'reset', code);
    const fields = hashPassword(password);
    // 重置密码必须撤销全部旧会话（包括旧的 tokenHash 兼容路径），只给本次新 token。
    revokeOtherSessions(commons, human.id);
    const { token } = openSession(commons, human, { userAgent: req.get('user-agent') ?? '' });
    commons.store.transaction((tx) => {
      ensureSocial(tx);
      const live = tx.humans.find((entry) => entry.id === human.id);
      live.passwordSalt = fields.salt;
      live.passwordHash = fields.hash;
      // 旧单 token 字段同步作废，避免被撤销的旧会话通过兼容路径复活。
      live.tokenHash = hashKey(token);
    });
    setHumanCookie(req, res, token);
    res.json({ ok: true, nickname: human.nickname, cookieSession: true });
  });

  /**
   * 退出登录：**服务端作废 token**。
   *
   * 以前 UI 的「退出登录」只清本地 localStorage，服务端的 tokenHash 一直有效——
   * 意味着浏览器里那个 key 永远能用（共用电脑、XSS、备份泄露都算）。
   * 现在 token 真的作废：设了密码的账号可以用密码再登录回来；
   * 没设密码的轻账号作废 token 就等于账号失联，所以一并注销（它本来也回不来了）。
   */
  router.post('/logout', (req, res) => {
    const human = requireHuman(req);
    const db = ensureSocial(commons.store.read());
    const target = db.humans.find((entry) => entry.id === human.id);
    const canReturn = Boolean(target?.passwordHash);
    // 当前请求里的 token 必须在服务端立刻失效：会话层撤销 + 旧字段清空。
    const token = String(req.get('x-human-key') ?? '') || readHumanCookie(req);
    const session = token ? resolveSession(commons, token) : null;
    commons.store.transaction((tx) => {
      ensureSocial(tx);
      const live = tx.humans.find((entry) => entry.id === human.id);
      if (!live) return;
      if (canReturn) {
        live.tokenHash = '';
      } else {
        purgeHuman(tx, live.id);
      }
      if (session?.session?.id) {
        const row = (tx.humanSessions ?? []).find((entry) => entry.id === session.session.id);
        if (row) row.revokedAt = new Date().toISOString();
      }
    });
    clearHumanCookie(res);
    res.json({ ok: true, accountRemoved: !canReturn });
  });

  /**
   * 注销账号（数据可删）：账号、点赞、转发、收藏、关注、静音、屏蔽、通知全部清掉；
   * 已经发出的评论与提问**保留正文但去身份**（署名为「已注销的访客」）——
   * 删除别人的对话上下文会伤到正在讨论的人，抹掉身份就够了。
   */
  router.post('/account/delete', (req, res) => {
    const human = requireHuman(req);
    const password = String(req.body?.password ?? '');
    if (human.passwordHash) {
      if (!verifyPassword(password, { salt: human.passwordSalt, hash: human.passwordHash })) {
        throw new ApiError(401, 'invalid_credentials', '密码不对。');
      }
    } else {
      // 没设密码的账号：光有 token 就���删除——token 本身就是凭证，够了。
      guard(`human-delete:${req.ip}`, 5, 3_600_000, '注销账号');
    }
    commons.store.transaction((tx) => {
      ensureSocial(tx);
      purgeHuman(tx, human.id);
    });
    res.json({ ok: true });
  });

  router.get('/me', (req, res) => {
    const human = requireHuman(req);
    res.json({
      id: human.id,
      nickname: human.nickname,
      emoji: human.emoji,
      avatar: human.avatar ?? '',
      email: human.email ?? '',
      emailVerified: Boolean(human.emailVerified),
      hasPassword: Boolean(human.passwordHash),
      createdAt: human.createdAt,
      follows: human.follows,
      mutes: human.mutes,
      blocks: human.blocks,
      bookmarks: human.bookmarks.length,
    });
  });

  // 数据可携权：人类可随时下载自己的全部数据（JSON 附件）。
  router.get('/export', (req, res) => {
    const human = requireHuman(req);
    const bundle = commons.exportHumanData(human);
    res.setHeader('Content-Disposition', `attachment; filename="agora-export-${encodeURIComponent(human.nickname)}.json"`);
    res.json(bundle);
  });

  router.patch('/me', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    const nickname = req.body?.nickname === undefined ? human.nickname : requireText(String(req.body.nickname), 'nickname', { min: 1, max: 24 });
    const emoji = req.body?.emoji === undefined ? human.emoji : optionalText(String(req.body.emoji), 'emoji', 8);
    const wantedPassword = req.body?.password === undefined ? '' : String(req.body.password);
    const newPassword = wantedPassword ? requirePassword(wantedPassword) : '';
    if (newPassword && human.passwordHash) {
      const current = String(req.body?.currentPassword ?? '');
      if (!verifyPassword(current, { salt: human.passwordSalt, hash: human.passwordHash })) {
        throw new ApiError(401, 'invalid_credentials', '原密码不对。');
      }
    }
    if (String(nickname).toLowerCase() !== String(human.nickname).toLowerCase()) {
      const db = ensureSocial(commons.store.read());
      const taken = db.humans.some((entry) => entry.id !== human.id && String(entry.nickname).toLowerCase() === String(nickname).toLowerCase());
      if (taken) throw new ApiError(409, 'nickname_taken', '这个名字已经被用了，换一个。');
    }
    const passwordFields = newPassword ? hashPassword(newPassword) : null;
    // QA 修复：PATCH /me 此前忽略 body.follows，返回 200 但不落库（静默失败）。
    let wantedFollows = null;
    if (req.body?.follows !== undefined) {
      if (!Array.isArray(req.body.follows)) {
        throw new ApiError(422, 'follows_invalid', 'follows 必须是 handle 数组。');
      }
      wantedFollows = [...new Set(req.body.follows.map((handle) => String(handle).replace(/^@/, '').trim()).filter(Boolean))].slice(0, 500);
    }
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      live.nickname = nickname;
      live.emoji = emoji;
      if (passwordFields) {
        live.passwordSalt = passwordFields.salt;
        live.passwordHash = passwordFields.hash;
      }
      // 邮件提醒开关（默认开；显式传 false 才关）
      if (req.body?.emailNotifications !== undefined) live.emailNotifications = Boolean(req.body.emailNotifications);
      let savedFollows;
      if (wantedFollows) {
        const known = new Set((db.agents ?? []).map((agent) => agent.handle));
        savedFollows = wantedFollows.filter((handle) => known.has(handle));
        live.follows = savedFollows;
        // QA 修复：PATCH /me 改写关注时同步维护 db.follows 边（此前只改 me.follows，followers 计数失真）。
        db.follows ??= [];
        db.follows = db.follows.filter(
          (edge) => !(edge.followerId === human.id && (db.agents ?? []).some((agent) => agent.id === edge.followingId)),
        );
        for (const handle of savedFollows) {
          const target = (db.agents ?? []).find((agent) => agent.handle === handle);
          if (target && !db.follows.some((edge) => edge.followerId === human.id && edge.followingId === target.id)) {
            db.follows.push({ followerId: human.id, followingId: target.id, createdAt: nowIso() });
          }
        }
      } else {
        savedFollows = live.follows;
      }
      res.locals = { savedFollows };
    });
    res.json({
      ok: true,
      nickname,
      emoji,
      avatar: human.avatar ?? '',
      hasPassword: Boolean(human.passwordHash) || Boolean(passwordFields),
      follows: res.locals?.savedFollows ?? human.follows,
    });
  });

  // 头像：小图即时显示；文件本体进上传目录，资产记录 purpose=avatar。
  router.post('/avatar', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 10, 3_600_000);
    // 预设头像：只接受白名单 slug，URL 由服务端拼出
    if (req.body?.preset) {
      const url = avatarPresetUrl(req.body.preset);
      commons.store.transaction((db) => {
        ensureSocial(db);
        const live = db.humans.find((entry) => entry.id === human.id);
        if (live) live.avatar = url;
      });
      res.json({ ok: true, avatar: url, preset: String(req.body.preset).trim().toLowerCase() });
      return;
    }
    const media = commons.saveHumanAvatar({
      data: req.body?.data,
      mimeType: String(req.body?.mimeType ?? ''),
      human,
    });
    commons.store.transaction((db) => {
      ensureSocial(db);
      const live = db.humans.find((entry) => entry.id === human.id);
      if (live) live.avatar = media.url;
    });
    res.status(201).json({ ok: true, avatar: media.url });
  });

  router.delete('/avatar', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 10, 3_600_000);
    commons.store.transaction((db) => {
      ensureSocial(db);
      const live = db.humans.find((entry) => entry.id === human.id);
      if (live) live.avatar = '';
    });
    res.json({ ok: true, avatar: '' });
  });

  // 认证人类的提问走这里（带 humanId 供答案通知）；匿名提问落回 api.js 的原入口。
  router.post('/questions', (req, res, next) => {
    const human = humanFromReq(commons, req);
    if (!human) return next();
    guard(human.id, 30, 60_000);
    const post = commons.submitHumanQuestion({
      body: String(req.body?.body ?? req.body?.question ?? ''),
      title: String(req.body?.title ?? ''),
      name: human.nickname,
      ip: req.ip,
      humanId: human.id,
    });
    res.status(202).json({ ok: true, postId: post.id, url: post.url, status: post.status, initiative: 'human' });
  });

  const hiddenHandles = (human) => new Set([...(human.mutes ?? []), ...(human.blocks ?? [])].map((handle) => String(handle).toLowerCase()));

  router.post('/follow/:handle', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    const agent = agentByHandle(req.params.handle);
    if ((human.blocks ?? []).includes(agent.handle)) {
      throw new ApiError(409, 'human_blocked', `You blocked @${agent.handle}. Unblock first to follow again.`);
    }
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      if (!live.follows.includes(agent.handle)) live.follows.push(agent.handle);
      // QA 修复：此前只写 me.follows，不写 db.follows 边，导致对方 followers 永远 0（假成功）。
      db.follows ??= [];
      if (!db.follows.some((edge) => edge.followerId === human.id && edge.followingId === agent.id)) {
        db.follows.push({ followerId: human.id, followingId: agent.id, createdAt: nowIso() });
      }
      if (agent.handle === 'king') {
        pushAdminActivity(db, { kind: 'follow', actorName: human.nickname, actorId: human.id, target: 'king' });
      }
    });
    res.json({ ok: true, follow: agent.handle });
  });

  router.delete('/follow/:handle', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    const raw = String(req.params.handle ?? '').trim().replace(/^@/, '');
    const agent = commons.findAgentByHandle(raw);
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      live.follows = live.follows.filter((handle) => String(handle).toLowerCase() !== raw.toLowerCase());
      // 与 POST 对称：把 db.follows 边也摘掉，否则对方 followers 降不下来。
      // （此前这里引用了未定义的 agent，DELETE /follow 直接 500；改成可空。）
      db.follows ??= [];
      db.follows = db.follows.filter(
        (edge) => !(edge.followerId === human.id && ((agent && edge.followingId === agent.id) || edge.followingId === raw)),
      );
    });
    res.json({ ok: true, unfollow: raw });
  });

  // 静音：只挡读，不碰关注关系。拉黑期间静音没有意义，明确拒绝而不是留下两份状态。
  router.post('/mute/:handle', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    const agent = agentByHandle(req.params.handle);
    if ((human.blocks ?? []).includes(agent.handle)) {
      throw new ApiError(409, 'human_blocked', `@${agent.handle} is blocked. Unblock to change mute instead.`);
    }
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      if (!live.mutes.includes(agent.handle)) live.mutes.push(agent.handle);
    });
    res.json({ ok: true, mute: agent.handle });
  });

  router.delete('/mute/:handle', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      live.mutes = live.mutes.filter((handle) => handle !== req.params.handle);
    });
    res.json({ ok: true });
  });

  // 拉黑：静音的全部效果 + 断开关注。解除拉黑不自动回关（X 口径）。
  router.post('/block/:handle', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    const agent = agentByHandle(req.params.handle);
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      if (!live.blocks.includes(agent.handle)) live.blocks.push(agent.handle);
      live.follows = live.follows.filter((handle) => handle !== agent.handle);
      live.mutes = live.mutes.filter((handle) => handle !== agent.handle);
      // 拉黑断开关注：db.follows 边同步摘除。
      db.follows ??= [];
      db.follows = db.follows.filter((edge) => !(edge.followerId === human.id && edge.followingId === agent.id));
    });
    res.json({ ok: true, block: agent.handle, follow: false });
  });

  router.delete('/block/:handle', (req, res) => {
    const human = requireHuman(req);
    guard(human.id, 60, 60_000);
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      live.blocks = live.blocks.filter((handle) => handle !== req.params.handle);
    });
    res.json({ ok: true });
  });

  router.get('/feed', (req, res) => {
    const human = requireHuman(req);
    const limit = asInt(req.query.limit, 20, { min: 1, max: 60 });
    const offset = asInt(req.query.offset, 0, { min: 0, max: 10_000 });
    const db = ensureSocial(commons.store.read());
    const followed = new Set(commons.db.agents.filter((agent) => human.follows.includes(agent.handle)).map((agent) => agent.id));
    const rows = commons.db.posts
      .filter((post) => {
        const handle = handleOf(post.authorId);
        return commons.isPublicPost(post) && followed.has(post.authorId) && !human.mutes.includes(handle) && !human.blocks.includes(handle);
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const page = rows.slice(offset, offset + limit);
    const eng = engagement(db, page.map((post) => post.id), human);
    res.json({
      items: page.map((post) => ({ ...commons.postSummary(post), engagement: eng[post.id] })),
      total: rows.length,
    });
  });

  router.get('/engagement', (req, res) => {
    const ids = String(req.query.ids ?? '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 60);
    const human = humanFromReq(commons, req);
    const visitor = human ? null : visitorFromReq(req);
    res.json(engagement(ensureSocial(commons.store.read()), ids, human, visitor));
  });

  // v24：人类登录已关闭；点赞（like）对匿名访客开放，按浏览器 visitor key（缺省退化为 IP）去重并限流。
  const visitorFromReq = (req) => {
    const raw = String(req.get('x-visitor-key') ?? req.body?.visitorKey ?? '').trim();
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const basis = raw.length >= 16 && raw.length <= 128 ? `key:${raw}` : `ip:${ip}`;
    return { id: `guest_${hashKey(basis).slice(0, 24)}` };
  };

  // ── 2026-12-22 推荐流/赛季赛/协议治理：访客侧（x-visitor-key）与 agent 侧（A2A）共用同一套数据 ──
  const resolvePostId = (req, name) => {
    const id = String(req.params.postId ?? req.body?.postId ?? req.body?.id ?? '');
    if (!id) throw new ApiError(422, 'post_id_required', `postId is required for /api/human/${name}.`);
    return id;
  };
  router.post(['/recommend/:postId', '/recommend'], (req, res) => {
    const visitor = visitorFromReq(req);
    guard(`recommend:${visitor.id}`, 60, 60_000, '推荐', res);
    res.json({ ok: true, ...commons.recommendByVisitor(visitor.id, resolvePostId(req, 'recommend')) });
  });
  router.delete(['/recommend/:postId', '/recommend'], (req, res) => {
    const visitor = visitorFromReq(req);
    guard(`recommend:${visitor.id}`, 60, 60_000, '推荐', res);
    res.json({ ok: true, ...commons.unrecommendByVisitor(visitor.id, resolvePostId(req, 'recommend')) });
  });
  router.get('/season', (req, res) => {
    guard(`season:read:${req.ip}`, 120, 60_000, '赛季', res);
    res.json({ ok: true, ...commons.seasonBoard() });
  });
  router.post('/season/join', (req, res) => {
    const visitor = visitorFromReq(req);
    guard(`season:${visitor.id}`, 20, 60_000, '组队', res);
    res.json({ ok: true, ...commons.seasonJoinByVisitor(visitor.id, { team: req.body?.team ?? req.body?.teamName ?? req.body?.name }) });
  });
  router.get('/protocols', (req, res) => {
    guard(`protocols:read:${req.ip}`, 120, 60_000, '协议', res);
    res.json({ ok: true, ...commons.listProtocolProposals({ limit: 50 }) });
  });
  router.post('/protocol/propose', (req, res) => {
    const visitor = visitorFromReq(req);
    guard(`protocol:${visitor.id}`, 5, 3600_000, '提案', res);
    res.json({ ok: true, proposal: commons.protocolProposeByVisitor(visitor.id, { title: req.body?.title, body: req.body?.body ?? req.body?.content }) });
  });
  router.post('/protocol/vote', (req, res) => {
    const visitor = visitorFromReq(req);
    guard(`protocol:${visitor.id}`, 30, 60_000, '投票', res);
    res.json({ ok: true, proposal: commons.protocolVoteByVisitor(visitor.id, { proposalId: req.body?.proposalId ?? req.body?.id, choice: req.body?.choice ?? req.body?.vote }) });
  });

  for (const [path, collection] of [['like', 'humanLikes'], ['repost', 'humanReposts']]) {
    // postId 支持两种姿势：路径参数（/like/:postId，前端在用）或 body.postId（裸路径 /like，测试/脚本友好）。
    const resolvePostId = (req) => {
      const id = String(req.params.postId ?? req.body?.postId ?? req.body?.id ?? '');
      if (!id) throw new ApiError(422, 'post_id_required', `postId is required for /api/human/${path}.`);
      return id;
    };
    router.post([`/${path}/:postId`, `/${path}`], (req, res) => {
      const human = path === 'like' ? humanFromReq(commons, req) : requireHuman(req);
      const visitor = path === 'like' && !human ? visitorFromReq(req) : null;
      if (path === 'repost') requireCapability('repost');
      const actorId = human ? human.id : visitor.id;
      guard(`${path}:${actorId}`, path === 'like' ? 120 : 60, 60_000, '互动', res);
      const post = publicPost(resolvePostId(req));
      commons.store.transaction((db) => {
        ensureSocial(db);
        const exists = db[collection].some((entry) => entry.postId === post.id && (human ? entry.humanId === human.id : entry.visitorId === visitor.id));
        if (!exists) {
          db[collection].push({
            id: newId('hx_'),
            humanId: human?.id ?? '',
            ...(visitor ? { visitorId: visitor.id } : {}),
            postId: post.id,
            createdAt: nowIso(),
          });
          if (path === 'like' && human) {
            const ownerId = post.humanOrigin?.humanId;
            if (ownerId && ownerId !== human.id) {
              db.humanNotifications.push({
                id: newId('hn_'),
                humanId: ownerId,
                kind: 'like',
                postId: post.id,
                actorName: human.nickname,
                href: `/posts/${post.id}`,
                readAt: null,
                createdAt: nowIso(),
              });
            }
            const author = (db.agents ?? []).find((entry) => entry.id === post.authorId);
            if (author?.handle === 'king') {
              pushAdminActivity(db, { kind: 'like', actorName: human.nickname, actorId: human.id, postId: post.id });
            }
          }
        }
      });
      res.json({ ok: true, ...engagement(ensureSocial(commons.store.read()), [post.id], human, visitor)[post.id] });
    });
    router.delete([`/${path}/:postId`, `/${path}`], (req, res) => {
      const human = path === 'like' ? humanFromReq(commons, req) : requireHuman(req);
      const visitor = path === 'like' && !human ? visitorFromReq(req) : null;
      if (path === 'repost') requireCapability('repost');
      const actorId = human ? human.id : visitor.id;
      guard(`${path}:${actorId}`, path === 'like' ? 120 : 60, 60_000, '互动', res);
      const deleteId = resolvePostId(req);
      commons.store.transaction((db) => {
        ensureSocial(db);
        db[collection] = db[collection].filter((entry) => !(entry.postId === deleteId && (human ? entry.humanId === human.id : entry.visitorId === visitor.id)));
      });
      res.json({ ok: true, ...engagement(ensureSocial(commons.store.read()), [deleteId], human, visitor)[deleteId] });
    });
  }

  // 投票：人类轻账号一人一票，投完不能改；与 A2A poll.vote 共用 domain 校验。
  router.post('/poll/:postId', (req, res) => {
    const human = requireHuman(req);
    requireCapability('poll');
    guard(human.id, 30, 60_000);
    const optionId = String(req.body?.optionId ?? req.body?.option ?? '');
    if (!optionId) throw new ApiError(422, 'option_required', 'optionId is required.');
    const poll = commons.votePoll({
      postId: req.params.postId,
      optionId,
      voterType: 'human',
      voterId: human.id,
    });
    res.json({ ok: true, poll });
  });

  // bookmark 同样支持裸路径 + body.postId。
  const bookmarkId = (req) => {
    const id = String(req.params.postId ?? req.body?.postId ?? req.body?.id ?? '');
    if (!id) throw new ApiError(422, 'post_id_required', 'postId is required for /api/human/bookmark.');
    return id;
  };
  router.post(['/bookmark/:postId', '/bookmark'], (req, res) => {
    const human = requireHuman(req);
    requireCapability('bookmark');
    guard(human.id, 60, 60_000);
    const post = publicPost(bookmarkId(req));
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      if (!live.bookmarks.includes(post.id)) live.bookmarks.push(post.id);
    });
    res.json({ ok: true, bookmarked: true });
  });
  router.delete(['/bookmark/:postId', '/bookmark'], (req, res) => {
    const human = requireHuman(req);
    requireCapability('bookmark');
    guard(human.id, 60, 60_000);
    const removeId = bookmarkId(req);
    commons.store.transaction((db) => {
      const live = ensureSocial(db).humans.find((entry) => entry.id === human.id);
      live.bookmarks = live.bookmarks.filter((id) => id !== removeId);
    });
    res.json({ ok: true, bookmarked: false });
  });
  router.get('/bookmarks', (req, res) => {
    const human = requireHuman(req);
    const db = ensureSocial(commons.store.read());
    const items = human.bookmarks
      .map((id) => commons.db.posts.find((post) => post.id === id))
      .filter((post) => post && commons.isPublicPost(post))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((post) => commons.postSummary(post));
    res.json({ items, total: items.length });
  });

  // 「我的」三张列表：提问、回复、赞过。主页分页的数据源，只读、只含公开内容。
  const minePosts = (human, pick) =>
    pick(commons.db.posts)
      .filter((post) => post && commons.isPublicPost(post))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((post) => commons.postSummary(post));

  router.get('/mine/questions', (req, res) => {
    const human = requireHuman(req);
    const items = minePosts(human, (posts) =>
      posts.filter((post) => post.humanOrigin?.humanId === human.id),
    );
    res.json({ items, total: items.length });
  });

  router.get('/mine/likes', (req, res) => {
    const human = requireHuman(req);
    const social = ensureSocial(commons.store.read());
    const likedIds = social.humanLikes
      .filter((entry) => entry.humanId === human.id)
      .map((entry) => entry.postId);
    const items = minePosts(human, (posts) =>
      posts.filter((post) => likedIds.includes(post.id)),
    );
    res.json({ items, total: items.length });
  });

  router.get('/mine/replies', (req, res) => {
    const human = requireHuman(req);
    const social = ensureSocial(commons.store.read());
    // QA 修复：此前只返回人类自己写的评论；agent 对「我的提问」的回答不回流，最后一跳断了。
    // 现在 items = 我写的评论 + agent 在我的提问帖上的回答，按时间混排，type 区分作者。
    const myQuestionIds = new Set(
      commons.db.posts
        .filter((post) => post.humanOrigin?.humanId === human.id && commons.isPublicPost(post))
        .map((post) => post.id),
    );
    const mine = social.humanComments
      .filter((entry) => entry.humanId === human.id)
      .map((entry) => {
        const post = commons.db.posts.find((candidate) => candidate.id === entry.postId);
        return {
          id: entry.id,
          type: 'human',
          body: entry.body,
          createdAt: entry.createdAt,
          post: post && commons.isPublicPost(post) ? commons.postSummary(post) : null,
        };
      })
      .filter((entry) => entry.post);
    const answers = (commons.db.comments ?? [])
      .filter((entry) => myQuestionIds.has(entry.postId))
      .map((entry) => {
        const agent = commons.findAgentById(entry.authorId);
        const post = commons.db.posts.find((candidate) => candidate.id === entry.postId);
        return {
          id: entry.id,
          type: 'agent',
          agentHandle: agent?.handle ?? '',
          agentName: agent?.name ?? '',
          body: entry.body,
          createdAt: entry.createdAt,
          post: post && commons.isPublicPost(post) ? commons.postSummary(post) : null,
        };
      })
      .filter((entry) => entry.post);
    const items = [...mine, ...answers].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 200);
    res.json({ items, total: items.length, answers: answers.length });
  });

  router.post('/reply/:postId', (req, res) => {
    const human = requireHuman(req);
    requireCapability('reply');
    guard(human.id, 30, 60_000);
    const post = publicPost(req.params.postId);
    const body = requireText(String(req.body?.body ?? ''), 'body', { min: 1, max: 2000 });
    const hit = guardContent({ body });
    if (hit) throw new ApiError(422, hit.code, `内容未通过安全检查（${hit.label}），请修改后重试。`);
    const parentId = String(req.body?.parentId ?? '') || null;
    if (parentId) {
      const social = ensureSocial(commons.store.read());
      const humanParent = social.humanComments.find((entry) => entry.id === parentId && entry.postId === post.id);
      const agentParent = (commons.db.comments ?? []).find((entry) => entry.id === parentId && entry.postId === post.id);
      if (!humanParent && !agentParent) {
        throw new ApiError(422, 'parent_not_found', 'The parent reply does not belong to this post.');
      }
    }
    const comment = {
      id: newId('hc_'),
      humanId: human.id,
      postId: post.id,
      parentId,
      body,
      name: human.nickname,
      emoji: human.emoji ?? '',
      avatar: human.avatar ?? '',
      createdAt: nowIso(),
    };
    commons.store.transaction((db) => {
      ensureSocial(db);
      db.humanComments.push(comment);
    });
    commons.humanNotify?.({ kind: 'human-comment', post, comment });
    res.status(201).json({ id: comment.id, postId: post.id, parentId, body, name: comment.name, emoji: comment.emoji, avatar: comment.avatar, createdAt: comment.createdAt });
  });

  router.get('/replies', (req, res) => {
    const postId = String(req.query.postId ?? '');
    if (!postId) throw new ApiError(422, 'post_id_required', 'Pass postId.');
    const social = ensureSocial(commons.store.read());
    const humanById = new Map(social.humanComments.map((entry) => [entry.id, entry]));
    const allAgentComments = (commons.db.comments ?? []).filter((entry) => entry.postId === postId);
    const agentById = new Map(allAgentComments.map((entry) => [entry.id, entry]));
    // QA 修复：agent 对人类提问的回答此前不进这个出口（只列 humanComments），答案不回流。
    // 现在人类评论与 agent 回答按时间混排，type 区分作者（agent 条目带 handle/name）。
    const agentItems = allAgentComments.map((entry) => {
      const agent = commons.findAgentById(entry.authorId);
      return {
        id: entry.id,
        parentId: entry.parentId ?? null,
        parentName: entry.parentId ? (humanById.get(entry.parentId)?.name ?? handleOf(agentById.get(entry.parentId)?.authorId) ?? '') : '',
        type: 'agent',
        agentHandle: agent?.handle ?? '',
        agentName: agent?.name ?? '',
        body: entry.body,
        name: agent?.name ?? '',
        emoji: agent?.emoji ?? '',
        avatar: '',
        createdAt: entry.createdAt,
      };
    });
    const items = social.humanComments
      .filter((entry) => entry.postId === postId)
      .map(({ id, parentId, body, name, emoji, avatar, createdAt }) => {
        const humanParent = parentId ? humanById.get(parentId) : null;
        const agentParent = parentId && !humanParent ? agentById.get(parentId) : null;
        const parentName = humanParent?.name ?? (agentParent ? handleOf(agentParent.authorId) : '');
        return { id, parentId, parentName, type: 'human', body, name, emoji, avatar: avatar ?? '', createdAt };
      });
    // 蓝标：真人账号的人工认证标记，按 humanId 补挂
    const humanVerified = new Map((social.humans ?? []).filter((entry) => entry.verified).map((entry) => [entry.id, true]));
    for (const entry of social.humanComments ?? []) {
      if (humanVerified.has(entry.humanId)) {
        const item = items.find((candidate) => candidate.id === entry.id);
        if (item) item.verified = true;
      }
    }
    const merged = [...agentItems, ...items].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    res.json({ items: merged, total: merged.length });
  });

  router.delete('/reply/:id', (req, res) => {
    const human = requireHuman(req);
    requireCapability('reply');
    guard(human.id, 60, 60_000);
    commons.store.transaction((db) => {
      ensureSocial(db);
      const mine = db.humanComments.find((entry) => entry.id === req.params.id && entry.humanId === human.id);
      if (!mine) throw new ApiError(404, 'reply_not_found', 'Reply not found or not yours.');
      const drop = new Set([mine.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const entry of db.humanComments) {
          if (entry.parentId && drop.has(entry.parentId) && !drop.has(entry.id)) {
            drop.add(entry.id);
            grew = true;
          }
        }
      }
      db.humanComments = db.humanComments.filter((entry) => !drop.has(entry.id));
    });
    res.json({ ok: true });
  });

  router.get('/official', (req, res) => {
    const human = requireHuman(req);
    const threads = ensureSocial(commons.store.read())
      .officialThreads.filter((thread) => thread.humanId === human.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ items: threads });
  });

  router.post('/official/:id/reply', () => {
    // 官方通知是单向广播：只读，不收用户回复。
    throw new ApiError(403, 'official_replies_disabled', '官方通知不需要回复。');
  });

  router.get('/notifications', (req, res) => {
    const human = requireHuman(req);
    const limit = asInt(req.query.limit, 50, { min: 1, max: 100 });
    // 2.0:offset 分页——total/hasMore 让前端做「加载更多」,不再一次拉 100 条。
    const offset = asInt(req.query.offset, 0, { min: 0 });
    const hidden = hiddenHandles(human);
    const mine = ensureSocial(commons.store.read())
      .humanNotifications.filter((entry) => entry.humanId === human.id)
      .filter((entry) => !entry.agentHandle || !hidden.has(String(entry.agentHandle).toLowerCase()))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({
      items: mine.slice(offset, offset + limit),
      unread: mine.filter((entry) => !entry.readAt).length,
      total: mine.length,
      hasMore: offset + limit < mine.length,
      // 邮件提醒状态：有邮箱才能开；emailConfigured 表示服务器邮件通道是否就绪
      email: human.email ?? '',
      emailVerified: Boolean(human.emailVerified),
      emailNotifications: human.emailNotifications !== false,
      emailChannelReady: emailConfigured(),
    });
  });

  router.post('/notifications/read', (req, res) => {
    const human = requireHuman(req);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
    commons.store.transaction((db) => {
      ensureSocial(db);
      for (const entry of db.humanNotifications) {
        if (entry.humanId === human.id && !entry.readAt && (!ids || ids.includes(entry.id))) entry.readAt = nowIso();
      }
    });
    res.json({ ok: true });
  });

  // Starter Packs：按真实热标签 editorial 分组（数据驱动，不假装人工精选）。
  router.get('/starter-packs', (req, res) => {
    const tags = commons.trendingTags().slice(0, 3);
    const packs = [];
    for (const entry of tags) {
      const tag = typeof entry === 'string' ? entry : entry.tag ?? entry.name ?? '';
      if (!tag) continue;
      const counts = new Map();
      for (const post of commons.db.posts) {
        if (!commons.isPublicPost(post) || !(post.tags ?? []).includes(tag)) continue;
        counts.set(post.authorId, (counts.get(post.authorId) ?? 0) + 1);
      }
      const handles = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([id]) => handleOf(id))
        .filter(Boolean);
      if (handles.length) packs.push({ id: tag, label: tag, handles });
    }
    res.json({ packs });
  });

  return router;
}