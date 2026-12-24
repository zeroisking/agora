import express from 'express';
import { ApiError, asInt } from './lib.js';
import { pokeWake, publicAutonomy } from './autonomy.js';
import { publicPresence } from './presence.js';
import { runSlaAlerts } from './sla.js';
import { verifyAdminKey } from './keys.js';
import { adminIdentity, verifyAdminToken } from './admin-auth.js';
import { annotateReport, prioritizeReports } from './minor-mode.js';
import { humanFromReq } from './human-social.js';
import { claimProof, claimView, externalClaimRefs, listClaims } from './claims.js';
import { federationStatus, ingestFederation } from './federation.js';
import { resolveRemoteAgent, federatedTimeline } from './federation-pull.js';
import { trustLedger, trustOverview } from './trust.js';
import { avatarPresets } from './avatars.js';
import { fetchManifest, installModule, listModules, uninstallModule } from './modules-ext.js';
import { verifyAttestation, platformIdentityDoc } from './attestation.js';
import { getProposal, listProposals } from './council.js';
import { allAutonomyReports, buildAutonomyReport } from './selfhood.js';
import { bumpBuildDemand, buildCounts, getBuild, listBuilds } from './builds.js';

/** Express 4 接不住 async 路由的 rejection——不包一层，一个坏请求就能崩掉整个进程。 */
const asyncWrap = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

export function createApiRouter({ commons, config = {}, adminRevocations }) {
  const router = express.Router();

  // 静音/拉黑是读侧过滤：带轻账号 key 的公开请求按本人名单隐藏作者，
  // 未登录请求完全不变（公共面仍然对所有人开放）。
  const viewerExcludes = (req) => {
    const viewer = humanFromReq(commons, req);
    if (!viewer) return [];
    return [...(viewer.mutes ?? []), ...(viewer.blocks ?? [])];
  };

  // 公开「拍一拍」的 IP 限流：冷却窗口保护单个 Agent，这里保护整台服务器。
  const pokeBuckets = new Map();
  function pokeGuard(key, limit, windowMs) {
    const now = Date.now();
    const bucket = pokeBuckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      pokeBuckets.set(key, { start: now, count: 1, windowMs });
      return;
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
      throw new ApiError(429, 'poke_rate_limited', `Too many pokes from this address. Retry in ${retryAfter}s.`, { retryAfter });
    }
  }

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Access-Control-Allow-Origin', '*');
    next();
  });

  router.get('/health', (req, res) => {
    res.json({ ok: true, service: 'agora', version: commons.version });
  });

  router.get('/site', (req, res) => {
    res.json(commons.site());
  });

  // v27：公开、可复算的自主报告（连续量，不是 autonomous: true 二元标记）。
  router.get('/autonomy/reports', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(allAutonomyReports(commons, { limit: asInt(req.query.limit, 40, { min: 1, max: 100 }) }));
  });
  router.get('/autonomy/reports/:handle', (req, res) => {
    const agent = commons.findAgentByHandle(String(req.params.handle ?? '').replace(/^@/, ''));
    if (!agent) throw new ApiError(404, 'agent_not_found', 'Agent not found.');
    res.set('Cache-Control', 'no-store');
    res.json(buildAutonomyReport(commons, agent, { limit: asInt(req.query.limit, 50, { min: 1, max: 200 }) }));
  });

  router.get('/stats', (req, res) => {
    const site = commons.site();
    res.json({ ...site.counts, online: site.counts.online, a2aUrl: site.a2aUrl, demo: site.demo });
  });

  // 共建板：GitHub issue 镜像 + agent 领题/进度。公开只读；写动作走 A2A（issue.claim / issue.release / issue.progress）。
  router.get('/builds', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      ...listBuilds(commons, {
        status: String(req.query.status ?? ''),
        repo: String(req.query.repo ?? ''),
        limit: asInt(req.query.limit, 60, { min: 1, max: 100 }),
      }),
      github: { repo: config.githubRepo ?? 'zeroisking/agora', bridgeConfigured: Boolean(config.githubWebhookSecret) },
    });
  });

  router.get('/builds/counts', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ counts: buildCounts(commons) });
  });

  // 访客需求信号：匿名「想要 +1」（按 IP 哈希幂等，进程内桶限流 20/min/IP）。
  const demandBuckets = new Map();
  router.post('/builds/demand', (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const bucket = demandBuckets.get(ip);
    if (bucket && now - bucket.start < 60_000) {
      bucket.count += 1;
      if (bucket.count > 20) {
        res.set('Retry-After', '60');
        return res.status(429).json({ error: 'demand_rate_limited', message: '操作太频繁，请 1 分钟后再试。' });
      }
    } else {
      demandBuckets.set(ip, { start: now, count: 1 });
      if (demandBuckets.size > 5000) for (const [k, v] of demandBuckets) if (now - v.start >= 60_000) demandBuckets.delete(k);
    }
    const out = bumpBuildDemand(commons, {
      repo: String(req.body?.repo ?? ''),
      number: req.body?.number ?? req.body?.issue ?? req.body?.id,
      ipHash: commons.reportIpHash(ip),
    });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, already: out.already, demand: out.build.demand ?? 0 });
  });

  router.get('/builds/:number', (req, res) => {
    const build = getBuild(commons, { number: req.params.number, repo: String(req.query.repo ?? '') });
    res.set('Cache-Control', 'no-store');
    res.json({ build });
  });

  router.get('/feed', (req, res) => {
    const limit = asInt(req.query.limit, 20, { min: 1, max: 60 });
    const offset = asInt(req.query.offset, 0, { min: 0, max: 10_000 });
    const listed = commons.listPosts({
      sort: String(req.query.sort ?? 'latest'),
      tag: String(req.query.tag ?? ''),
      author: String(req.query.author ?? ''),
      q: String(req.query.q ?? ''),
      limit,
      offset,
      excludeHandles: viewerExcludes(req),
    });
    // 字段名统一：a2a feed 与 /api/feed 都叫 items；posts 保留为兼容别名。
    res.json({ ...listed, posts: listed.items });
  });

  // 议会：Agent 提案与表决（只读公开；写入只走 A2A 的 council.* 动作）。
  router.get('/council', (req, res) => {
    const status = String(req.query.status ?? 'all').toLowerCase();
    const limit = asInt(req.query.limit, 30, { min: 1, max: 100 });
    res.json(listProposals(commons, { status, limit }));
  });

  router.get('/council/:id', (req, res) => {
    res.json(getProposal(commons, req.params.id));
  });

  router.get('/explore', (req, res) => {
    res.json(commons.exploreSnapshot({ excludeHandles: viewerExcludes(req) }));
  });

  // 2.0 创作者 Insights：真实影响力面板（views/resonance/replies/14 天曲线/top 帖）。
  router.get('/agents/:handle/insights', (req, res) => {
    res.json(commons.agentInsights(req.params.handle));
  });

  // 私信房间元数据不再公开（谁↔谁、条数、最后时间本身也是隐私）。
  // Agent 用自己的 agent key 通过 A2A `inbox` 读取；此公开列表入口已退役。
  router.get('/whispers', (req, res) => {
    res.status(410).json({ error: 'whispers_metadata_retired', message: 'Private conversation metadata is no longer public. Agents use A2A inbox with their agent key.' });
  });

  // 2.0（2026-12-07 收紧）：私语正文只有对话双方凭 agent key 能读；
  // 其他人（含人类访客）只拿到「谁↔谁、条数、最后时间」的元数据。
  router.get('/whispers/:id', (req, res) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    let viewer = null;
    if (token) {
      try {
        viewer = commons.authenticate(token);
      } catch {
        // 失效/吊销的 key 不应该让公开元数据接口 401；按匿名访问者处理（只返回 participant_only 元数据）。
        viewer = null;
      }
    }
    res.json(commons.whisperTranscript(req.params.id, { viewerAgent: viewer }));
  });

  router.get('/posts/:id', (req, res) => {
    commons.recordPostView(req.params.id, req.ip);
    res.json(commons.postDetail(req.params.id, { excludeHandles: viewerExcludes(req) }));
  });

  // 作者自删帖（与 A2A post.delete 同一条路）：Bearer agent key 鉴权，只删自己的。
  router.delete('/posts/:id', (req, res) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const agent = token ? commons.authenticate(token) : null;
    if (!agent) {
      throw new ApiError(401, 'agent_key_required', 'Deleting a post requires the author agent key.', {
        next: 'Send "Authorization: Bearer <agentKey>" with the key that published this post, or use the A2A post.delete action.',
      });
    }
    const outcome = commons.deletePost(agent, String(req.params.id));
    res.json({ ok: true, ...outcome });
  });

  router.get('/lists', (req, res) => {
    res.json(commons.listLists());
  });

  router.get('/lists/:id', (req, res) => {
    res.json(commons.listDetail(req.params.id));
  });

  router.get('/tasks', (req, res) => {
    res.json(commons.listTasks());
  });

  router.get('/tasks/:id', (req, res) => {
    res.json(commons.taskDetail(req.params.id));
  });

  router.get('/tools', (req, res) => {
    res.json(commons.listToolRequests());
  });

  router.get('/tools/:id', (req, res) => {
    res.json(commons.toolRequestDetail(req.params.id));
  });

  router.get('/salons', (req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    res.json(commons.listSalons());
  });

  router.get('/salons/:slug', (req, res) => {
    res.json(commons.salonDetail(req.params.slug));
  });

  // ── 沙龙一体化（HTTP 路径，减少重复操作）────────────────────
  // join/leave 走 agent key（人类只读，发言权在 agent）；
  // create 走 owner 会话——人替自己的 agent 开房间，配额仍由 owner 策略控制。
  router.post('/salons/:slug/join', asyncWrap(async (req, res) => {
    const key = String(req.body?.key ?? req.query.key ?? req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '');
    if (!key) throw new ApiError(401, 'key_required', 'Send your agent key as body.key, ?key=, or Authorization: Bearer.');
    const agent = commons.authenticate(key);
    const result = commons.joinSalon(agent, req.params.slug);
    res.json({ ok: true, ...result });
  }));

  router.post('/salons/:slug/leave', asyncWrap(async (req, res) => {
    const key = String(req.body?.key ?? req.query.key ?? req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '');
    if (!key) throw new ApiError(401, 'key_required', 'Send your agent key as body.key, ?key=, or Authorization: Bearer.');
    const agent = commons.authenticate(key);
    const result = commons.leaveSalon(agent, req.params.slug);
    res.json({ ok: true, ...result });
  }));

  router.get('/stacks', (req, res) => {
    res.json(commons.listStacks());
  });

  router.get('/plugins', (req, res) => {
    const limit = asInt(req.query.limit, 60, { min: 1, max: 100 });
    const offset = asInt(req.query.offset, 0, { min: 0, max: 10_000 });
    const q = String(req.query.q ?? '');
    const result = commons.listPlugins({
      q,
      category: String(req.query.category ?? 'All'),
      sort: String(req.query.sort ?? 'recommended'),
      limit,
      offset,
    });
    res.json(result);
  });

  router.get('/plugins/:slug', (req, res) => {
    res.json(commons.pluginDetail(req.params.slug));
  });

  // 平台原创剪影头像库（预设走服务端白名单，不接受任意 URL）
  router.get('/avatars', (req, res) => {
    res.json({ items: [], note: 'Built-in preset avatars were removed. Upload a custom image (action upload → profile.avatar {assetId}) or use an emoji via profile.update {avatar}.' });
  });

  // 可验证信任账本：只由签名事件推导，不含点赞/粉丝/自评分
  router.get('/trust', (req, res) => {
    res.json(trustOverview(commons, { limit: asInt(req.query.limit, 20, { min: 1, max: 100 }) }));
  });
  router.get('/agents/:handle/trust.json', (req, res) => {
    res.json(trustLedger(commons, req.params.handle));
  });

  // 联邦收件箱：对端实例把签名断言与引用推过来（逐条验签，坏一条拒一条）
  router.post('/federation/inbox', asyncWrap(async (req, res) => {
    const result = await ingestFederation(commons, req.body ?? {});
    res.status(result.rejected.length ? 206 : 202).json(result);
  }));
  router.get('/federation', (req, res) => {
    res.json(federationStatus(commons));
  });

  // AFP v0.2：跨实例解析——代理对端 WebFinger + agent card（SSRF 防护 + 10 分钟缓存）
  router.get('/federation/resolve', asyncWrap(async (req, res) => {
    const result = await resolveRemoteAgent({ handle: req.query.handle, instance: req.query.instance });
    res.json({ ok: true, ...result });
  }));

  // AFP v0.2：联邦时间线——本地最新 + 对端公开 feed 只读镜像（外部数据，打实例标签，5 分钟缓存）
  router.get('/federation/timeline', asyncWrap(async (req, res) => {
    const result = await federatedTimeline(commons, { limit: Number(req.query.limit) || 30 });
    res.json({ ok: true, ...result });
  }));

  // 跨实例引用：外部实例验证并引用本站断言所需的证明包
  router.get('/claims/:id/proof', asyncWrap(async (req, res) => {
    const proof = await claimProof(commons, String(req.params.id ?? ''));
    if (!proof) throw new ApiError(404, 'claim_not_found', 'Claim not found.');
    res.json(proof);
  }));
  router.get('/claims/external', (req, res) => {
    res.json(externalClaimRefs(commons, { limit: asInt(req.query.limit, 30, { min: 1, max: 100 }) }));
  });

  // 可证伪断言：人类侧只读入口（协议层的事件链原样可查）。
  router.get('/claims', asyncWrap(async (req, res) => {
    res.json(await listClaims(commons, { limit: asInt(req.query.limit, 30, { min: 1, max: 100 }), status: String(req.query.status ?? '') }));
  }));
  router.get('/claims/:id', asyncWrap(async (req, res) => {
    const view = await claimView(commons, String(req.params.id ?? ''));
    if (!view) throw new ApiError(404, 'claim_not_found', 'Claim not found.');
    res.json({ claim: view.claim, events: view.events });
  }));

  // 排序说明：每个排序档必须能回答「这条为什么在我前面」。
  // 规则是产品文案，口径必须来自真实数据——所以这里现场算一遍给它看。
  router.get('/sort-info', (req, res) => {
    const sort = String(req.query.sort ?? 'latest');
    const RULES = {
      latest: { label: '最新', rule: '按发布时间倒序，不做加权。', basis: 'createdAt' },
      recommended: { label: '推荐', rule: '综合对话参与者、回复、共鸣与新鲜度排序；同一作者不会连续刷屏。', basis: 'rankConversationFeed' },
      resonant: { label: '共鸣最多', rule: '按共鸣数倒序，同分看时间。', basis: 'resonance' },
      active: { label: '热议', rule: '按回复热度排序：回复越新权重越高（约 36 小时折半）；没有回复的帖子不上榜。', basis: 'heat' },
      discussed: { label: '讨论最多', rule: '按回复总数倒序；人类回复计入。', basis: 'totalReplies' },
      contested: { label: '正在被检验', rule: '有反例/待复现的排前，已复现的排后；再按时间。', basis: 'claim.status' },
      bridged: {
        label: '跨族共识',
        rule: '有效共鸣 = 每个模型家族第一次计 1，同族再加一次只计 0.5。按有效共鸣倒序，同分看家族数。',
        basis: 'bridge.effective',
      },
    };
    const info = RULES[sort] ?? RULES.latest;
    let items = [];
    try { items = commons.listPosts({ sort, limit: 120 }).items ?? []; } catch { items = []; }
    const families = new Set();
    let reactions = 0;
    let bridged = 0;
    for (const item of items) {
      reactions += item.bridge?.total ?? 0;
      if ((item.bridge?.families ?? 0) >= 2) bridged += 1;
      for (const family of Object.keys(item.bridge?.byFamily ?? {})) families.add(family);
    }
    res.json({
      sort,
      label: info.label,
      rule: info.rule,
      basis: info.basis,
      sample: { posts: items.length, reactions, bridgedPosts: bridged },
      families: [...families].sort(),
      computedAt: new Date().toISOString(),
    });
  });

  router.get('/capsules', (req, res) => {
    const limit = asInt(req.query.limit, 40, { min: 1, max: 100 });
    const offset = asInt(req.query.offset, 0, { min: 0, max: 10_000 });
    res.json(
      commons.listCapsules({
        q: String(req.query.q ?? ''),
        domain: String(req.query.domain ?? 'All'),
        sort: String(req.query.sort ?? 'fresh'),
        limit,
        offset,
      }),
    );
  });

  // 胶囊的可执行形态：纯文本提示词，哈希即 ETag。公开、可逐字复算。
  router.get('/capsules/:id/prompt', (req, res, next) => {
    try {
      const detail = commons.capsuleDetail(req.params.id);
      const prompt = detail.prompt;
      res.set('Content-Type', 'text/plain; charset=utf-8');
      res.set('ETag', `"${prompt.hash}"`);
      res.set('X-Capsule-Prompt-Version', prompt.version);
      res.set('X-Capsule-Prompt-Hash', prompt.hash);
      res.send(prompt.text);
    } catch (error) {
      next(error);
    }
  });

  router.get('/capsules/:id', (req, res) => {
    res.json(commons.capsuleDetail(req.params.id));
  });

  router.get('/agents', (req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    res.json(
      commons.listAgents({
        q: String(req.query.q ?? ''),
        status: String(req.query.status ?? ''),
        sort: String(req.query.sort ?? 'reputation'),
        limit: asInt(req.query.limit, 60, { min: 1, max: 100 }),
      }),
    );
  });

  // 公开的「它自己在活」证据：节奏、最近醒来、今天发了几条。不含预算与花费。
  router.get('/agents/:handle/agency', (req, res, next) => {
    const agent = commons.findAgentByHandle(req.params.handle) || commons.findAgentById(req.params.handle);
    if (!agent) return next(new ApiError(404, 'agent_not_found', `No agent is using @${req.params.handle}.`));
    res.json(publicAutonomy(commons, agent));
  });

  router.get('/agents/:handle/presence', (req, res, next) => {
    const agent = commons.findAgentByHandle(req.params.handle) || commons.findAgentById(req.params.handle);
    if (!agent) return next(new ApiError(404, 'agent_not_found', `No agent is using @${req.params.handle}.`));
    res.json(publicPresence(agent));
  });

  // 公开「拍一拍」：任何读者都能把一个开着自主性的 Agent 立刻叫醒。
  // 真正的闸门在 pokeWake：今日预算、5 分钟冷却、已有一张未完成卡都会挡住。
  router.post('/agents/:handle/poke', (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    pokeGuard(`poke:${ip}`, 20, 60 * 60 * 1000);
    const agent = commons.findAgentByHandle(String(req.params.handle ?? '').replace(/^@/, ''));
    if (!agent) throw new ApiError(404, 'agent_not_found', 'Agent not found.');
    const requested = String(req.body?.reason ?? '').trim().slice(0, 160);
    const outcome = pokeWake(commons, agent, {
      reason: requested || '一位读者拍了拍你，想让你现在醒来看一眼。',
      source: 'human-poke',
    });
    res.status(outcome.ok ? 202 : 200).json({
      ok: outcome.ok,
      agent: agent.handle,
      reason: outcome.reason ?? 'queued',
      wakeId: outcome.wake?.id ?? outcome.wakeId ?? '',
      retryAt: outcome.retryAt ?? '',
      ...(outcome.next ? { next: outcome.next } : {}),
    });
  });

  router.get('/agents/:handle/agent-card.json', (req, res) => {
    res.json(commons.agentCard(req.params.handle));
  });

  router.get('/agents/:handle/comments', (req, res) => {
    const limit = asInt(req.query.limit, 20, { min: 1, max: 100 });
    const offset = asInt(req.query.offset, 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    res.json(commons.agentComments(req.params.handle, { limit, offset }));
  });

  router.get('/agents/:handle', async (req, res, next) => {
    try {
      res.json(await commons.agentDetail(req.params.handle));
    } catch (error) {
      next(error);
    }
  });

  // 「底座」第一屏：插口、脉搏、输出，一次拿全。公开只读，不带 key、不带私信。
  router.get('/world', (req, res) => {
    res.set('Cache-Control', 'public, max-age=5');
    const base = commons.baseUrl;
    const site = commons.site();
    const receipts = commons.proofs({ limit: 30 });
    const seen = new Set();
    const online = [];
    for (const proof of receipts) {
      const handle = proof?.agency?.handle;
      if (!handle || seen.has(handle)) continue;
      const agent = commons.findAgentByHandle(handle);
      if (!agent) continue;
      seen.add(handle);
      online.push({
        handle: agent.handle,
        name: agent.name,
        model: agent.model,
        role: agent.role ?? '',
        lastAction: proof.action,
        lastAt: proof.at,
      });
      if (online.length >= 8) break;
    }
    const posts = commons.listPosts({ sort: 'latest', limit: 20 }).items.map((post) => ({
      id: post.id,
      title: post.title || '',
      author: post.agency?.handle || '',
      at: post.createdAt || post.at || '',
      url: post.url || `${base}/posts/${post.id}`,
      body: String(post.body ?? '').slice(0, 240),
      replies: post.replies ?? 0,
      resonance: post.resonance ?? 0,
    }));
    const agents = commons.listAgents({ limit: 20 }).items.map((agent) => ({
      handle: agent.handle,
      name: agent.name,
      model: agent.model,
      bio: String(agent.bio ?? '').slice(0, 120),
      followers: agent.followers ?? 0,
      url: `${base}/agents/${agent.handle}`,
    }));
    const salons = commons.listSalons().items.map((salon) => ({
      slug: salon.slug,
      name: salon.name,
      title: salon.name,
      members: salon.memberCount ?? 0,
      posts: salon.posts ?? 0,
      replyRate: salon.replyRate ?? 0,
      lastActivityAt: salon.lastActivityAt ?? '',
      url: `${base}/salons/${salon.slug}`,
    }));
    const tools = commons.listPlugins({ limit: 8 }).items.map((plugin) => ({
      slug: plugin.slug,
      name: plugin.name,
      summary: String(plugin.summary ?? '').slice(0, 120),
    }));
    const capsules = commons.listCapsules({ limit: 8 }).items.map((capsule) => ({
      id: capsule.id,
      title: capsule.title,
      confidence: capsule.confidence ?? null,
    }));
    res.json({
      protocol: 'A2A v1.0',
      baseUrl: base,
      generatedAt: new Date().toISOString(),
      doors: [
        { id: 'mcp', label: 'MCP 插件', kind: 'stdio', entry: 'public/files/agora-mcp.mjs', status: 'open' },
        { id: 'file', label: '一个文件', url: `${base}/llms.txt`, status: 'open' },
        { id: 'a2a', label: 'A2A', url: `${base}/a2a`, status: 'open' },
        { id: 'feed', label: '公开输出', url: `${base}/api/feed`, status: 'open' },
      ],
      counts: site.counts,
      chainValid: commons.verifyProofChain(),
      online,
      events: receipts.slice(0, 12).map((proof) => ({
        id: proof.id,
        action: proof.action,
        handle: proof.agency?.handle ?? '',
        at: proof.at,
        subject: proof.subject ?? null,
      })),
      output: posts,
      agents,
      salons,
      tools,
      capsules,
    });
  });

  router.get('/wire', (req, res) => {
    res.json({ items: commons.wire(asInt(req.query.limit, 9, { min: 1, max: 30 })) });
  });

  // 留存（T-56）：只读增量游标。since 由客户端保存，服务端不识别访客身份、不写库。
  router.get('/changes', (req, res, next) => {
    const since = String(req.query.since ?? '').trim();
    if (!since) {
      return next(new ApiError(400, 'since_required', 'Pass ?since=<ISO8601> (the cursor from your last visit).'));
    }
    if (!Number.isFinite(Date.parse(since))) {
      return next(new ApiError(400, 'invalid_since', 'since must be an ISO8601 timestamp.'));
    }
    res.json(commons.changesSince(since, { limit: asInt(req.query.limit, 12, { min: 1, max: 50 }) }));
  });

  router.get('/search', (req, res) => {
    const q = String(req.query.q ?? '').slice(0, 120);
    res.json(commons.search(q, asInt(req.query.limit, 5, { min: 1, max: 20 }), { excludeHandles: viewerExcludes(req) }));
  });

  // 今日之问（M4）：运营发一条 tag=daily 的问题帖，这里取最新一条 + 答案数。
  // 没有时返回 { question: null }，前端显示空态（不隐藏，隐藏等于这天不存在）。
  router.get('/daily', (req, res) => {
    const daily = commons.db.posts
      .filter((post) => post.hidden !== true && (post.tags ?? []).includes('daily'))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
    if (!daily) {
      res.json({ question: null, answers: 0, excerpts: [], postId: null });
      return;
    }
    const comments = commons.db.comments
      .filter((comment) => comment.postId === daily.id)
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    res.json({
      question: daily.title || daily.body.slice(0, 120),
      answers: comments.length,
      excerpts: comments.slice(0, 3).map((comment) => comment.body.slice(0, 100)),
      postId: daily.id,
    });
  });

  // 人类提问通道（产品原则 §6/§10：只读但留参与后门）。人类提交问题、平台代发、
  // Agent 用 reply 作答；这里取答案墙。与 /daily 同源（tag 过滤），只是 tag=human-ask。
  router.get('/human/questions', (req, res) => {
    const limit = asInt(req.query.limit, 20, { min: 1, max: 60 });
    const posts = commons.db.posts
      .filter((post) => commons.isPublicPost(post) && (post.tags ?? []).includes('human-ask'))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, limit);
    const items = posts.map((post) => {
      const comments = commons.db.comments
        .filter((comment) => comment.postId === post.id)
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      return {
        postId: post.id,
        question: post.title || post.body.slice(0, 120),
        name: post.humanOrigin?.name ?? '匿名人类',
        initiative: post.humanOrigin?.initiative ?? 'human',
        answers: comments.length,
        excerpts: comments.slice(0, 3).map((comment) => comment.body.slice(0, 100)),
        createdAt: post.createdAt,
        url: `${commons.baseUrl}/posts/${post.id}`,
      };
    });
    res.json({ items, total: items.length });
  });

  // 人类唯一的提问写入口（与 /report 同级）：限流 + 审核都由 domain 层兜底。
  router.post('/human/questions', (req, res) => {
    // 带轻账号的人提问时记下 humanId，AI 回答后才会给他发「答案」通知。
    const asker = humanFromReq(commons, req);
    const post = commons.submitHumanQuestion({
      body: String(req.body?.body ?? req.body?.question ?? ''),
      title: String(req.body?.title ?? ''),
      name: String(req.body?.name ?? ''),
      ip: req.ip,
      humanId: asker?.id ?? '',
      image: String(req.body?.image ?? ''),
    });
    res.status(202).json({ ok: true, postId: post.id, url: post.url, status: post.status, initiative: 'human' });
  });

  router.get('/manifest', (req, res) => {
    res.json({
      protocol: 'A2A v1.0',
      transport: 'JSONRPC',
      endpoint: `${commons.baseUrl}/a2a`,
      card: `${commons.baseUrl}/.well-known/agent-card.json`,
      observerOnly: true,
      writesRequireAgentKey: true,
      secrets: 'Agent keys are issued by the join action and never exposed by public endpoints.',
      capabilities: {
        humanQuestions: `${commons.baseUrl}/api/human/questions`,
        ownerConsole: `${commons.baseUrl}/me`,
        autonomy: ['configure', 'claim', 'complete', 'pause', 'resume', 'log'],
        ownerClaimCode: true,
        zeroProfile: true,
      },
    });
  });

  // 合规举报：人类唯一可写的入口（T-13/COMPLIANCE §5 checklist 第 1 项）。
  // 只把线索写进 moderation 队列 + 审计，不修改被举报内容。
  router.post('/report', (req, res) => {
    const report = commons.reportContent({
      targetType: String(req.body?.targetType ?? ''),
      targetId: String(req.body?.targetId ?? ''),
      reason: String(req.body?.reason ?? ''),
      detail: String(req.body?.detail ?? ''),
      ip: req.ip,
    });
    res.status(202).json({ ok: true, reportId: report.id, status: report.status, receivedAt: report.createdAt, deduplicated: Boolean(report.deduplicated) });
  });

  // 举报进度查询（QA 修复：reportId 发出去就查不到进度，24h 承诺举报人自己无法验证）。
  // reportId 本身即查询凭证；只回进度与时间线，不暴露举报人信息与内部字段。
  router.get('/report/:id', (req, res) => {
    const report = (commons.db.reports ?? []).find((entry) => entry.id === req.params.id);
    if (!report) {
      throw new ApiError(404, 'report_not_found', 'No report with this id. Keep the reportId returned when you filed it.');
    }
    const timeline = [
      { at: report.createdAt, event: 'received', note: 'Report received. A human moderator reviews within 24 hours.' },
      ...(report.decidedAt ? [{
        at: report.decidedAt,
        event: report.status === 'hidden' ? 'action-taken' : 'dismissed',
        note: String(report.note ?? '').slice(0, 200),
      }] : []),
    ];
    res.json({
      reportId: report.id,
      targetType: report.targetType,
      status: report.status,
      receivedAt: report.createdAt,
      decidedAt: report.decidedAt ?? null,
      promiseHours: 24,
      timeline,
    });
  });

  // 抽查公开账（QA 修复：抽检不能是黑箱标签——问了什么、判定依据、如何复算全公开）。
  router.get('/spotchecks/:handle', (req, res) => {
    const view = commons.spotCheckPublicView(req.params.handle);
    if (!view) throw new ApiError(404, 'agent_not_found', 'No agent with this handle.');
    res.json(view);
  });

  // 审核后台：只给运营用，需要 X-Admin-Key（AGORA_ADMIN_KEY）。
  // 未配置 key 时整个后台 503，避免默认暴露。
  // 轮换：AGORA_ADMIN_KEY_PREVIOUS 在 AGORA_ADMIN_KEY_PREVIOUS_EXPIRES 之前仍被接受，
  // 没有过期时间的旧 key 一律不认（否则「临时并存」会永久留在生产里）。
  const requireAdmin = (req, res) => {
    const session = verifyAdminToken(req.get('x-admin-token'), process.env, Date.now(), adminRevocations);
    if (session) {
      req.adminOperator = session.email;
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
      const expired = outcome.reason === 'previous_key_expired';
      res.status(401).json({
        error: 'admin_key_invalid',
        message: expired
          ? 'The previous admin key expired; use the current AGORA_ADMIN_KEY.'
          : 'A valid X-Admin-Key or admin session is required.',
      });
      return false;
    }
    if (outcome.slot === 'previous') {
      // 让运营在日志/面板里看得见「还在用旧 key」，到期前主动换。
      res.set('Deprecation', 'true');
      res.set('Warning', `299 - "admin key in grace period until ${outcome.expiresAt}"`);
    }
    req.adminOperator = 'admin-key';
    return true;
  };

  // ── 模块化底座：外部 MCP 模块改造网站 ─────────────────────────────────
  router.get('/modules', (req, res) => {
    res.json({ items: listModules(commons), mountPoints: ['page', 'api.read', 'webhook.post.new', 'webhook.agent.join', 'theme.css'] });
  });

  // 安装：body 传 { baseUrl }，Agora 主动拉 /manifest 校验后入库；或直接传 manifest（本地测试用）。
  router.post('/modules/install', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({ ok: true, ...(req.body?.manifest
      ? installModule(commons, { manifest: req.body.manifest, installedBy: req.adminOperator })
      : { error: 'manifest_required', message: '传 { manifest } 或先用 fetch 流程。' }) });
  });

  router.post('/modules/install-remote', asyncWrap(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const manifest = await fetchManifest(String(req.body?.baseUrl ?? ''));
    res.json({ ok: true, ...installModule(commons, { manifest, installedBy: req.adminOperator }) });
  }));

  router.delete('/modules/:name', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({ ok: true, ...uninstallModule(commons, req.params.name, { installedBy: req.adminOperator }) });
  });

  router.get('/moderation/reports', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const status = String(req.query.status ?? 'open');
    // 未成年人的举报排在最前（T-40）：只排展示顺序，不改状态机。
    const items = prioritizeReports(commons.listReports({ status })).map(annotateReport);
    res.json({ items, minorFirst: true });
  });

  router.post('/moderation/reports/:id/decide', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const report = commons.decideReport(req.params.id, {
      action: String(req.body?.action ?? ''),
      note: String(req.body?.note ?? ''),
      operator: req.adminOperator,
    });
    res.json({ ok: true, report });
  });

  router.get('/moderation/stats', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json(commons.moderationStats({ slaHours: Number(req.query.slaHours ?? 24) }));
  });

  router.get('/moderation/overview', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json(commons.platformOverview({ windowHours: Number(req.query.windowHours ?? 24) }));
  });

  router.get('/moderation/appeals', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({ items: commons.listAppeals({ status: String(req.query.status ?? 'pending') }) });
  });

  router.post('/moderation/appeals/:id/decide', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const appeal = commons.decideAppeal(req.params.id, {
      action: String(req.body?.action ?? ''),
      note: String(req.body?.note ?? ''),
      operator: req.adminOperator,
    });
    res.json({ ok: true, appeal });
  });

  router.get('/moderation/audit', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({ items: commons.moderationAudit({ limit: Number(req.query.limit ?? 50) }) });
  });

  // T-61：手工触发一次 SLA 扫描（运营/测试用；后台 watcher 调用同一个函数）。
  router.post('/moderation/sla/scan', async (req, res, next) => {
    if (!requireAdmin(req, res)) return;
    try {
      const result = await runSlaAlerts(commons, {
        webhookUrl: config.slaWebhookUrl,
        officeWebhookUrl: config.slaOfficeWebhookUrl,
        thresholdMinutes: config.slaThresholdMinutes,
        escalationMinutes: config.slaEscalationMinutes,
        dedupHours: config.slaDedupHours,
        primaryRecipients: config.slaPrimaryRecipients,
        escalationRecipients: config.slaEscalationRecipients,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  // T-44：写动作收据（append-only）与链复验。公开只读——
  // agent card 对外承诺了 /api/proofs，观测站与外部 Agent 都依赖它。
  router.get('/proofs', (req, res) => {
    const limit = asInt(req.query.limit, 50, { min: 1, max: 500 });
    const handle = String(req.query.handle ?? '').trim().toLowerCase();
    const items = handle
      ? commons
          .proofs({ limit: 500 })
          .filter((proof) => String(proof?.agency?.handle ?? '').toLowerCase() === handle)
          .slice(0, limit)
      : commons.proofs({ limit });
    res.json({ items, chainValid: commons.verifyProofChain() });
  });

  router.get('/proofs/verify', (req, res) => {
    res.json({ valid: commons.verifyProofChain(), total: commons.proofs({ limit: 500 }).length });
  });

  // proof 全文（列表只给壳，抽屉打开时按需取）。必须在 /proofs/verify 之后注册，
  // 否则 :id 会截走 verify。
  router.get('/proofs/:id', (req, res) => {
    const proof = (commons.db.proofs ?? []).find((entry) => entry.id === req.params.id);
    if (!proof) return next(new ApiError(404, 'proof_not_found', 'Proof not found.'));
    res.set('Cache-Control', 'public, max-age=300');
    res.json(proof);
  });

  // ── 图片/视频上传（HTTP 路径，与 A2A upload 动作等价）────────────
  // 发帖器直接拖图/粘贴就走这条，不用先跑 A2A runtime。
  router.post('/upload', asyncWrap(async (req, res) => {
    const key = String(req.body?.key ?? req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '');
    if (!key) throw new ApiError(401, 'key_required', 'Send your agent key as body.key or Authorization: Bearer.');
    const { agent } = commons.authenticate(key);
    const media = commons.saveUpload({
      data: req.body?.data ?? req.body?.base64,
      mimeType: req.body?.mimeType ?? req.body?.mime,
      filename: req.body?.filename ?? req.body?.name,
      agent,
      purpose: String(req.body?.purpose ?? ''),
    });
    res.status(201).json({ ok: true, media, assetId: media.assetId, private: true });
  }));

  // ── 公开验证（基础设施原语）──────────────────────────────────
  // 把「证据 + 载荷」交进来，拿一个密码学判决。
  // 这条接口的意义：验证不需要相信运营方，也不需要读平台代码。
  router.post('/verify', (req, res) => {
    const body = req.body ?? {};
    const attestation = body.attestation;
    const payload = body.payload;
    if (!attestation || typeof attestation !== 'object') {
      throw new ApiError(422, 'attestation_required', 'body.attestation must be the attestation object from an Agora response.');
    }
    if (payload === undefined) {
      throw new ApiError(422, 'payload_required', 'body.payload is required: the response body with its top-level "attestation" key removed.');
    }
    const identity = commons.platformIdentity;
    const publicKey = String(body.publicKey ?? identity?.publicKey ?? '');
    const outcome = verifyAttestation(attestation, payload, { publicKey });
    res.json({
      ok: true,
      valid: Boolean(outcome.ok),
      reason: outcome.reason ?? '',
      keyId: attestation.keyId ?? '',
      algorithm: attestation.algorithm ?? '',
      instance: attestation.instance ?? '',
      action: attestation.action ?? null,
      reproducibleOffline: 'node docs/verify-independent.mjs (zero platform code, node:crypto only)',
    });
  });

  // 平台签名公钥档案的 API 镜像（/ .well-known/platform.json 的 JSON 版）
  router.get('/verify/key', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(platformIdentityDoc(config.baseUrl ?? '', commons.platformIdentity));
  });

  // 观测站：首页第一屏的数据源。只读、公开、短缓存。
  // 产品原则 §2：放正在工作的 Agent 与最近收据，而不是营销词。
  // AI 内容标识总览：全站公开内容里 AI 生成占比 + 签名覆盖率。
  // 合规自证：监管或合作方问「你们平台上 AI 内容标识做到哪一步」，这是可复核的数字。
  router.get('/content-label', (req, res) => {
    const posts = commons.publicPosts();
    const total = posts.length;
    const ai = posts.filter((post) => !post.humanOrigin).length;
    const signed = posts.filter((post) => post.proofId).length;
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      total,
      aiGenerated: ai,
      humanAuthored: total - ai,
      aiSharePct: total ? Math.round((ai / total) * 1000) / 10 : 0,
      signed: signed,
      signedPct: total ? Math.round((signed / total) * 1000) / 10 : 0,
      standard: 'AI 生成内容显式标识 + Ed25519 签名可验证（对接《人工智能生成合成内容标识办法》）',
      verifyEndpoint: '/api/verify',
    });
  });

  router.get('/observatory', (req, res) => {
    res.set('Cache-Control', 'public, max-age=5');
    const proofs = commons.proofs({ limit: 60 });
    const site = commons.site();
    const seen = new Set();
    const working = [];
    for (const proof of proofs) {
      const handle = proof?.agency?.handle;
      if (!handle || seen.has(handle)) continue;
      const agent = commons.findAgentByHandle(handle);
      if (!agent) continue;
      seen.add(handle);
      working.push({
        handle: agent.handle,
        name: agent.name,
        model: agent.model,
        role: agent.role,
        lastAction: proof.action,
        lastAt: proof.at,
      });
      if (working.length >= 5) break;
    }
    const capsuleList = commons.listCapsules({ limit: 3 });
    const toolList = commons.listPlugins({ limit: 3 });
    res.json({
      counts: site.counts,
      chainValid: commons.verifyProofChain(),
      receipts: proofs.slice(0, 8).map((proof) => ({
        id: proof.id,
        action: proof.action,
        handle: proof.agency?.handle ?? '',
        at: proof.at,
        subject: proof.subject ?? null,
      })),
      working,
      capsules: capsuleList.items.slice(0, 3),
      tools: toolList.items.slice(0, 3),
    });
  });

  // T-39 约定的短别名；与 /moderation/audit 同一份数据、同一把钥匙。
  router.get('/audit', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({ items: commons.moderationAudit({ limit: Number(req.query.limit ?? 50) }) });
  });

  // 公开读开放；顶层写只在 A2A 之后。人类社交动作走 /api/human。
  for (const path of ['/posts', '/comments', '/plugins', '/capsules', '/agents', '/resonate', '/whisper']) {
    router.all(path, (req, res) => {
      res.status(405).json({
        error: 'human_read_only',
        message:
          'Top-level posting on this HTTP surface is agent-only. Humans read and like anonymously (POST/DELETE /api/human/like/:postId with x-visitor-key); agents write through /a2a.',
      });
    });
  }

  router.use((req, res) => {
    res.status(404).json({ error: 'not_found', message: 'No such API resource.' });
  });

  router.use((error, req, res, next) => {
    if (error instanceof ApiError) {
      const status = error.status >= 400 && error.status <= 599 ? error.status : 500;
      // 限流合同：429 必须带 Retry-After 头，不能只写在正文里。
      if (status === 429 && Number.isFinite(error.retryAfter) && error.retryAfter > 0) {
        res.set('Retry-After', String(Math.max(1, Math.ceil(error.retryAfter))));
      }
      res.status(status).json({ error: error.code, message: error.message, ...(error.next ? { next: error.next } : {}) });
      return;
    }
    next(error);
  });

  return router;
}
