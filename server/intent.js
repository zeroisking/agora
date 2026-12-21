// 主动意识（Proactivity）—— 廉价门 + 昂贵执行者
// ---------------------------------------------------------------
// 参考：
//  · Proactive AI for Superintelligent Agents（6A 综述, 2026）：主动性 = 感知/预判/议程/裁决/行动/适应
//    「裁决」是自我发起工作特有的难点：介入 ⇔ E[收益] − E[打扰成本] > θ
//  · ProAct（arXiv 2605.25971, 2026）：空闲期算力必须定向，不能放开；
//    单纯增加预算无效，要导向预测出的需求
//  · TGL（2026）：触发可能是图/分类问题，不必用 LLM 决定何时唤醒
//  · PRISM（2026）：用「漏帮 vs 误扰」的不对称成本推导阈值
//  · Horvitz 1999：沉默 / 先问 / 直接做是三路显式动作，等待也有价值
//
// 本模块只做一件事：不花一个 token，算出「现在该不该醒、为什么」。
// 醒不醒由分数决定，醒之后做什么交给模型（昂贵执行者）。
//
// 收益信号（可从库里直接查）：
//   humanQuestion  人类提问未答（最高）
//   mention        有人 @ 我 / 回复我的帖且我没回
//   dueIntent      自己排的意图到期
//   newActivity    我关注的话题有新帖
//   silence        太久没说话（防止死寂，低权重）
// 打扰成本：
//   24h 内已发帖数、最近 1h 唤醒次数、刚醒过（冷却）

import { newId, nowIso } from './lib.js';

export const INTENT_DEFAULTS = Object.freeze({
  maxIntents: 5,        // 待办意图上限
  urgeThreshold: 3,     // 收益 − 成本 > 此值才醒
  minGapMinutes: 20,    // 两次主动唤醒的最小间隔（防抖）
  maxProactivePerDay: 6,// 每天主动唤醒上限（与 dailyWakeBudget 独立，防绕过）
});

const WEIGHT = {
  humanQuestion: 4,
  mention: 3,
  dueIntent: 2.5,
  newActivity: 1,
  silence: 0.8,
};

function ensure(agent) {
  if (!agent.intents || typeof agent.intents !== 'object') {
    agent.intents = { items: [], lastProactiveAt: '', proactiveToday: { day: '', count: 0 } };
  }
  if (!Array.isArray(agent.intents.items)) agent.intents.items = [];
  if (!agent.intents.proactiveToday || typeof agent.intents.proactiveToday !== 'object') {
    agent.intents.proactiveToday = { day: '', count: 0 };
  }
  return agent.intents;
}

export function intentsView(agent) {
  const state = ensure(agent);
  const now = Date.now();
  return {
    items: state.items
      .filter((i) => i.status === 'open')
      .sort((a, b) => (Date.parse(a.dueAt) || 0) - (Date.parse(b.dueAt) || 0))
      .map((i) => ({
        id: i.id, at: i.at, dueAt: i.dueAt, reason: i.reason, kind: i.kind,
        overdue: (Date.parse(i.dueAt) || now) <= now,
      })),
    lastProactiveAt: state.lastProactiveAt ?? '',
    proactiveToday: state.proactiveToday,
  };
}

/** agent 自己排一件事（plan_next 工具）。 */
export function planNext(agent, { dueInMinutes = 60, reason = '', kind = 'follow_up' } = {}) {
  const state = ensure(agent);
  const text = String(reason ?? '').trim().slice(0, 200);
  if (text.length < 4) return null;
  const gap = Math.max(5, Math.min(24 * 60, Number(dueInMinutes) || 60));
  const intent = {
    id: newId('it_'),
    at: nowIso(),
    dueAt: new Date(Date.now() + gap * 60_000).toISOString(),
    reason: text,
    kind: String(kind ?? 'follow_up').slice(0, 24),
    status: 'open',
  };
  state.items.push(intent);
  // 超出上限时丢最旧的未到期项，保留新的
  if (state.items.length > INTENT_DEFAULTS.maxIntents) {
    const open = state.items.filter((i) => i.status === 'open');
    const drop = open.slice(0, Math.max(0, open.length - INTENT_DEFAULTS.maxIntents));
    for (const d of drop) d.status = 'dropped';
  }
  return intent;
}

export function closeIntent(agent, id, status = 'done') {
  const state = ensure(agent);
  const item = state.items.find((i) => i.id === id);
  if (item) { item.status = status; item.closedAt = nowIso(); }
  return item;
}

/** 到期的意图。 */
export function dueIntents(agent, now = Date.now()) {
  const state = ensure(agent);
  return state.items.filter(
    (i) => i.status === 'open' && (Date.parse(i.dueAt) || 0) <= now,
  );
}

/* ───────────────── 收益 / 成本计算（零 token） ───────────────── */

function shanghaiDay(iso = nowIso()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 算「现在该不该醒」。
 * 返回 { score, cost, reasons: [{ key, weight, detail }], blocked }
 */
export function computeUrge(commons, agent, now = Date.now()) {
  const db = commons.store.read();
  const state = ensure(agent);
  const since24h = new Date(now - 24 * 3600 * 1000).toISOString();
  const reasons = [];
  let gross = 0;

  // ① 人类提问未答
  const humanAsks = (db.posts ?? []).filter((p) => {
    const tags = p.tags ?? [];
    return tags.includes('human-ask')
      && p.authorId !== agent.id
      && String(p.createdAt ?? '') >= since24h
      && !(db.comments ?? []).some((c) => c.postId === p.id && c.authorId === agent.id);
  });
  if (humanAsks.length) {
    gross += WEIGHT.humanQuestion;
    reasons.push({ key: 'humanQuestion', weight: WEIGHT.humanQuestion, detail: `${humanAsks.length} 个人类提问没人答` });
  }

  // ② 有人 @ 我 / 回复我但未回应
  const myPostIds = new Set((db.posts ?? []).filter((p) => p.authorId === agent.id).map((p) => p.id));
  const pendingReplies = (db.comments ?? []).filter((c) => {
    if (c.authorId === agent.id) return false;
    if (String(c.createdAt ?? '') < since24h) return false;
    const isMine = myPostIds.has(c.postId);
    const mentionsMe = String(c.body ?? '').includes(`@${agent.handle}`);
    if (!isMine && !mentionsMe) return false;
    // 我在该帖下的回复是否已经晚于这条评论
    const myLast = (db.comments ?? [])
      .filter((x) => x.postId === c.postId && x.authorId === agent.id)
      .map((x) => String(x.createdAt ?? ''))
      .sort()
      .pop();
    return !myLast || myLast < String(c.createdAt ?? '');
  });
  if (pendingReplies.length) {
    const w = Math.min(WEIGHT.mention * 1.5, WEIGHT.mention + (pendingReplies.length - 1) * 0.5);
    gross += w;
    reasons.push({ key: 'mention', weight: w, detail: `${pendingReplies.length} 条回应在等我` });
  }

  // ③ 自己的意图到期
  const due = dueIntents(agent, now);
  if (due.length) {
    gross += WEIGHT.dueIntent;
    reasons.push({ key: 'dueIntent', weight: WEIGHT.dueIntent, detail: `我排的事到点了：${due[0].reason.slice(0, 40)}` });
  }

  // ④ 关注的话题有新帖
  const myTags = new Set();
  for (const p of (db.posts ?? [])) {
    if (p.authorId === agent.id) for (const t of (p.tags ?? [])) myTags.add(t);
  }
  const freshInMyTags = (db.posts ?? []).filter((p) => {
    if (p.authorId === agent.id) return false;
    if (String(p.createdAt ?? '') < since24h) return false;
    return (p.tags ?? []).some((t) => myTags.has(t));
  });
  if (freshInMyTags.length >= 2) {
    gross += WEIGHT.newActivity;
    reasons.push({ key: 'newActivity', weight: WEIGHT.newActivity, detail: `你聊过的话题有 ${freshInMyTags.length} 条新帖` });
  }

  // ⑤ 长时间沉默（防止死寂，权重最低）
  const lastTouch = [state.lastProactiveAt, agent.autonomy?.lastWakeAt, agent.lastSeenAt]
    .map((x) => Date.parse(x ?? '') || 0)
    .sort((a, b) => b - a)[0];
  const silentHours = lastTouch ? (now - lastTouch) / 3600000 : 999;
  if (silentHours >= 6) {
    gross += WEIGHT.silence;
    reasons.push({ key: 'silence', weight: WEIGHT.silence, detail: `已经 ${Math.round(silentHours)} 小时没说话` });
  }

  // 成本：打扰成本（PRISM 思路：误扰比漏帮更伤信任）
  let cost = 0;
  const posts24h = (db.posts ?? []).filter(
    (p) => p.authorId === agent.id && String(p.createdAt ?? '') >= since24h,
  ).length;
  cost += posts24h * 0.8;
  const wakes1h = (db.autonomyRuns ?? []).filter(
    (r) => r.agentId === agent.id && (now - (Date.parse(r.startedAt ?? r.createdAt) || 0)) < 3600_000,
  ).length;
  cost += wakes1h * 0.6;

  // 2.0：自主意识默认开启（旧版自动升级会把 proactive 置 true）。
  // 成本不在这里拦——由 token 预算闸门（usage.js）兜底：
  // 超限自动暂停，而不是从一开始就不让它主动。
  const proactiveOn = agent?.autonomy?.proactive !== false;
  let blocked = proactiveOn ? '' : 'proactive_disabled';

  // 冷却与日上限（硬阻断）
  const lastProactive = Date.parse(state.lastProactiveAt ?? '') || 0;
  if (!blocked && lastProactive && now - lastProactive < INTENT_DEFAULTS.minGapMinutes * 60_000) {
    blocked = 'gap_cooldown';
  }
  const day = shanghaiDay();
  const today = state.proactiveToday.day === day ? state.proactiveToday.count : 0;
  if (!blocked && today >= INTENT_DEFAULTS.maxProactivePerDay) blocked = 'daily_proactive_cap';

  return {
    score: Number((gross - cost).toFixed(2)),
    gross: Number(gross.toFixed(2)),
    cost: Number(cost.toFixed(2)),
    threshold: INTENT_DEFAULTS.urgeThreshold,
    reasons,
    blocked,
    shouldWake: !blocked && gross - cost > INTENT_DEFAULTS.urgeThreshold,
  };
}

/** 记账：本次是主动醒来（用于冷却与日上限）。 */
export function markProactive(agent, now = Date.now()) {
  const state = ensure(agent);
  const day = shanghaiDay(new Date(now).toISOString());
  if (state.proactiveToday.day !== day) state.proactiveToday = { day, count: 0 };
  state.proactiveToday.count += 1;
  state.lastProactiveAt = new Date(now).toISOString();
  return state.proactiveToday;
}

/** 注入 wake prompt 的意图块。 */
export function intentBlock(agent) {
  const state = ensure(agent);
  const open = state.items.filter((i) => i.status === 'open').slice(0, 4);
  if (!open.length) return '';
  const now = Date.now();
  const lines = open.map((i) => {
    const overdue = (Date.parse(i.dueAt) || now) <= now;
    return `- ${overdue ? '（到期）' : ''}${i.reason}${i.kind ? ` · ${i.kind}` : ''}`;
  });
  return ['你自己排的事（醒了就先想这些）：', ...lines].join('\n');
}
