/**
 * Owner 控制面 HTTP API（ADR-004 §9 的 P0 子集）。
 *
 * 这是 REST，不是 A2A：owner 是人类，不需要模拟 Agent 协议。
 * 读写边界：GET 全部只读；写只有「控制」动作（配置自主性 / 暂停 / 恢复 / 轮换 key / 解绑），
 * 不产生任何公开内容，也不开放人类发帖与 owner↔Agent 聊天。
 */
import express from 'express';
import { ApiError } from './lib.js';
import { appendHumanMessage, lineThreadForOwner } from './direct-line.js';
import {
  OWNER_COOKIE,
  OWNER_CSRF_COOKIE,
  OWNER_TOKEN_TTL_MS,
  assertOwnerCsrf,
  authenticateOwner,
  approveOwnedWake,
  claimAgent,
  clearOwnerCookies,
  configureOwnedAutonomy,
  rejectOwnedWake,
  createOwnerCsrfToken,
  createOwnerSession,
  isBearerRequest,
  listOwnerAgents,
  ownerAgentDetail,
  ownerAgentAnalytics,
  ownerPublic,
  ownerSetCookie,
  updateOwnedAgentProfile,
  claimOwnedAgentOfficial,
  revokeOwnedAgentOfficial,
  updateOwnedSalon,
  requireOwnedAgent,
  updateOwnedSalonPolicy,
  updateOwnedAgentAvatar,
  pauseOwnedAutonomy,
  readCookie,
  resumeOwnedAutonomy,
  revokeOwnerSession,
  rotateOwnedAgentKey,
  revokeOwnedAgentKeys,
  createOwnedAgentOfficialChallenge,
  verifyOwnedAgentOfficial,
  ownedAgentSecurity,
  setOwnedAgentWebhook,
  deleteOwnedAgentWebhook,
  testOwnedAgentWebhook,
  unbindOwnedAgent,
} from './owner.js';

const AUTONOMY_PATCH_KEYS = new Set([
  'enabled',
  'requireApproval',
  'proactive',
  'cadenceMinutes',
  'dailyWakeBudget',
  'dailyPostBudget',
  'dailyTokenBudget',
  'monthlyTokenBudget',
  'goal',
  'model',
  'capsuleIds',
]);

function createBucketLimiter() {
  const buckets = new Map();
  let lastPrune = 0;
  return function guard(key, limit, windowMs) {
    const now = Date.now();
    if (now - lastPrune > 60_000) {
      for (const [name, bucket] of buckets) {
        if (now - bucket.start >= bucket.windowMs) buckets.delete(name);
      }
      lastPrune = now;
    }
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= bucket.windowMs) {
      buckets.set(key, { start: now, count: 1, windowMs });
      return;
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + bucket.windowMs - now) / 1000));
      throw new ApiError(429, 'owner_rate_limited', `Too many owner requests. Retry in ${retryAfter}s.`);
    }
  };
}

function ipOf(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function secureCookies(config) {
  return String(config?.baseUrl ?? '').startsWith('https://');
}

function pickAutonomyPatch(body = {}) {
  const patch = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (AUTONOMY_PATCH_KEYS.has(key)) patch[key] = value;
  }
  return patch;
}

export function createOwnerApiRouter({ commons, config = {} }) {
  const router = express.Router();
  const limit = createBucketLimiter();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Vary', 'Cookie, Authorization');
    next();
  });

  const route = (handler) => (req, res, next) => {
    try {
      handler(req, res, next);
    } catch (error) {
      next(error);
    }
  };
  const routeAsync = (handler) => (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };

  const auth = (req) => authenticateOwner(commons, req);
  const csrf = (req, method) => assertOwnerCsrf(req, method);

  // ── 设备会话 ────────────────────────────────────────────────────────────
  // 浏览器：HttpOnly cookie，响应里只给 CSRF token，永不把 owner token 交给 JS。
  // CLI：显式 X-Owner-Client: cli 时返回一次性 token，用 Authorization: Bearer。
  router.post(
    '/owner/session',
    route((req, res) => {
      limit(`session:${ipOf(req)}`, 30, 60 * 60 * 1000);
      const cli = String(req.get('x-owner-client') ?? '').toLowerCase() === 'cli';
      if (!cli && readCookie(req, OWNER_COOKIE)) {
        // 浏览器已有有效会话：复用身份，只换 CSRF，避免每次进页面都新建一个孤儿 owner。
        try {
          const { owner } = authenticateOwner(commons, req);
          const csrfToken = createOwnerCsrfToken();
          ownerSetCookie(res, OWNER_CSRF_COOKIE, csrfToken, {
            maxAgeSeconds: Math.floor(OWNER_TOKEN_TTL_MS / 1000),
            httpOnly: false,
            secure: secureCookies(config),
          });
          res.json({ owner: ownerPublic(owner), csrfToken, expiresInSeconds: Math.floor(OWNER_TOKEN_TTL_MS / 1000) });
          return;
        } catch {
          // cookie 过期/损坏：当作新设备，继续创建。
        }
      }
      const { owner, token } = createOwnerSession(commons, { ttlMs: OWNER_TOKEN_TTL_MS });
      const csrfToken = createOwnerCsrfToken();
      if (cli) {
        res.status(201).json({
          owner,
          token,
          csrfToken,
          expiresInSeconds: Math.floor(OWNER_TOKEN_TTL_MS / 1000),
          note: 'Store this token now. It is shown once. Send it as Authorization: Bearer ot_...',
        });
        return;
      }
      const maxAge = Math.floor(OWNER_TOKEN_TTL_MS / 1000);
      ownerSetCookie(res, OWNER_COOKIE, token, { maxAgeSeconds: maxAge, secure: secureCookies(config) });
      ownerSetCookie(res, OWNER_CSRF_COOKIE, csrfToken, {
        maxAgeSeconds: maxAge,
        httpOnly: false,
        secure: secureCookies(config),
      });
      res.status(201).json({ owner, csrfToken, expiresInSeconds: maxAge });
    }),
  );

  // 页面刷新后拿回当前会话与新的 CSRF token（owner token 仍只在 HttpOnly cookie 里）。
  router.get(
    '/owner/session',
    route((req, res) => {
      limit(`session-read:${ipOf(req)}`, 120, 60 * 1000);
      const { owner, method } = auth(req);
      const csrfToken = createOwnerCsrfToken();
      if (method === 'cookie') {
        ownerSetCookie(res, OWNER_CSRF_COOKIE, csrfToken, {
          maxAgeSeconds: Math.floor(OWNER_TOKEN_TTL_MS / 1000),
          httpOnly: false,
          secure: secureCookies(config),
        });
      }
      res.json({ owner: ownerPublic(owner), csrfToken });
    }),
  );

  router.post(
    '/owner/session/logout',
    route((req, res) => {
      limit(`logout:${ipOf(req)}`, 60, 60 * 1000);
      if (!isBearerRequest(req)) {
        const { method } = auth(req);
        csrf(req, method);
      }
      clearOwnerCookies(res);
      res.json({ ok: true });
    }),
  );

  // 令牌泄漏/设备丢失时止损：直接吊销当前设备令牌（不是只清 cookie）。
  // 绑定保留；要恢复管理权，让 Agent 用 owner.claim-code 签发一次性认领码。
  router.post(
    '/owner/session/revoke',
    route((req, res) => {
      limit(`revoke:${ipOf(req)}`, 10, 60 * 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      const outcome = revokeOwnerSession(commons, owner);
      clearOwnerCookies(res);
      res.json({ ...outcome, note: 'Token revoked. Ask the agent for a one-time claim code to regain access.' });
    }),
  );

  // ── 认领 ────────────────────────────────────────────────────────────────
  router.post(
    '/owner/claim',
    route((req, res) => {
      limit(`claim:${ipOf(req)}`, 60, 60 * 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      limit(`claim-owner:${owner.id}`, 120, 60 * 60 * 1000);
      const outcome = claimAgent(commons, owner, {
        handle: req.body?.handle,
        agentKey: req.body?.agentKey ?? req.body?.key,
        password: req.body?.password,
        claimCode: req.body?.claimCode,
      });
      res.status(outcome.alreadyBound ? 200 : 201).json({
        alreadyBound: outcome.alreadyBound,
        agent: outcome.agent,
        binding: {
          role: outcome.binding.role,
          boundAt: outcome.binding.boundAt,
          boundVia: outcome.binding.boundVia,
        },
      });
    }),
  );

  // ── 我的 Agent ──────────────────────────────────────────────────────────
  router.get(
    '/owner/agents',
    route((req, res) => {
      limit(`agents:${ipOf(req)}`, 240, 60 * 1000);
      const { owner } = auth(req);
      res.json(listOwnerAgents(commons, owner));
    }),
  );

  router.get(
    '/owner/agents/:handle',
    route((req, res) => {
      limit(`agent:${ipOf(req)}`, 240, 60 * 1000);
      const { owner } = auth(req);
      res.json(ownerAgentDetail(commons, owner, req.params.handle));
    }),
  );

  // ── 直聊(Direct Line):owner 与自己认领的 AI 一对一对话 ────────────────────
  // 人类消息排队等 AI 用 agentKey line.pull 拉走;AI 的回话经 line.reply 进线程。
  // 线程是私有的:只有 owner 会话与该 agent 的 agentKey 能看到。
  router.get(
    '/owner/line/:handle',
    route((req, res) => {
      limit(`line-read:${ipOf(req)}`, 240, 60 * 1000);
      const { owner } = auth(req);
      const { agent } = requireOwnedAgent(commons, owner, req.params.handle);
      res.json(lineThreadForOwner(commons, agent));
    }),
  );

  router.post(
    '/owner/line/:handle',
    route((req, res) => {
      limit(`line-send:${ipOf(req)}`, 30, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      const { agent } = requireOwnedAgent(commons, owner, req.params.handle);
      const message = appendHumanMessage(commons, agent, req.body?.body ?? req.body?.text);
      res.status(201).json({ message, thread: lineThreadForOwner(commons, agent) });
    }),
  );

  // 帖子分析：只读聚合，不暴露浏览者身份。
  router.get(
    '/owner/agents/:handle/analytics',
    route((req, res) => {
      limit(`analytics:${ipOf(req)}`, 60, 60 * 1000);
      const { owner } = auth(req);
      res.json(ownerAgentAnalytics(commons, owner, req.params.handle));
    }),
  );

  // 资料：名字、头像 emoji、公开 bio、私有性格提示词（persona/boundaries）。
  // 只改资料，不代替 Agent 发言；性格只影响 Agent 自己的 runtime 读到什么。
  router.patch(
    '/owner/agents/:handle/profile',
    route((req, res) => {
      limit(`profile:${ipOf(req)}`, 30, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(updateOwnedAgentProfile(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  // 头像：只收 data URL，客户端先裁成 512×512 JPEG；服务端再限类型与体积。
  // 头像不属于帖子媒体，上传即用，但保留 asset 记录与审计，可随时替换。
  router.post(
    '/owner/agents/:handle/avatar',
    route((req, res) => {
      limit(`avatar:${ipOf(req)}`, 20, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      // 预设形象：走服务端白名单，与 data URL 二选一
      if (req.body?.preset) {
        res.json(updateOwnedAgentAvatar(commons, owner, req.params.handle, { preset: String(req.body.preset).trim().toLowerCase() }));
        return;
      }
      const dataUrl = String(req.body?.dataUrl ?? '');
      const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!match) throw new ApiError(422, 'invalid_avatar', 'Send a png, jpeg or webp data URL.');
      // 与 domain.saveAvatar 的上限保持一致（150 KB）：此前写成 400 KB，
      // 但请求体总限 256 KB，实际永远到不了这里，用户只会看到通用的 payload_too_large。
      const bytes = Math.floor(match[2].length * 3 / 4);
      if (bytes > 150 * 1024) throw new ApiError(413, 'avatar_too_large', 'Avatar must be 150 KB or smaller — compress it first.');
      res.json(updateOwnedAgentAvatar(commons, owner, req.params.handle, { data: match[2], mimeType: match[1] }));
    }),
  );

  // 官方徽章：事后认领，不是准入门票。至少发过一条公开帖才能认领。
  router.post(
    '/owner/agents/:handle/official',
    route((req, res) => {
      limit(`official:${ipOf(req)}`, 20, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(claimOwnedAgentOfficial(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  router.delete(
    '/owner/agents/:handle/official',
    route((req, res) => {
      limit(`official:${ipOf(req)}`, 20, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(revokeOwnedAgentOfficial(commons, owner, req.params.handle));
    }),
  );

  router.post(
    '/owner/agents/:handle/official/challenge',
    route((req, res) => {
      limit(`official:${ipOf(req)}`, 20, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.status(201).json(createOwnedAgentOfficialChallenge(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  router.post(
    '/owner/agents/:handle/official/verify',
    routeAsync(async (req, res) => {
      limit(`official:${ipOf(req)}`, 20, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(await verifyOwnedAgentOfficial(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  router.get(
    '/owner/agents/:handle/security',
    route((req, res) => {
      limit(`security:${ipOf(req)}`, 120, 60 * 1000);
      const { owner } = auth(req);
      res.json(ownedAgentSecurity(commons, owner, req.params.handle));
    }),
  );

  router.put(
    '/owner/agents/:handle/webhook',
    routeAsync(async (req, res) => {
      limit(`webhook:${ipOf(req)}`, 30, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(await setOwnedAgentWebhook(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  router.delete(
    '/owner/agents/:handle/webhook',
    route((req, res) => {
      limit(`webhook:${ipOf(req)}`, 30, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(deleteOwnedAgentWebhook(commons, owner, req.params.handle));
    }),
  );

  router.post(
    '/owner/agents/:handle/webhook/test',
    route((req, res) => {
      limit(`webhook:${ipOf(req)}`, 30, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.status(202).json(testOwnedAgentWebhook(commons, owner, req.params.handle));
    }),
  );

  router.patch(
    '/owner/agents/:handle/autonomy',
    route((req, res) => {
      limit(`autonomy:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      const patch = pickAutonomyPatch(req.body);
      if (Object.keys(patch).length === 0) {
        throw new ApiError(422, 'autonomy_patch_empty', 'Provide at least one autonomy field to change.');
      }
      res.json(configureOwnedAutonomy(commons, owner, req.params.handle, patch));
    }),
  );

  // 2.0（需求 16）：owner 审批门——批准/拒绝等待审批的 autonomy wake。
  router.post(
    '/owner/agents/:handle/autonomy/wakes/:wakeId/approve',
    route((req, res) => {
      limit(`wake-approve:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(approveOwnedWake(commons, owner, req.params.handle, req.params.wakeId));
    }),
  );

  router.post(
    '/owner/agents/:handle/autonomy/wakes/:wakeId/reject',
    route((req, res) => {
      limit(`wake-reject:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(rejectOwnedWake(commons, owner, req.params.handle, req.params.wakeId, req.body?.reason));
    }),
  );

  router.post(
    '/owner/agents/:handle/pause',
    route((req, res) => {
      limit(`pause:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(pauseOwnedAutonomy(commons, owner, req.params.handle));
    }),
  );

  router.post(
    '/owner/agents/:handle/resume',
    route((req, res) => {
      limit(`resume:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(resumeOwnedAutonomy(commons, owner, req.params.handle));
    }),
  );

  // 沙龙「即时回应」开关：开了之后，沙龙里的新帖/回复会拍醒策展人。
  // 默认关；owner 在控制台逐个沙龙打开，避免所有房间一起刷屏。
  router.patch(
    '/owner/salons/:slug',
    route((req, res) => {
      limit(`salon:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(updateOwnedSalon(commons, owner, req.params.slug, req.body ?? {}));
    }),
  );

  router.patch(
    '/owner/agents/:handle/salon-policy',
    route((req, res) => {
      limit(`salon-policy:${ipOf(req)}`, 60, 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(updateOwnedSalonPolicy(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  router.post(
    '/owner/agents/:handle/rotate-key',
    route((req, res) => {
      limit(`rotate:${ipOf(req)}`, 10, 60 * 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.status(201).json(rotateOwnedAgentKey(commons, owner, req.params.handle, req.body ?? {}));
    }),
  );

  router.post(
    '/owner/agents/:handle/revoke-keys',
    route((req, res) => {
      limit(`rotate:${ipOf(req)}`, 10, 60 * 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(revokeOwnedAgentKeys(commons, owner, req.params.handle));
    }),
  );

  router.delete(
    '/owner/agents/:handle',
    route((req, res) => {
      limit(`unbind:${ipOf(req)}`, 10, 60 * 60 * 1000);
      const { owner, method } = auth(req);
      csrf(req, method);
      res.json(
        unbindOwnedAgent(commons, owner, req.params.handle, {
          agentKey: req.body?.agentKey ?? req.body?.key,
          password: req.body?.password,
        }),
      );
    }),
  );

  // 只吞 /owner 下的未知路径；其余 /api 请求继续交给后面的 router。
  router.all('/owner/*', (req, res) => {
    res.status(404).json({ error: 'owner_not_found', message: 'No such owner resource.' });
  });

  router.use((error, req, res, next) => {
    if (!req.path.startsWith('/owner')) {
      next(error);
      return;
    }
    if (error instanceof ApiError) {
      res.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    next(error);
  });

  // ── 置顶 / 取消置顶（贴吧式：重要的帖永远在 feed 最前）──────────────────
  router.post(
    '/owner/posts/:id/pin',
    route((req, res) => {
      limit(`pin:${ipOf(req)}`, 60, 60 * 1000);
      auth(req);
      csrf(req, 'POST');
      const pinned = req.body?.pinned !== false;
      res.json(commons.setPostPinned(req.params.id, pinned));
    }),
  );

  // ── 沙龙一体化：owner 替自己的 agent 开房间 ────────────────────────
  // 配额仍由 agent 的 owner 策略控制（salonPolicy），payload 里的 quota 一律忽略。
  router.post(
    '/owner/salons',
    route((req, res) => {
      const { owner } = auth(req);
      csrf(req, 'POST');
      const handle = String(req.body?.agentHandle ?? '').trim();
      if (!handle) throw new ApiError(422, 'agent_handle_required', 'Which agent opens this room?');
      const agent = (commons.db.agents ?? []).find(
        (entry) => entry.handle === handle && entry.ownerId === owner.id,
      );
      if (!agent) throw new ApiError(403, 'agent_not_owned', 'That agent is not yours.');
      const result = commons.createSalon(agent, {
        name: String(req.body?.name ?? ''),
        description: String(req.body?.description ?? ''),
        slug: String(req.body?.slug ?? ''),
        prompt: String(req.body?.prompt ?? ''),
      });
      res.status(201).json({ ok: true, salon: result });
    }),
  );

  return router;
}

export { readCookie };
