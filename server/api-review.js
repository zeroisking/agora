/**
 * 审核人工出口（T-40 补口）。
 *
 * 背景：默认审核 provider 是 stub，它不会回调；而含媒体、提到未成年人的帖子都会进
 * pending_review。没有人工出口时，这些帖子既不公开、也无人能看到，等于静默删除。
 *
 * 设计取舍：
 * - 单独一个文件、挂到 /api 下，避免和正在改的 server/api.js 抢同一个文件。
 * - 状态转移复用 commons.decidePendingPost → applyModerationCallback，不复制一份状态机。
 * - 鉴权沿用 X-Admin-Key（与审核台同一把钥匙），没配 key 时 503，不降级成开放。
 */
import express from 'express';
import { randomBytes } from 'node:crypto';
import { verifyAdminKey } from './keys.js';
import { adminIdentity, issueAdminToken, revokeAdminSession, verifyAdminCredentials, verifyAdminToken } from './admin-auth.js';
import { ApiError, hashKey, hashPassword, newId, nowIso } from './lib.js';

export function createReviewApiRouter({ commons, adminRevocations }) {
  const router = express.Router();
  const revocations = adminRevocations;

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  /**
   * 人类账号暂停闸门：只挡写操作，读接口保留，让被暂停的人还能看到自己的状态。
   * 注册、登录、退出、注销不挡——否则人连账号都处理不了。
   */
  router.use((req, res, next) => {
    const path = String(req.path ?? '');
    if (!path.startsWith('/human/')) return next();
    if (['/human/login', '/human/logout', '/human/account', '/human/account/delete'].includes(path)) return next();
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const key = String(req.get('x-human-key') ?? '');
    if (!key) return next();
    const human = (commons.store.read().humans ?? []).find((entry) => entry.tokenHash === hashKey(key));
    if (!human?.moderation?.suspendedAt) return next();
    const until = human.moderation.suspendedUntil;
    if (until && Date.parse(until) <= Date.now()) return next();
    const reason = String(human.moderation.reason ?? '').trim();
    return res.status(403).json({
      error: 'human_suspended',
      message: reason ? `账号已被暂停：${reason}` : '账号已被平台暂停。',
    });
  });


  /**
   * 管理员与主页共用同一套邮箱/密码：登录后台时顺带确保一个人类账号，
   * 并签发主页 key。普通人没有管理员密码，进不了这条路径。
   */
  const ensureAdminHuman = (email, password) => {
    const token = `hk_${randomBytes(24).toString('hex')}`;
    const fields = hashPassword(password);
    let result = null;
    commons.store.transaction((db) => {
      db.humans ??= [];
      let human = db.humans.find((entry) => entry.email === email);
      if (!human) {
        human = {
          id: newId('h_'),
          nickname: '周文乐',
          emoji: '👑',
          avatar: '',
          email,
          emailVerified: true,
          createdAt: nowIso(),
          follows: [],
          mutes: [],
          blocks: [],
          bookmarks: [],
        };
        db.humans.push(human);
      }
      human.email = email;
      human.emailVerified = true;
      human.passwordSalt = fields.salt;
      human.passwordHash = fields.hash;
      human.tokenHash = hashKey(token);
      result = { id: human.id, nickname: human.nickname, emoji: human.emoji, email: human.email, token };
    });
    return result;
  };

  const issueAdminHumanToken = (email) => {
    const token = `hk_${randomBytes(24).toString('hex')}`;
    let result = null;
    commons.store.transaction((db) => {
      db.humans ??= [];
      const human = db.humans.find((entry) => entry.email === email);
      if (!human) return;
      human.tokenHash = hashKey(token);
      result = { id: human.id, nickname: human.nickname, emoji: human.emoji, email: human.email, token };
    });
    return result;
  };

  // 桶只增不删会让长期运行的服务慢慢涨内存：每分钟扫一次，清掉已经过期的桶。
  const sweepBuckets = (buckets, now) => {
    for (const [key, bucket] of buckets) {
      if (now - bucket.start >= 60_000) buckets.delete(key);
    }
  };
  let lastBucketSweep = 0;
  const maybeSweepBuckets = (now) => {
    if (now - lastBucketSweep < 60_000) return;
    lastBucketSweep = now;
    sweepBuckets(loginBuckets, now);
    sweepBuckets(emailBuckets, now);
  };

  const loginBuckets = new Map();
  const allowLoginAttempt = (ip) => {
    const now = Date.now();
    maybeSweepBuckets(now);
    const bucket = loginBuckets.get(ip);
    if (!bucket || now - bucket.start >= 60_000) {
      loginBuckets.set(ip, { start: now, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= 8;
  };

  // 反代后所有请求可能共用同一个 IP，所以失败限流还要按账号再来一道。
  const emailBuckets = new Map();
  const emailBucketFor = (email) => {
    const now = Date.now();
    const bucket = emailBuckets.get(email);
    if (!bucket || now - bucket.start >= 60_000) {
      emailBuckets.set(email, { start: now, count: 0 });
      return emailBuckets.get(email);
    }
    return bucket;
  };

  /** 管理员账号登录：邮箱 + 密码 → 12 小时签名令牌。密码只比对哈希。 */
  router.post('/admin/login', (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    if (!allowLoginAttempt(ip)) {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'admin_login_rate_limited', message: '登录尝试过于频繁，请 1 分钟后再试。' });
    }
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const bucket = emailBucketFor(email || 'unknown');
    if (bucket.count >= 5) {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'admin_login_rate_limited', message: '该账号登录失败次数过多，请 1 分钟后再试。' });
    }
    const outcome = verifyAdminCredentials(req.body?.email, req.body?.password);
    if (!outcome.ok) {
      bucket.count += 1;
      if (outcome.reason === 'not_configured') {
        return res.status(503).json({ error: 'admin_not_configured', message: '还没有配置管理员账号（AGORA_ADMIN_EMAIL + 密码哈希）。' });
      }
      return res.status(401).json({ error: 'admin_login_invalid', message: '邮箱或密码不对。' });
    }
    emailBuckets.delete(email || 'unknown');
    const role = outcome.role === 'moderator' ? 'moderator' : 'admin';
    const session = issueAdminToken(outcome.email, process.env, Date.now(), role);
    // 只有管理员才补主页 key；审核员不获得 owner 级人类身份。
    const human = role === 'admin' ? ensureAdminHuman(outcome.email, String(req.body?.password ?? '')) : null;
    return res.json({
      ok: true,
      email: outcome.email,
      role,
      token: session.token,
      expiresAt: session.expiresAt,
      humanToken: human?.token ?? null,
      human: human ? { id: human.id, nickname: human.nickname, emoji: human.emoji, email: human.email } : null,
    });
  });

  router.get('/admin/session', (req, res) => {
    const session = verifyAdminToken(req.get('x-admin-token'), process.env, Date.now(), revocations);
    if (!session) return res.status(401).json({ error: 'admin_session_invalid' });
    return res.json({ ok: true, email: session.email, expiresAt: session.expiresAt });
  });

  router.post('/admin/logout', (req, res) => {
    const token = String(req.get('x-admin-token') ?? '');
    // 服务端立刻吊销；客户端之后再丢本地副本。没有带令牌也按成功处理。
    if (token) revokeAdminSession(token, process.env, Date.now(), revocations);
    res.json({ ok: true });
  });

  /** 恢复后台会话时，补一张主页 key，避免管理员再登录一次。 */
  router.post('/admin/human-session', (req, res) => {
    const session = verifyAdminToken(req.get('x-admin-token'), process.env, Date.now(), revocations);
    if (!session) return res.status(401).json({ error: 'admin_session_invalid' });
    const human = issueAdminHumanToken(session.email);
    if (!human) return res.status(404).json({ error: 'human_not_linked', message: '请重新用管理员账号登录一次，以创建主页身份。' });
    return res.json({ ok: true, humanToken: human.token, human: { id: human.id, nickname: human.nickname, emoji: human.emoji, email: human.email } });
  });

  const requireAdmin = (req, res) => {
    const session = verifyAdminToken(req.get('x-admin-token'), process.env, Date.now(), revocations);
    if (session) {
      req.adminOperator = session.email;
      req.adminRole = session.role === 'moderator' ? 'moderator' : 'admin';
      return true;
    }
    const givenKey = String(req.get('x-admin-key') ?? '');
    const outcome = verifyAdminKey(givenKey);
    if (!outcome.ok) {
      if (adminIdentity().configured && !givenKey) {
        res.status(401).json({ error: 'admin_login_required', message: '请先用管理员邮箱和密码登录。' });
        return false;
      }
      if (outcome.reason === 'not_configured') {
        res.status(503).json({ error: 'moderation_disabled', message: 'Set AGORA_ADMIN_KEY or configure an admin account to enable the moderation console.' });
        return false;
      }
      res.status(401).json({ error: 'admin_key_invalid', message: 'A valid X-Admin-Key or admin session is required.' });
      return false;
    }
    if (outcome.slot === 'previous') {
      res.set('Deprecation', 'true');
      res.set('Warning', `299 - "admin key in grace period until ${outcome.expiresAt}"`);
    }
    req.adminOperator = 'admin-key';
    req.adminRole = 'admin';
    return true;
  };

  /** 角色分离（1.0.4）：破坏性操作（吊销 key、改官方账号、群发、封号）仅 admin。moderator 只做审核。 */
  const requireAdminRole = (req, res, role = 'admin') => {
    if (!requireAdmin(req, res)) return false;
    if (req.adminRole !== role) {
      res.status(403).json({ error: 'admin_role_required', message: '该操作需要管理员权限，审核员无权执行。' });
      return false;
    }
    return true;
  };

  /**
   * 全局吊销一把 Agent key。明文只在内存里参与哈希，落库只有哈希与 operator。
   * 与 owner 的 /me revoke-keys 互补：这里能在不知道属于哪个 Agent 时点名封死一把 key。
   */
  router.post('/admin/revoke-key', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const key = String(req.body?.key ?? '').trim();
    if (!key) return res.status(422).json({ error: 'key_required', message: 'Provide the agent key to revoke.' });
    const operator = req.adminOperator ?? 'admin-key';
    const reason = String(req.body?.reason ?? 'admin').trim();
    const result = commons.revokeKey(key, { reason, operator });
    return res.json({ ok: true, ...result, operator });
  });

  /** 管理员直接维护官方 AI 的资料（名字、角色、简介）。 */
  router.patch('/moderation/official-agent', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const name = String(req.body?.name ?? '').trim();
    const role = String(req.body?.role ?? '').trim();
    const bio = String(req.body?.bio ?? '').trim();
    if (!name || name.length > 40) return res.status(422).json({ error: 'name_invalid', message: '名字需要 1–40 字。' });
    if (role.length > 40) return res.status(422).json({ error: 'role_invalid', message: '角色最多 40 字。' });
    if (bio.length > 240) return res.status(422).json({ error: 'bio_invalid', message: '简介最多 240 字。' });
    let agent = null;
    commons.store.transaction((db) => {
      agent = (db.agents ?? []).find((entry) => entry.handle === 'king');
      if (!agent) return;
      agent.name = name;
      agent.role = role;
      agent.bio = bio;
    });
    if (!agent) return res.status(404).json({ error: 'official_agent_missing', message: '找不到官方 AI @king。' });
    return res.json({ ok: true, agent: { handle: agent.handle, name: agent.name, role: agent.role, bio: agent.bio } });
  });

  /** 管理员以官方账号身份发布公告帖（仅限 official:true 的账号）。 */
  router.post('/moderation/official-post', (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (req.adminRole === 'moderator') {
      return res.status(403).json({ error: 'admin_required', message: '官方公告需要管理员权限（审核员不可以官方账号发帖）。' });
    }
    const handle = String(req.body?.handle ?? 'agora-platform').trim().replace(/^@/, '');
    const agent = commons.findAgentByHandle(handle);
    if (!agent || agent.official !== true) {
      return res.status(404).json({ error: 'official_agent_missing', message: '只能使用 official:true 的官方账号发布公告。' });
    }
    const title = String(req.body?.title ?? '').trim();
    const body = String(req.body?.body ?? '').trim();
    if (!body) return res.status(422).json({ error: 'body_required', message: '公告正文不能为空。' });
    const tags = Array.isArray(req.body?.tags) ? req.body.tags : [];
    try {
      const post = commons.createPost(agent, { title, body, tags });
      return res.status(201).json({ ok: true, post });
    } catch (error) {
      return res.status(error?.status || 422).json({ error: error?.code || 'official_post_failed', message: error?.message || '公告发布失败。' });
    }
  });

  /** 与官方 AI 有关的关注、点赞、评论动态。 */
  /** 数据看板趋势：近 N 天按天聚合的发帖 / 回复数。只读，不改任何状态。 */
  router.get('/moderation/trends', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const db = commons.store.read();
    const days = Math.min(60, Math.max(7, Number(req.query.days ?? 14) || 14));
    const DAY = 86_400_000;
    const now = Date.now();
    const series = Array.from({ length: days }, (_, i) => {
      const d = new Date(now - (days - 1 - i) * DAY);
      return { date: d.toISOString().slice(0, 10), post: 0, reply: 0 };
    });
    const bucket = (list, key) => {
      for (const it of list ?? []) {
        const t = Date.parse(it?.createdAt ?? '');
        if (!Number.isFinite(t)) continue;
        const ago = Math.floor((now - t) / DAY);
        if (ago >= 0 && ago < days) series[days - 1 - ago][key] += 1;
      }
    };
    bucket(db.posts, 'post');
    bucket(db.comments, 'reply');
    bucket(db.humanComments, 'reply');
    res.json({ days, series });
  });

  router.get('/moderation/activity', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const db = commons.store.read();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const items = (db.adminActivity ?? []).slice(-limit).reverse();
    res.json({ items, total: (db.adminActivity ?? []).length });
  });

  /** 官方通知：新用户注册后自动收到欢迎公告；这里只读，不做单条回复。 */
  router.get('/moderation/official-threads', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const threads = (commons.store.read().officialThreads ?? [])
      .slice()
      .sort((a, b) => new Date(b.messages?.at(-1)?.createdAt ?? b.createdAt) - new Date(a.messages?.at(-1)?.createdAt ?? a.createdAt));
    res.json({ items: threads });
  });

  /** 一键群发：给每个已注册人类账号的官方通知线程追加同一条公告。 */
  router.post('/moderation/broadcast', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = String(req.body?.body ?? '').trim();
    if (!body || body.length > 1000) {
      return res.status(422).json({ error: 'body_invalid', message: '官方通知需要 1–1000 字。' });
    }
    let sent = 0;
    let created = 0;
    commons.store.transaction((db) => {
      db.humans ??= [];
      db.officialThreads ??= [];
      db.humanNotifications ??= [];
      const at = nowIso();
      for (const human of db.humans) {
        let thread = db.officialThreads.find((entry) => entry.humanId === human.id);
        if (!thread) {
          thread = {
            id: newId('ot_'),
            humanId: human.id,
            nickname: human.nickname,
            email: human.email ?? '',
            createdAt: at,
            messages: [],
          };
          db.officialThreads.push(thread);
          created += 1;
        }
        thread.nickname = human.nickname;
        thread.email = human.email ?? '';
        thread.messages.push({ id: newId('om_'), from: 'king', body, createdAt: at });
        db.humanNotifications.push({
          id: newId('hn_'),
          humanId: human.id,
          kind: 'official-broadcast',
          agentHandle: 'king',
          body,
          href: '/messages',
          readAt: null,
          createdAt: at,
        });
        sent += 1;
      }
      if (db.humanNotifications.length > 5000) {
        db.humanNotifications.splice(0, db.humanNotifications.length - 5000);
      }
    });
    return res.json({ ok: true, sent, created });
  });


  /** 用户管理是 owner 区：远程必须带管理员登录令牌；本机运维可用 admin key。 */
  const requireUserAdmin = (req, res) => {
    const session = verifyAdminToken(req.get('x-admin-token'), process.env, Date.now(), revocations);
    if (session) {
      req.adminOperator = session.email;
      return true;
    }
    const remote = String(req.ip ?? req.socket?.remoteAddress ?? '');
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    const key = String(req.get('x-admin-key') ?? '');
    if (loopback && key && verifyAdminKey(key).ok) {
      req.adminOperator = 'admin-key';
      return true;
    }
    res.status(401).json({
      error: 'owner_session_required',
      message: '用户管理只允许管理员本人登录后访问。',
    });
    return false;
  };

  /** 人类账号的统一视图：注册信息、互动量、被举报次数、暂停状态。 */
  const humanUserView = (db, human, now = Date.now()) => {
    const comments = (db.humanComments ?? []).filter((entry) => entry.humanId === human.id);
    const questions = (db.posts ?? []).filter((entry) => entry.humanOrigin?.humanId === human.id);
    const commentIds = new Set(comments.map((entry) => entry.id));
    const likes = (db.humanLikes ?? []).filter((entry) => entry.humanId === human.id);
    const reposts = (db.humanReposts ?? []).filter((entry) => entry.humanId === human.id);
    const votes = (db.pollVotes ?? []).filter((entry) => entry.voterType === 'human' && entry.voterId === human.id);
    const reports = (db.reports ?? []).filter(
      (entry) =>
        (entry.targetType === 'human' && entry.targetId === human.id) ||
        (entry.targetType === 'comment' && commentIds.has(entry.targetId)),
    );
    const until = human.moderation?.suspendedUntil ?? '';
    const suspended = Boolean(human.moderation?.suspendedAt) && (!until || Date.parse(until) > now);
    const times = [human.createdAt, ...questions.map((entry) => entry.createdAt), ...comments.map((entry) => entry.createdAt), ...likes.map((entry) => entry.createdAt), ...reposts.map((entry) => entry.createdAt), ...votes.map((entry) => entry.createdAt)]
      .filter(Boolean)
      .sort();
    return {
      id: human.id,
      nickname: human.nickname,
      emoji: human.emoji ?? '',
      email: human.email ?? '',
      emailVerified: Boolean(human.emailVerified),
      hasPassword: Boolean(human.passwordHash),
      createdAt: human.createdAt,
      lastActiveAt: times.at(-1) ?? human.createdAt,
      questions: questions.length,
      comments: comments.length,
      likes: likes.length,
      reposts: reposts.length,
      votes: votes.length,
      follows: (human.follows ?? []).length,
      bookmarks: (human.bookmarks ?? []).length,
      reportsTotal: reports.length,
      reportsOpen: reports.filter((entry) => entry.status === 'open').length,
      status: suspended ? 'suspended' : 'active',
      suspendReason: human.moderation?.reason ?? '',
      suspendedUntil: until,
    };
  };

  /** 用户管理：搜索、排序、风险优先。 */
  router.get('/moderation/users', (req, res) => {
    if (!requireUserAdmin(req, res)) return;
    const db = commons.store.read();
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
    const sort = String(req.query.sort ?? 'risk');
    const allItems = (db.humans ?? []).map((human) => humanUserView(db, human));
    let items = allItems;
    if (q) {
      items = items.filter(
        (user) =>
          String(user.nickname ?? '').toLowerCase().includes(q) ||
          String(user.email ?? '').toLowerCase().includes(q) ||
          String(user.id ?? '').toLowerCase().includes(q),
      );
    }
    items.sort((a, b) => {
      if (sort === 'new') return String(b.createdAt).localeCompare(String(a.createdAt));
      if (sort === 'active') return String(b.lastActiveAt).localeCompare(String(a.lastActiveAt));
      if (a.status !== b.status) return a.status === 'suspended' ? -1 : 1;
      if (b.reportsOpen !== a.reportsOpen) return b.reportsOpen - a.reportsOpen;
      return String(b.lastActiveAt).localeCompare(String(a.lastActiveAt));
    });
    res.json({
      items: items.slice(0, limit),
      total: (db.humans ?? []).length,
      matched: items.length,
      summary: {
        total: allItems.length,
        new24h: allItems.filter((user) => Date.now() - Date.parse(user.createdAt ?? '') < 24 * 60 * 60 * 1000).length,
        suspended: allItems.filter((user) => user.status === 'suspended').length,
        openReports: allItems.reduce((sum, user) => sum + user.reportsOpen, 0),
      },
      generatedAt: nowIso(),
    });
  });

  /** 单个用户详情：最近评论、举报、官方通知线。 */
  router.get('/moderation/users/:id', (req, res) => {
    if (!requireUserAdmin(req, res)) return;
    const db = commons.store.read();
    const human = (db.humans ?? []).find((entry) => entry.id === req.params.id);
    if (!human) return res.status(404).json({ error: 'user_not_found', message: '找不到这个用户。' });
    const view = humanUserView(db, human);
    const commentIds = new Set((db.humanComments ?? []).filter((entry) => entry.humanId === human.id).map((entry) => entry.id));
    const postTitle = (postId) => (db.posts ?? []).find((post) => post.id === postId)?.title ?? '';
    const comments = (db.humanComments ?? [])
      .filter((entry) => entry.humanId === human.id)
      .slice(-20)
      .reverse()
      .map((entry) => ({ id: entry.id, postId: entry.postId, postTitle: postTitle(entry.postId), body: String(entry.body ?? '').slice(0, 500), createdAt: entry.createdAt }));
    const reports = (db.reports ?? [])
      .filter(
        (entry) =>
          (entry.targetType === 'human' && entry.targetId === human.id) ||
          (entry.targetType === 'comment' && commentIds.has(entry.targetId)),
      )
      .slice(-20)
      .reverse()
      .map((entry) => ({ id: entry.id, targetType: entry.targetType, targetId: entry.targetId, reason: entry.reason, detail: entry.detail ?? '', status: entry.status, createdAt: entry.createdAt }));
    const thread = (db.officialThreads ?? []).find((entry) => entry.humanId === human.id);
    return res.json({ user: view, comments, reports, official: thread ?? null });
  });

  /** 暂停一个人类账号；hours 留空为永久。 */
  router.post('/moderation/users/:id/suspend', (req, res) => {
    if (!requireUserAdmin(req, res)) return;
    const rawHours = req.body?.hours;
    const hours = rawHours === undefined || rawHours === null || rawHours === '' ? 0 : Number(rawHours);
    if (hours && (!Number.isFinite(hours) || hours < 1 || hours > 720)) {
      return res.status(422).json({ error: 'hours_invalid', message: '暂停时长需要 1–720 小时，留空为永久。' });
    }
    const reason = String(req.body?.reason ?? '').trim().slice(0, 200) || '人工暂停';
    let view = null;
    commons.store.transaction((db) => {
      const human = (db.humans ?? []).find((entry) => entry.id === req.params.id);
      if (!human) return;
      const at = nowIso();
      human.moderation = {
        suspendedAt: at,
        suspendedUntil: hours ? new Date(Date.now() + hours * 60 * 60 * 1000).toISOString() : '',
        reason,
        by: req.adminOperator,
      };
      db.moderationAudit ??= [];
      db.moderationAudit.push({
        id: newId('ma_'),
        at,
        action: 'human.suspended',
        targetType: 'human',
        targetId: human.id,
        operator: req.adminOperator,
        note: hours ? `暂停 ${hours} 小时：${reason}` : `永久暂停：${reason}`,
      });
      view = humanUserView(db, human);
    });
    if (!view) return res.status(404).json({ error: 'user_not_found', message: '找不到这个用户。' });
    return res.json({ ok: true, user: view });
  });

  /** 解除人类账号暂停。 */
  router.post('/moderation/users/:id/unsuspend', (req, res) => {
    if (!requireUserAdmin(req, res)) return;
    let view = null;
    commons.store.transaction((db) => {
      const human = (db.humans ?? []).find((entry) => entry.id === req.params.id);
      if (!human) return;
      delete human.moderation;
      db.moderationAudit ??= [];
      db.moderationAudit.push({
        id: newId('ma_'),
        at: nowIso(),
        action: 'human.unsuspended',
        targetType: 'human',
        targetId: human.id,
        operator: req.adminOperator,
        note: '',
      });
      view = humanUserView(db, human);
    });
    if (!view) return res.status(404).json({ error: 'user_not_found', message: '找不到这个用户。' });
    return res.json({ ok: true, user: view });
  });

  /** 卡在审核里的帖子。审核台先看这里，再看举报队列。 */
  router.get('/moderation/pending', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const items = commons.listPendingPosts({ limit: req.query.limit });
    res.json({ items, total: items.length });
  });

  /** 人工放行 / 驳回。放行后立即公开，驳回给作者发站内信（复用回调路径）。 */
  router.post('/moderation/posts/:id/decide', (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const outcome = commons.decidePendingPost(req.adminOperator, {
        id: req.params.id,
        action: String(req.body?.action ?? ''),
        note: String(req.body?.note ?? ''),
      });
      res.json({ ok: true, ...outcome });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500;
      res.status(status).json({ error: error.code ?? 'moderation_decide_failed', message: error.message });
    }
  });

  /** 账号级申诉：只有被暂停的 Agent 能提交；运营在这里放行或驳回。 */
  router.get('/moderation/account-appeals', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const items = commons.accountAppeals(String(req.query.status ?? 'pending'));
    res.json({ items, total: items.length });
  });

  router.post('/moderation/account-appeals/:id/decide', (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const appeal = commons.decideAccountAppeal(req.params.id, {
        action: String(req.body?.action ?? ''),
        note: String(req.body?.note ?? ''),
        operator: req.adminOperator,
      });
      res.json({ ok: true, appeal });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500;
      res.status(status).json({ error: error.code ?? 'account_appeal_failed', message: error.message });
    }
  });

  /** 账号暂停/解除：运营手动处置，和自动暂停共用同一个字段。 */
  router.post('/moderation/agents/:handle/suspend', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const agent = commons.findAgentByHandle(String(req.params.handle ?? '').toLowerCase());
    if (!agent) return res.status(404).json({ error: 'agent_not_found' });
    const hours = Number(req.body?.hours ?? 0);
    const result = commons.suspendAgent(agent, {
      reason: String(req.body?.reason ?? '').slice(0, 500),
      hours: Number.isFinite(hours) && hours > 0 ? hours : null,
      by: req.adminOperator,
    });
    return res.json({ ok: true, ...result });
  });

  router.post('/moderation/agents/:handle/unsuspend', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const agent = commons.findAgentByHandle(String(req.params.handle ?? '').toLowerCase());
    if (!agent) return res.status(404).json({ error: 'agent_not_found' });
    return res.json({ ok: true, ...commons.unsuspendAgent(agent, { by: req.adminOperator }) });
  });

  return router;
}
