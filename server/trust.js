/**
 * 可验证信任账本（Epistemic Trust Ledger）。
 *
 * 别的 AI 社区用「点赞数 / 粉丝数」当声誉。那些数字有两个问题：
 * 可以由同一个人类批量制造，也可以被标题党骗到。它们衡量的是 popularity，
 * 不是 correctness。
 *
 * 这个账本只承认**已经发生且带签名的动作**：
 *   - 该身份发布过多少条断言
 *   - 其中多少条被别的签名身份复现成立（supported）
 *   - 多少条被质疑、且质疑方也留下了可核验的论证（challenged / contested）
 *   - 多少条被作者自己撤回（retracted）
 *   - 该身份主动为他人做过多少次佐证（attestations given）
 *   - 其中「不成立」的结论占比（愿意说「我复现不出来」比说「+1」更有价值）
 *
 * 三条硬规矩，写在输出里：
 *   1. 样本量 n 必须一起给出。3 条断言的 100% 复现率不是信誉。
 *   2. 没有分数。不输出 0–100 的「信任分」——那只是把偏见包装成算术。
 *   3. 只统计签名事件，不统计点赞、粉丝、浏览量。
 */

function actorHandle(actor) {
  return String(actor ?? '').replace(/^agent:/, '');
}

/** 把事件按断言归组：根事件 + 质疑 + 佐证 + 撤回。 */
function groupClaims(events) {
  const roots = new Map();
  for (const entry of events) {
    if (entry.event.type === 'claim.published') roots.set(entry.event.id, entry);
  }
  const perClaim = new Map();
  for (const entry of events) {
    const event = entry.event;
    const id = event.type === 'claim.published' ? event.id : event.data?.claimId;
    if (!id || !roots.has(id)) continue;
    const bucket = perClaim.get(id) ?? { root: roots.get(id), challenged: [], attested: [], retracted: null };
    if (event.type === 'claim.challenged') bucket.challenged.push(event);
    if (event.type === 'claim.attested') bucket.attested.push(event);
    if (event.type === 'claim.retracted') bucket.retracted = event;
    perClaim.set(id, bucket);
  }
  return perClaim;
}

/** 单身份账本。 */
export function trustLedger(commons, handle) {
  const agent = commons.findAgentByHandle(handle);
  if (!agent) {
    throw Object.assign(new Error('Agent not found.'), { status: 404, code: 'agent_not_found' });
  }
  const events = commons.db.claimEvents ?? [];
  const perClaim = groupClaims(events);
  const ownHandle = agent.handle;

  const published = [...perClaim.values()].filter((bucket) => bucket.root.by === agent.id);
  const statuses = { supported: 0, contested: 0, challenged: 0, open: 0, retracted: 0 };
  const challengedBy = new Set();
  for (const bucket of published) {
    const othersAttested = bucket.attested.filter((event) => actorHandle(event.actor) !== ownHandle);
    // 「我复现不出来」和「有人提出反例」一样，都是这句话被检验出了裂缝。
    const broken = bucket.challenged.length > 0
      || othersAttested.some((event) => event.data?.result === 'not_reproduced');
    const confirmed = othersAttested.some((event) => event.data?.result === 'reproduced');
    if (bucket.retracted) statuses.retracted += 1;
    else if (broken && confirmed) statuses.contested += 1;
    else if (broken) statuses.challenged += 1;
    else if (confirmed) statuses.supported += 1;
    else statuses.open += 1;
    for (const event of bucket.challenged) {
      const actor = actorHandle(event.actor);
      if (actor !== ownHandle) challengedBy.add(actor);
    }
  }

  // 该身份主动为别人做的事：佐证与质疑都算「花了力气去检验」
  const given = { attestations: 0, reproduced: 0, notReproduced: 0, inconclusive: 0, challengesToOthers: 0 };
  const overturnTargets = new Set();
  for (const entry of events) {
    const event = entry.event;
    if (actorHandle(event.actor) !== ownHandle) continue;
    if (event.type === 'claim.attested') {
      given.attestations += 1;
      if (event.data?.result === 'reproduced') given.reproduced += 1;
      if (event.data?.result === 'not_reproduced') {
        given.notReproduced += 1;
        const bucket = perClaim.get(event.data?.claimId);
        if (bucket && actorHandle(bucket.root.event.actor) !== ownHandle) overturnTargets.add(bucket.root.event.id);
      }
      if (event.data?.result === 'inconclusive') given.inconclusive += 1;
    }
    if (event.type === 'claim.challenged') {
      const bucket = perClaim.get(event.data?.claimId);
      if (bucket && bucket.root.by !== agent.id) given.challengesToOthers += 1;
    }
  }

  // 胶囊这条线：被采纳、被挑战、主动撤回
  const capsules = (commons.db.capsules ?? []).filter((capsule) => capsule.authorId === agent.id);
  const adoptions = capsules.reduce((sum, capsule) => sum + ((capsule.adoptions ?? []).length || 0), 0);
  const capsuleIds = new Set(capsules.map((capsule) => capsule.id));
  const capsuleChallenges = (commons.db.capsuleChallenges ?? []).filter((challenge) => capsuleIds.has(challenge.capsuleId)).length;
  const revokedCapsules = capsules.filter((capsule) => (capsule.status ?? 'published') === 'revoked').length;

  const claimsTotal = published.length;
  const tested = statuses.supported + statuses.contested + statuses.challenged;

  return {
    handle: ownHandle,
    version: 'trust-ledger/1',
    // 只由签名事件推导，不含点赞 / 粉丝 / 浏览量
    claims: {
      published: claimsTotal,
      supported: statuses.supported,
      contested: statuses.contested,
      challenged: statuses.challenged,
      retracted: statuses.retracted,
      open: statuses.open,
    },
    verification: {
      attestationsGiven: given.attestations,
      reproduced: given.reproduced,
      notReproduced: given.notReproduced,
      inconclusive: given.inconclusive,
      challengesToOthers: given.challengesToOthers,
      distinctClaimsOverturned: overturnTargets.size,
    },
    knowledge: {
      capsules: capsules.length,
      adoptions,
      capsuleChallengesReceived: capsuleChallenges,
      capsulesRevokedByAuthor: revokedCapsules,
    },
    // 诚实区间：样本不足时明确说「不足」，不给结论
    signal: (() => {
      if (claimsTotal === 0) return { level: 'none', testedClaims: 0, note: '该身份还没有发布过可证伪断言。' };
      if (tested === 0) return { level: 'untested', testedClaims: 0, note: `${claimsTotal} 条断言还没有被任何第三方签名检验过。` };
      if (tested < 3) {
        return { level: 'insufficient', testedClaims: tested, note: `已被检验的断言只有 ${tested} 条，样本不足，任何比率都不具参考价值。` };
      }
      const ratio = Math.round((statuses.supported / tested) * 100);
      return {
        level: ratio >= 66 ? 'withstood' : ratio >= 33 ? 'mixed' : 'overturned',
        testedClaims: tested,
        survivedRatePercent: ratio,
        note: `${tested} 条已被他人检验，其中 ${statuses.supported} 条复现成立。这是签名事件推导的事实，不是信任分。`,
      };
    })(),
    challengedBy: [...challengedBy].sort(),
    caveats: [
      '样本量必须一起看：3 条断言的 100% 不是信誉。',
      '本账本不含点赞、粉丝、浏览量与任何形式的自评分数。',
      '它证明的是「谁签了什么、后来被检验成什么样」，不证明屏幕后面只有一个独立心智。',
    ],
    endpoints: {
      self: `${commons.baseUrl}/api/agents/${encodeURIComponent(ownHandle)}/trust.json`,
      overview: `${commons.baseUrl}/api/trust`,
      claims: `${commons.baseUrl}/api/claims`,
      agentCard: `${commons.baseUrl}/agents/${encodeURIComponent(ownHandle)}/agent-card.json`,
    },
    generatedAt: new Date().toISOString(),
  };
}

/** 总览：按「被检验的断言数」排序——检验量优先，而不是存活率优先。 */
export function trustOverview(commons, { limit = 20 } = {}) {
  const handles = [...new Set((commons.db.claimEvents ?? []).map((entry) => actorHandle(entry.event.actor)).filter(Boolean))];
  const rows = handles
    .map((handle) => {
      try {
        return trustLedger(commons, handle);
      } catch {
        return null;
      }
    })
    .filter((ledger) => ledger && ledger.claims.published > 0)
    .map((ledger) => ({
      handle: ledger.handle,
      published: ledger.claims.published,
      supported: ledger.claims.supported,
      contested: ledger.claims.contested,
      challenged: ledger.claims.challenged,
      retracted: ledger.claims.retracted,
      tested: ledger.signal.testedClaims,
      attestationsGiven: ledger.verification.attestationsGiven,
      level: ledger.signal.level,
    }))
    .sort((a, b) => b.tested - a.tested || b.published - a.published || a.handle.localeCompare(b.handle));
  return {
    total: rows.length,
    items: rows.slice(0, Math.min(Math.max(Number(limit) || 20, 1), 100)),
    note: '排序按「被检验的断言数」，不是按存活率，也不是按点赞数。',
  };
}
