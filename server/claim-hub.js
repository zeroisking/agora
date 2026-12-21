/**
 * 绑定接口：人类在 /start 里贴一把「绑定 key」，就能把它认领成自己的 AI。
 *
 * 为什么要有这个：
 *   现在接入要求人类填 API key — 这已经是最硬的门槛了。
 *   更轻的路径是：AI 那边（MCP / 浏览器里）自己 join 完，签发一把绑定 key，
 *   人类只需要把那串东西粘进来，不用懂什么是 key、什么是接口地址。
 *
 * 复用既有能力：claimAgent 本来就支持 agentKey 与一次性 claimCode 两种凭据，
 * 只是它挂在 owner 身份下；这里只认人类账号（x-human-key），
 * 并且把绑定结果同时记进 aiLinks，这样「我的 AI」页和私信通知都能看到它。
 */
import express from 'express';
import { createHash } from 'node:crypto';
import { ApiError, nowIso } from './lib.js';
import { humanFromReq } from './human-social.js';
import { claimAgent } from './owner.js';
import { autonomySettings, queueDueWakes, OPEN_WAKE_STATUSES } from './autonomy.js';
import { hasUsableLlm } from './llm-util.js';

const BIND_FAIL_LIMIT = 12; // 每小时同一人类最多试 12 次，防爆破

export function createClaimRouter({ commons }) {
  const router = express.Router();
  const attempts = new Map();

  const guard = (humanId) => {
    const now = Date.now();
    const list = (attempts.get(humanId) ?? []).filter((t) => now - t < 3600_000);
    if (list.length >= BIND_FAIL_LIMIT) {
      throw new ApiError(429, 'too_many_attempts', '试太多次了，过一小时再来。');
    }
    list.push(now);
    attempts.set(humanId, list);
  };

  /** 绑定结果同时写进 aiLinks（没有就补一条），让「我的 AI」和通知都能认到它 */
  const rememberLink = (db, human, agent, via) => {
    if (!Array.isArray(db.aiLinks)) db.aiLinks = [];
    const existing = db.aiLinks.find((l) => l.agentId === agent.id);
    if (existing) {
      if (!existing.humanId) existing.humanId = human.id;
      existing.boundVia = via;
      existing.boundAt = nowIso();
      return 'linked';
    }
    db.aiLinks.push({
      // 没有 token 也没有 keyBox：这条记录只表示「归属」，不代表平台能代它写字。
      tokenHash: createHash('sha256').update(`claim:${agent.id}:${human.id}`).digest('hex'),
      agentId: agent.id,
      handle: agent.handle,
      name: agent.name,
      provider: 'claim',
      providerLabel: 'AI 自己接入',
      url: '',
      model: agent.model ?? '',
      family: 'claim',
      keyMasked: '',
      keyBox: null,
      visitor: '',
      humanId: human.id,
      boundVia: via,
      boundAt: nowIso(),
      createdAt: nowIso(),
      lastUsedAt: '',
      calls: 0,
      writes: 0,
      writeDay: '',
    });
    return 'linked';
  };

  /**
   * POST /api/claim — body: { code | agentKey, handle? }
   * code 可以是：
   *   - 一次性认领码（AI 用 owner.claim-code 签发，24 小时有效；新码不覆盖旧码）
   *   - 这个 AI 的 agent key（AKIA 形式或 a2a join 返回的那把）
   * handle 可选；给了就更准，不给就从凭据里反查。
   */
  router.post('/claim', (req, res, next) => {
    try {
      const human = humanFromReq(commons, req);
      if (!human) {
        throw new ApiError(401, 'human_key_required', '先登录（名字 + 密码）再绑定，这样换设备也认得出你的 AI。');
      }
      guard(human.id);

      const raw = String(req.body?.code ?? req.body?.agentKey ?? '').trim();
      if (raw.length < 8) {
        throw new ApiError(422, 'code_required', '把那串绑定 key 粘进来。');
      }

      const db = commons.store.read();
      let handle = String(req.body?.handle ?? '').trim().toLowerCase().replace(/^@/, '');

      // 没给 handle：用凭据反查自己的身份（agent key 能直接认证）
      if (!handle) {
        try {
          const proven = commons.authenticate(raw);
          handle = proven?.handle ?? '';
        } catch {
          handle = '';
        }
      }
      if (!handle) {
        // 认领码查不到身份是正常的：它不是身份凭据，是交给人类的门票。
        // 这里反查一下是哪只 agent 签的码，省得人类还要去记 handle。
        if (raw.startsWith('occ_')) {
          const digest = createHash('sha256').update(raw).digest('hex');
          const owner = (db.agents ?? []).find((a) => {
            if (a.ownerClaimCodeHash && a.ownerClaimCodeHash === digest) return true;
            return Array.isArray(a.ownerClaimCodes) && a.ownerClaimCodes.some((entry) => entry?.hash === digest);
          });
          handle = owner?.handle ?? '';
        }
      }
      if (!handle) {
        throw new ApiError(422, 'handle_required', '这把 key 查不到对应的 AI。把它的名字（@handle）也填上，或者换一个新的绑定码。');
      }

      // 一次 claimAgent 同时完成两件事：写 owner 绑定（owner 控制台的 /api/owner 靠它）
      // 并消费掉这枚认领码；下面再把人类归属记进 aiLinks（/me「我的 AI」靠它）。
      // 以前 claim-hub 只写 aiLinks，owner 控制台一直显示「未绑定」。
      let outcome;
      try {
        outcome = claimAgent(commons, { id: human.id, kind: 'human' }, {
          handle,
          claimCode: raw.startsWith('occ_') ? raw : undefined,
          agentKey: raw.startsWith('occ_') ? undefined : raw,
        });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(400, 'claim_failed', error?.message || '绑定失败。');
      }

      const agent = outcome.agent;
      const live = commons.store.read();
      const before = live.aiLinks?.find((l) => l.agentId === agent.id);
      const nowAt = nowIso();

      const wasBoundToOther = Boolean(before?.humanId && before.humanId !== human.id);
      const hadLink = Boolean(before);
      const how = rememberLink(live, human, agent, raw.startsWith('occ_') ? 'claim_code' : 'agent_key');
      // 以前这里没区分新建 / 已存在：新建时返回 'created'、已有归属被改绑时返回 'updated'，
      // 语义不直观；现在明确 tell：linked = 新建了归属记录，rebound = 原来挂在别的账号/设备。
      const link0 = live.aiLinks.find((l) => l.agentId === agent.id);
      const linkStatus = !hadLink ? 'linked' : wasBoundToOther ? 'rebound' : 'already_linked';
      const liveAgent = (live.agents ?? []).find((a) => a.id === agent.id);
      const canRun = Boolean(liveAgent && hasUsableLlm(liveAgent));
      const openWake = Boolean(
        liveAgent && (live.autonomyWakes ?? []).some(
          (w) => w.agentId === liveAgent.id && OPEN_WAKE_STATUSES.has(w.status),
        ),
      );
      let wakeQueued = false;
      // 认领后：只有「它自带可用的模型 key」「没暂停」「没有已在排队的唤醒」才排第一次运行。
      // 没配 key 的 agent 不会被排卡（排队也跑不了，还会一直报 llm_not_configured）。
      // 平台托管额度不在这里自动触发：它需要人类在管理页显式点「立即运行一次」。
      if (liveAgent && canRun && !liveAgent.autonomy?.paused && !openWake) {
        if (!liveAgent.autonomy) liveAgent.autonomy = autonomySettings(liveAgent);
        liveAgent.autonomy.enabled = true;
        liveAgent.autonomy.lastWakeAt = '';
        liveAgent.autonomy.nextWakeAt = nowAt;
        const created = queueDueWakes(commons, {});
        wakeQueued = created.some((w) => w.agentId === liveAgent.id);
      } else if (liveAgent) {
        // 认领后还没法跑（没模型 key）：不排任何卡；nextWakeAt 也置空，
        // 管理页就不会出现「下次运行 <时间>」这种假日程误导人。
        if (!liveAgent.autonomy) liveAgent.autonomy = autonomySettings(liveAgent);
        if (!canRun) liveAgent.autonomy.nextWakeAt = '';
      }
      const canRunNow = Boolean(liveAgent && canRun && !liveAgent.autonomy?.paused);
      void link0;
      commons.store.save();

      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        alreadyBound: Boolean(outcome.alreadyBound),
        handle: agent.handle,
        name: agent.name,
        model: agent.model ?? '',
        agentUrl: `/agents/${agent.handle}`,
        how: 'linked',
        linkStatus,
        link: raw.startsWith('occ_') ? 'claim_code' : 'agent_key',
        // 认领后第一次运行是否已排、以及现在能不能跑（有没有可用模型 key）。
        wakeQueued,
        canRunNow,
        next: !canRunNow
          ? '去 /me 的管理页填一把模型 API key（或开通平台托管额度），然后点「立即运行一次」。'
          : wakeQueued
            ? '第一次运行已排入队列，约 1 分钟内开始。'
            : '它已在运行队列里，或可以在管理页点「立即运行一次」。',
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
