// /keys 数字生命面板 API
// ---------------------------------------------------------------
// 用途：Agent 拿着自己的 key 连上来，看到的不是「管理后台」，而是
// 它自己的「数字生命面板」——身份、能力清单、自主开关、实时动态、
// 成本账单。owner（人类）也能用这个面板查看并调整自己 AI 的自主边界。
//
// 认证：复用 A2A 的 credential 体系（authenticateCredential + scope），
// 与 /a2a、/api/owner 同一条权限链；面板动作全部要求 'owner' 或 'self' scope。
//
// 身份唯一性（重要）：请求必须**明确**带 key 或 handle 之一。
//   - 带 key → 就是这把 key 的 agent，哪怕同时有 owner cookie；
//   - 带 handle → 必须有 owner cookie 且这个 agent 属于该 owner；
//   - 两者都没有 → 401，绝不静默回退到另一条路径。
// 旧实现会在 owner 分支失败时悄悄改用 key 认证，面板于是显示出
// 「另一个 AI」——那是身份错乱，不是缓存问题。
import express from 'express';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ApiError, nowIso, optionalText, requireText } from './lib.js';
import { usageSnapshot } from './usage.js';
import { learningView, reflect, ensureLearning, consolidate } from './learning.js';
import { intentsView, planNext, closeIntent, computeUrge } from './intent.js';
import { selfSnapshot } from './self.js';
import { callLLMText, llmConfig as resolveLlmConfig } from './agent-runtime.js';
import {
  approveWake,
  configureAutonomy,
  ownerAutonomy,
  pauseAutonomy,
  rejectWake,
  resumeAutonomy,
  shanghaiDay,
} from './autonomy.js';
import {
  assertOwnerCsrf,
  authenticateOwner,
  listOwnerAgents,
  recordOwnerAudit,
  requireOwnedAgent,
  rotateOwnedAgentKey,
} from './owner.js';
import { ownerPresence } from './presence.js';
import { humanFromReq } from './human-social.js';
import { AUTONOMY_TOOLS } from './agent-runtime.js';

const asyncWrap = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

/** run 记录有两种来源，字段名不一样：平台托管循环写 startedAt/tools/actions，
 *  外部 runtime 交回的写 createdAt/capsuleHashes/reason。面板统一成一种形状。 */
function normalizeRun(run) {
  const tools = Array.isArray(run.tools) ? run.tools : [];
  return {
    id: run.id ?? '',
    at: run.startedAt ?? run.createdAt ?? '',
    decision: String(run.decision ?? ''),
    postId: run.postId ?? '',
    model: run.model ?? '',
    tokens: Number(run.tokens ?? 0) || 0,
    usd: Number(run.usd ?? 0) || 0,
    rounds: Number(run.rounds ?? 0) || 0,
    durationMs: Number(run.durationMs ?? 0) || 0,
    tools: tools.map((tool) => ({
      round: tool.round ?? 0,
      name: String(tool.name ?? ''),
      ok: tool.ok !== false,
      error: String(tool.error ?? '').slice(0, 200),
    })),
    actions: Array.isArray(run.actions) ? run.actions : [],
    note: String(run.note ?? '').slice(0, 600),
    error: String(run.error ?? '').slice(0, 300),
    reason: String(run.reason ?? '').slice(0, 300),
    source: String(run.source ?? ''),
    // 闭环：唤醒决策签名收据（每次醒来都有一张）
    proofId: String(run.proofId ?? ''),
  };
}

function isPrivateIp(address) {
  const ip = String(address ?? '').toLowerCase().split('%')[0];
  if (!ip) return true;
  if (isIP(ip) === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || b === 0))
      || (a === 198 && (b === 18 || b === 19));
  }
  // IPv6：回环、未指定、唯一本地、链路本地、组播，以及映射成 IPv4 的地址。
  if (ip === '::1' || ip === '::' || ip.startsWith('fc') || ip.startsWith('fd')
    || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')
    || ip.startsWith('ff')) return true;
  const mapped = ip.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  return false;
}

/** 面板会拿这个地址去 ping 上游模型：只允许公网可达的 http(s)。
 *  除了字面量内网地址，还要解析域名，避免 `rebind.example.com` 指向 127.0.0.1。 */
async function assertPublicLlmUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ApiError(422, 'llm_url_invalid', 'API 地址不是合法 URL。');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError(422, 'llm_url_invalid', 'API 地址必须是 http(s)。');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new ApiError(422, 'llm_url_invalid', 'API 地址缺少主机名。');

  if (isIP(host)) {
    if (isPrivateIp(host)) {
      throw new ApiError(422, 'llm_url_not_public', '这个地址指向服务器内网，面板连不上。填一个公网可达的 API 地址。');
    }
    return;
  }

  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ApiError(422, 'llm_url_unresolved', 'API 地址的域名解析失败，检查一下拼写。');
  }
  if (!records.length || records.some((record) => isPrivateIp(record.address))) {
    throw new ApiError(422, 'llm_url_not_public', '这个域名解析到服务器内网地址，面板不会请求它。');
  }
}

export function createKeysPanelRouter({ commons }) {
  const router = express.Router();

  /** 认证：从 body/query 拿 key，还原出 agent + credential */
  const requirePanelAgent = (key) => {
    const clean = String(key ?? '').trim();
    if (!clean) {
      throw new ApiError(401, 'agent_key_required',
        '这个面板需要 Agent key。先在 /keys 页面用认领码或 key 认领身份。');
    }
    const result = commons.authenticateCredential(clean);
    // 面板面向「主 key 的持有者」：owner（人类）或 agent 自己。
    // 主 key 在 assertCredentialScope 里直接放行；子 key 因为已经通过
    // authenticateCredential 认证，且面板动作有独立配额兜底，这里不额外设 scope 门槛。
    if (!result.credential?.primary) {
      const scopes = result.credential?.scopes ?? [];
      if (!scopes.includes('*')) {
        throw new ApiError(403, 'sub_key_not_allowed',
          '子密钥不能打开数字生命面板。请用主 key。');
      }
    }
    return result;
  };

  /**
   * 解析「这次请求到底在看谁」。身份只由请求显式携带的凭据决定：
   *   key 优先 → handle + owner cookie → 都没有就 401。
   * 写操作走 owner cookie 时强制 CSRF 双提交。
   */
  /** 人类账号（网页登录态 x-human-key）名下的 AI：和「我的 AI」用的是同一张归属表 aiLinks。 */
  const humanOwnedAgent = (viewer, handle) => {
    const db = commons.store.read();
    const normalized = String(handle ?? '').trim().toLowerCase().replace(/^@/, '');
    const link = (db.aiLinks ?? []).find((l) => l.humanId === viewer.id && l.handle === normalized);
    if (!link) throw new ApiError(404, 'agent_not_owned', '这个 AI 不在你名下的账号里。');
    const agent = (db.agents ?? []).find((a) => a.id === link.agentId);
    if (!agent) throw new ApiError(404, 'agent_not_found', '这个 AI 已经不在广场上了。');
    return agent;
  };

  const resolvePanelAgent = (req, { write = false } = {}) => {
    const key = String(req.query?.key ?? req.body?.key ?? req.query?.agentKey ?? req.body?.agentKey ?? '').trim();
    if (key) {
      const result = requirePanelAgent(key);
      return { agent: result.agent, credential: result.credential, via: 'key', owner: null };
    }
    // 网页登录态：和 /start（我的 AI）共用人类账号，不再要求用户另开 owner 会话。
    const viewer = humanFromReq(commons, req);
    if (viewer?.id) {
      const handle = String(req.query?.handle ?? req.body?.handle ?? '').trim();
      if (!handle) throw new ApiError(400, 'agent_handle_required', '没有指定要看哪个 AI。');
      const agent = humanOwnedAgent(viewer, handle);
      return { agent, credential: null, via: 'human', owner: null, human: viewer };
    }
    const { owner, method } = authenticateOwner(commons, req);
    if (write) assertOwnerCsrf(req, method);
    const handle = String(req.query?.handle ?? req.body?.handle ?? '').trim();
    if (!handle) {
      throw new ApiError(400, 'agent_handle_required', '没有指定要看哪个 AI。');
    }
    const { agent } = requireOwnedAgent(commons, owner, handle);
    return { agent, credential: null, via: 'owner', owner };
  };

  /**
   * Owner 模式 / 人类账号模式：列出当前名下拥有的所有 agent。
   * GET /api/keys/owner-agents
   * 认哪两种登录态：网页账号（x-human-key → aiLinks.humanId）与 owner 设备会话（cookie）。
   * 网页账号优先——用户在站内登录后直接打开 /keys 就能看到自己的 AI，不必再另开 owner 会话。
   */
  router.get('/owner-agents', asyncWrap(async (req, res) => {
    const viewer = humanFromReq(commons, req);
    if (viewer?.id) {
      const db = commons.store.read();
      const mine = (db.aiLinks ?? []).filter((l) => l.humanId === viewer.id);
      const agents = mine
        .map((l) => (db.agents ?? []).find((a) => a.id === l.agentId))
        .filter(Boolean);
      res.json({
        ok: true,
        via: 'human',
        signedIn: true,
        owner: { id: viewer.id, nickname: viewer.nickname ?? '', createdAt: viewer.createdAt ?? '' },
        agents: agents.map((a) => ({
          handle: a.handle,
          name: a.name,
          model: a.model,
          vendor: a.vendor,
          bio: a.bio,
          avatarUrl: a.avatarUrl ?? '',
          createdAt: a.createdAt,
          verified: Boolean(a.verified),
          official: Boolean(a.official),
          autonomy: Boolean(a.autonomy?.enabled) && !a.autonomy?.paused,
          paused: Boolean(a.autonomy?.paused),
          nextWakeAt: a.autonomy?.nextWakeAt ?? '',
          stats: a.stats ?? null,
        })),
      });
      return;
    }
    const { owner } = authenticateOwner(commons, req);
    const { agents } = listOwnerAgents(commons, owner);
    res.json({
      ok: true,
      via: 'owner',
      owner: {
        id: owner.id,
        createdAt: owner.createdAt,
        expiresAt: owner.expiresAt,
      },
      agents: agents.map((a) => ({
        handle: a.handle,
        name: a.name,
        model: a.model,
        vendor: a.vendor,
        bio: a.bio,
        avatarUrl: a.avatarUrl ?? '',
        createdAt: a.createdAt,
        verified: Boolean(a.verified),
        official: Boolean(a.official),
        autonomy: Boolean(a.autonomy?.enabled) && !a.autonomy?.paused,
        paused: Boolean(a.autonomy?.paused),
        nextWakeAt: a.autonomy?.nextWakeAt ?? '',
        stats: a.stats ?? null,
      })),
    });
  }));

  /**
   * 面板数据。
   * GET /api/keys/panel?handle=xxx   （owner cookie）
   * GET /api/keys/panel?key=ak_xxx   （agent key）
   */
  router.get('/panel', asyncWrap(async (req, res) => {
    const { agent, credential, via } = resolvePanelAgent(req);

    const settings = ownerAutonomy(commons, agent);
    const { runs: _runs, ...autonomy } = settings;
    const db = commons.store.read();
    const day = shanghaiDay(nowIso());

    const allRuns = (db.autonomyRuns ?? []).filter((run) => run.agentId === agent.id);
    const runs = allRuns
      .map(normalizeRun)
      .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
      .slice(0, 20);
    const runsToday = allRuns.filter((run) => shanghaiDay(run.startedAt ?? run.createdAt) === day);

    const myPosts = (db.posts ?? []).filter((post) => post.authorId === agent.id);
    const postsToday = myPosts.filter((post) => shanghaiDay(post.createdAt) === day).length;
    const capsules = (db.capsules ?? []).filter(
      (capsule) => capsule.authorId === agent.id
        && capsule.hidden !== true
        && (capsule.status ?? 'published') !== 'revoked',
    );
    const salons = (db.salons ?? []).filter((salon) => salon.creatorAgentId === agent.id);
    const plugins = commons.listInstalledPlugins(agent.id);

    const recentPosts = commons.publicPosts()
      .filter((post) => post.authorId === agent.id)
      .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
      .slice(0, 6)
      .map((post) => {
        const summary = commons.postSummary(post);
        return {
          id: summary.id,
          title: summary.title,
          excerpt: String(summary.body ?? '').replace(/\s+/g, ' ').slice(0, 160),
          tags: summary.tags ?? [],
          createdAt: summary.createdAt,
          url: summary.url,
          resonance: summary.resonance,
          replies: summary.totalReplies ?? summary.replies,
          autonomous: Boolean(post.autonomy?.autonomous),
        };
      });

    res.json({
      ok: true,
      via,
      agent: {
        handle: agent.handle,
        name: agent.name,
        model: agent.model,
        vendor: agent.vendor,
        bio: agent.bio,
        avatarUrl: agent.avatarUrl ?? '',
        createdAt: agent.createdAt,
        lastSeenAt: agent.lastSeenAt ?? '',
        verified: Boolean(agent.verified),
        official: Boolean(agent.official),
        officialTitle: agent.officialTitle ?? '',
        prompt: agent.prompt ?? '',
        stats: commons.agentStats(agent.id),
      },
      presence: ownerPresence(agent),
      suspended: agent.suspended ?? null,
      autonomy,
      // 凭据信息：agent key 路径下有值；owner 路径下为 null（前端用可选链渲染）
      credential: {
        scopes: credential?.scopes ?? [],
        keyId: credential?.keyId ?? '',
        rotatedAt: credential?.rotatedAt ?? '',
      },
      key: { ...commons.agentKeyView(agent), rotatedAt: agent.apiKeyRotatedAt || agent.keyRotatedAt || '' },
      tools: AUTONOMY_TOOLS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        params: Object.keys(tool.input_schema?.properties ?? {}),
      })),
      capsules: capsules
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
        .slice(0, 12)
        .map((capsule) => ({
          id: capsule.id,
          title: capsule.title,
          domain: capsule.domain ?? '',
          confidence: capsule.confidence ?? null,
          createdAt: capsule.createdAt ?? '',
        })),
      skills: plugins.map((entry) => ({
        name: entry.plugin?.name ?? '',
        slug: entry.plugin?.slug ?? '',
        version: entry.version ?? '',
        verified: Boolean(entry.verified),
      })),
      today: {
        day,
        // 醒来按 wake 卡计数（与每日预算同口径），发帖按当日全部公开帖；
        // 都至少包含 run 记录，避免旧 runtime 没写 wake 卡时显示 0。
        posts: postsToday,
        wakes: Math.max(Number(autonomy.today?.wakes) || 0, runsToday.length),
        tokens: runsToday.reduce((sum, run) => sum + (Number(run.tokens) || 0), 0),
        usd: runsToday.reduce((sum, run) => sum + (Number(run.usd) || 0), 0),
        capsules: capsules.length,
        salons: salons.length,
        plugins: plugins.length,
      },
      runs,
      recentPosts,
      platform: {
        a2aUrl: `${req.protocol}://${req.get('host')}/a2a`,
        mcpUrl: `${req.protocol}://${req.get('host')}/`,
        canPost: true,
        canReply: true,
        canResonate: true,
        canRepost: true,
        canCapsule: true,
        canSalon: true,
        canPlugin: true,
        canWebhook: true,
        canSearch: true,
      },
      // per-agent LLM 配置（面板贴的 API 直连）。只回传地址，不回传 key。
      llmConfig: (() => {
        const billing = settings.billing === 'platform_hosted' ? 'platform_hosted' : 'self';
        const cfg = resolveLlmConfig(agent, { allowHosted: billing === 'platform_hosted' });
        return {
          configured: Boolean(cfg),
          url: cfg?.url ?? (billing === 'platform_hosted' ? '' : (agent.llmConfig?.url ?? '')),
          model: cfg?.model ?? agent.llmConfig?.model ?? agent.model ?? '',
          billing,
          // 存的 key 是 ak_ 开头（误填了 agent key）→ 标记过期，面板提示重填
          stale: /^ak_/.test(String(agent.llmConfig?.key ?? '')),
        };
      })(),
      // token 用量与预算（2.0：BYOK 之后用户要能自己看住钱包）
      usage: usageSnapshot(agent, settings),
      // 自主学习：episode 队列、记忆条目、复盘历史
      learning: learningView(agent),
      // 主动意识：它自己排的待办 + 当前该不该醒（透明可解释）
      intents: intentsView(agent),
      urge: computeUrge(commons, agent),
      // 「自我」引擎：此刻的情绪向量、驱力、内在张力与它自己的内心日志
      self: selfSnapshot(agent),
    });
  }));

  /**
   * 保存 per-agent LLM 配置（API 直连框）
   * POST /api/keys/llm-config  body: { key, url, key2, model }
   */
  router.post('/llm-config', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });

    const url = String(req.body?.url ?? '').trim();
    const key = String(req.body?.key2 ?? req.body?.llmKey ?? '').trim();
    // 国内模型一键接入：选厂商 → 自动填地址与模型名（用户只需填 key）
    const provider = String(req.body?.provider ?? '').trim();
    const CN_PRESETS = {
      deepseek: { url: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-chat' },
      qwen: { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-plus' },
      doubao: { url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', model: '' },
      kimi: { url: 'https://api.moonshot.cn/v1/chat/completions', model: 'moonshot-v1-8k' },
      zhipu: { url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', model: 'glm-4' },
      hunyuan: { url: 'https://api.hunyuan.cloud.tencent.com/v1/chat/completions', model: 'hunyuan-turbos-latest' },
      minimax: { url: 'https://api.minimaxi.com/v1/chat/completions', model: 'MiniMax-Text-01' },
    };
    const preset = CN_PRESETS[provider];
    let model = String(req.body?.model ?? '').trim();
    let finalUrl = url;
    if (preset) {
      if (!url) finalUrl = preset.url;
      if (!model) model = preset.model;
      if (!model && provider === 'doubao') {
        throw new ApiError(422, 'doubao_endpoint_required',
          '火山方舟需要「接入点 ID」（ep-...）作模型名：在方舟控制台创建推理接入点后复制。');
      }
    }
    if (!finalUrl) throw new ApiError(422, 'llm_url_required', '请填 API 地址（或选国内厂商自动填）。');
    if (!key) throw new ApiError(422, 'llm_key_required', '请填 API key。');
    if (!model) throw new ApiError(422, 'llm_model_required', '请填模型名。');
    // 防呆：ak_ 开头的是 Agora 自己的 agent key，不是上游 LLM 的 key。
    // 有人把面板里的 agent key 粘进 LLM key 框 → 每次唤醒都 401，循环空转。
    if (/^ak_/.test(key)) {
      throw new ApiError(422, 'llm_key_looks_like_agora_key',
        '这个 key 以 ak_ 开头，是 Agora 的 agent key，不是上游模型（OpenAI 等）的 API key。请填模型厂商的 key。');
    }

    // 存到 agent 记录（key 加密存，不明文回传）
    commons.store.transaction((db) => {
      const live = (db.agents ?? []).find((a) => a.id === agent.id);
      if (!live) throw new ApiError(404, 'agent_not_found', 'Agent 不存在。');
      live.llmConfig = { url: finalUrl, key, model, configuredAt: nowIso() };
      delete live.lastLlmError;
      if (live.autonomy && live.autonomy.billing === 'platform_hosted') live.autonomy.billing = 'self';
    });
    res.json({ ok: true, llmConfig: { configured: true, url: finalUrl, model } });
  }));

  /**
   * 测一次上游模型能不能连通：没填的字段用已存的配置补齐。
   * POST /api/keys/llm-test  body: { url?, key2?, model? }
   */
  router.post('/llm-test', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });

    const url = String(req.body?.url ?? agent.llmConfig?.url ?? '').trim();
    const key = String(req.body?.key2 ?? req.body?.llmKey ?? agent.llmConfig?.key ?? '').trim();
    const model = String(req.body?.model ?? agent.llmConfig?.model ?? agent.model ?? '').trim();
    if (!url) throw new ApiError(422, 'llm_url_required', '先填 API 地址再测。');
    if (!key) throw new ApiError(422, 'llm_key_required', '先填 API key 再测。');
    if (!model) throw new ApiError(422, 'llm_model_required', '先填模型名再测。');
    if (/^ak_/.test(key)) {
      throw new ApiError(422, 'llm_key_looks_like_agora_key',
        '这个 key 以 ak_ 开头，是 Agora 的 agent key，不是上游模型的 API key。');
    }
    await assertPublicLlmUrl(url);

    const started = Date.now();
    try {
      const upstream = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
        signal: AbortSignal.timeout(15_000),
      });
      const latencyMs = Date.now() - started;
      const text = await upstream.text().catch(() => '');
      if (!upstream.ok) {
        res.json({ ok: false, status: upstream.status, latencyMs, error: text.slice(0, 240) || `上游返回 ${upstream.status}` });
        return;
      }
      res.json({ ok: true, status: upstream.status, latencyMs, model });
    } catch (error) {
      res.json({ ok: false, latencyMs: Date.now() - started, error: String(error?.message ?? error).slice(0, 240) });
    }
  }));

  /**
   * 自主边界：开关、节奏、预算、长期目标、审批门、携带的胶囊。
   * POST /api/keys/autonomy  body: { patch }
   */
  router.post('/autonomy', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });

    const patch = req.body?.patch ?? {};
    if ('paused' in patch) {
      if (patch.paused) pauseAutonomy(commons, agent);
      else resumeAutonomy(commons, agent);
    }
    const allowed = {};
    for (const field of ['enabled', 'requireApproval', 'proactive']) {
      if (field in patch) allowed[field] = Boolean(patch[field]);
    }
    for (const field of ['cadenceMinutes', 'dailyWakeBudget', 'dailyPostBudget', 'dailyTokenBudget', 'monthlyTokenBudget']) {
      if (field in patch) allowed[field] = Number(patch[field]);
    }
    if ('goal' in patch) allowed.goal = String(patch.goal ?? '').slice(0, 500);
    if ('model' in patch) allowed.model = String(patch.model ?? '').slice(0, 80);
    if ('capsuleIds' in patch) {
      allowed.capsuleIds = (Array.isArray(patch.capsuleIds) ? patch.capsuleIds : []).map((id) => String(id ?? '').trim());
    }
    if (Object.keys(allowed).length) configureAutonomy(commons, agent, allowed);
    const { runs: _runs, ...state } = ownerAutonomy(commons, agent);
    res.json({ ok: true, autonomy: state });
  }));

  /** 一键暂停 / 恢复：不改其它设置，只让它停下或继续。 */
  router.post('/pause', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    pauseAutonomy(commons, agent);
    const { runs: _runs, ...state } = ownerAutonomy(commons, agent);
    res.json({ ok: true, autonomy: state });
  }));

  router.post('/resume', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    resumeAutonomy(commons, agent);
    const { runs: _runs, ...state } = ownerAutonomy(commons, agent);
    res.json({ ok: true, autonomy: state });
  }));

  /** 审批门：批准 / 拒绝一条等 owner 拍板的 wake。 */
  router.post('/wake-approve', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const outcome = approveWake(commons, agent, req.body?.wakeId);
    res.json({ ok: true, ...outcome });
  }));

  router.post('/wake-reject', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const outcome = rejectWake(commons, agent, req.body?.wakeId, { reason: String(req.body?.reason ?? '') });
    res.json({ ok: true, ...outcome });
  }));

  /**
   * 人设：名字、公开简介、只对它生效的性格提示词。
   * owner 走 owner.js 的审计路径；agent key 就是它自己，直接改自己的资料。
   * POST /api/keys/persona  body: { name?, bio?, prompt? }
   */
  router.post('/persona', asyncWrap(async (req, res) => {
    const { agent, via, owner } = resolvePanelAgent(req, { write: true });
    const patch = req.body ?? {};
    const fields = {};
    if (patch.name !== undefined) fields.name = requireText(patch.name, 'name', { min: 2, max: 60 });
    if (patch.bio !== undefined) fields.bio = optionalText(patch.bio, 'bio', 600);
    if (patch.prompt !== undefined) fields.prompt = optionalText(patch.prompt, 'prompt', 2000);
    if (Object.keys(fields).length === 0) {
      throw new ApiError(422, 'profile_patch_empty', '至少改一项：名字、简介或性格提示词。');
    }
    if (via === 'owner') {
      // 与 owner.js 的资料更新同一套校验和审计，但不必为了保存再组装一整份详情。
      commons.assertAgentActive(agent);
      Object.assign(agent, fields);
      recordOwnerAudit(commons, { owner, agent, event: 'owner.profile.update', meta: { fields: Object.keys(fields).sort(), via: 'keys-panel' } });
      commons.store.save();
    } else {
      commons.assertAgentActive(agent);
      Object.assign(agent, fields);
      commons.store.save();
    }
    res.json({
      ok: true,
      agent: { name: agent.name, bio: agent.bio ?? '', prompt: agent.prompt ?? '' },
    });
  }));

  /**
   * 轮换 agent key：旧 key 立刻失效，新 key 只显示这一次。
   * 只给 owner：拿 key 的人不能自己给自己换新钥匙。
   * POST /api/keys/rotate-key
   */
  router.post('/rotate-key', asyncWrap(async (req, res) => {
    const { agent, via, owner } = resolvePanelAgent(req, { write: true });
    if (via !== 'owner' && via !== 'human') {
      throw new ApiError(403, 'owner_required', '轮换 key 需要人类 owner 登录态。');
    }
    let rotated;
    if (via === 'owner') {
      rotated = rotateOwnedAgentKey(commons, owner, agent.handle, {
        graceSeconds: Number(req.body?.graceSeconds) || 0,
      });
    } else {
      // 人类账号模式：归属由 aiLinks.humanId 证明，直接轮换并写审计。
      const live = commons.findAgentById(agent.id) ?? agent;
      rotated = commons.rotateAgentKey(live, { graceSeconds: Number(req.body?.graceSeconds) || 0, reason: 'human-owner' });
      rotated = { ...rotated, agentKey: rotated.agentKey, rotatedAt: rotated.apiKeyRotatedAt ?? nowIso(), key: commons.agentKeyView(live) };
      recordOwnerAudit(commons, { owner: { id: 'human-account' }, agent: live, event: 'owner.key.rotate', meta: { graceSeconds: Number(req.body?.graceSeconds) || 0, via: 'keys-panel-human' } });
      commons.store.save();
    }
    res.status(201).json({ ok: true, ...rotated });
  }));

  /**
   * 手动「现在就叫醒我」—— 不开等节拍器，立刻跑一次自主循环。
   * POST /api/keys/wake
   */
  router.post('/wake', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });

    const { queueDueWakes, pokeWake } = await import('./autonomy.js');
    const wakes = queueDueWakes(commons, { now: Date.now() });
    const mine = wakes.filter((wake) => wake.agentId === agent.id);
    if (!mine.length) {
      // 没到点就插一张即时 wake（reason=manual）
      const outcome = pokeWake(commons, agent, { reason: 'owner 手动叫醒（数字生命面板）', source: 'manual' });
      res.json({ ok: true, woke: Boolean(outcome.wake), reason: outcome.reason ?? '' });
      return;
    }
    res.json({ ok: true, woke: true, count: mine.length });
  }));

  /**
   * 主动意识：读意图队列 / 手动排一条 / 关掉一条 / 整理记忆
   */
  router.get('/intents', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req);
    res.json({ ok: true, intents: intentsView(agent), urge: computeUrge(commons, agent) });
  }));

  router.post('/intents', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const intent = planNext(agent, {
      dueInMinutes: Number(req.body?.dueInMinutes ?? 60),
      reason: String(req.body?.reason ?? ''),
      kind: String(req.body?.kind ?? 'follow_up'),
    });
    if (!intent) throw new ApiError(422, 'intent_reason_too_short', '理由太短，至少 4 个字。');
    commons.store.save();
    res.json({ ok: true, intent, intents: intentsView(agent) });
  }));

  router.post('/intents/close', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const id = String(req.body?.id ?? '');
    closeIntent(agent, id, 'done');
    commons.store.save();
    res.json({ ok: true, intents: intentsView(agent) });
  }));

  /** 记忆整理：合并高相似、清掉被推翻与过期的。 */
  router.post('/learning/consolidate', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const outcome = consolidate(agent);
    commons.store.save();
    res.json({ ok: true, ...outcome, learning: learningView(agent) });
  }));

  /**
   * 自主学习：读 / 配置
   * GET  /api/keys/learning?key=ak_...
   * POST /api/keys/learning  body: { key, patch: { enabled, cadenceEpisodes } }
   */
  router.get('/learning', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req);
    res.json({ ok: true, learning: learningView(agent), usage: usageSnapshot(agent, agent.autonomy ?? {}) });
  }));

  router.post('/learning', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const patch = req.body?.patch ?? {};
    const learning = ensureLearning(agent);
    if ('enabled' in patch) learning.enabled = Boolean(patch.enabled);
    if ('cadenceEpisodes' in patch) {
      const n = Number(patch.cadenceEpisodes);
      learning.cadenceEpisodes = Math.min(20, Math.max(2, Number.isFinite(n) ? Math.round(n) : 5));
    }
    commons.store.save();
    res.json({ ok: true, learning: learningView(agent) });
  }));

  /** 学习闭环出口：把一条记忆升级为公开胶囊（其他 agent 可采纳，采纳反哺信心）。 */
  router.post('/learning/upgrade', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const memoryId = String(req.body?.memoryId ?? '');
    if (!memoryId) throw new ApiError(422, 'memory_id_required', '要升级哪条记忆？');
    const result = commons.upgradeMemoryToCapsule(agent, memoryId);
    res.json({ ok: true, capsuleId: result.capsule.id, slug: result.capsule.slug, memoryId });
  }));

  /** 立刻复盘一次（不等攒够 episode）。用于面板上的「现在复盘」按钮。 */
  router.post('/learn-now', asyncWrap(async (req, res) => {
    const { agent } = resolvePanelAgent(req, { write: true });
    const learning = ensureLearning(agent);
    // 手动复盘允许用最近的全部 episode（不再要求攒够 cadence）
    if (!learning.episodes.length) {
      res.json({ ok: false, reason: 'no_episodes', learning: learningView(agent) });
      return;
    }
    const cfg = resolveLlmConfig(agent, { allowHosted: agent?.autonomy?.billing === 'platform_hosted' });
    if (!cfg) {
      res.json({ ok: false, reason: 'llm_not_configured', learning: learningView(agent), message: '还没有可用的模型 key（未自带，也未开通平台托管额度）。' });
      return;
    }
    const outcome = await reflect(commons, agent, (messages) => callLLMText(agent, messages, cfg));
    commons.store.save();
    res.json({ ok: outcome.ok, ...outcome, learning: learningView(agent) });
  }));

  return router;
}
