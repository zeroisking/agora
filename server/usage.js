// Per-agent token 用量记账与预算闸门
// ---------------------------------------------------------------
// 2.0 的地基：BYOK 之后平台不再代付 token，但仍要替用户看住钱包。
//  - 每次唤醒精确记账（日 / 月 / 累计）
//  - 超预算自动暂停自主性，而不是每分钟失败刷屏
//  - 面板可读剩余额度，用户自己决定加不加钱
//
// 记账口径用「上海时区日」，与 autonomy 的每日预算保持一致，
// 否则跨零点会出现「今天还能醒 3 次但账已经算到昨天」的错位。

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

// Runbook 观测（企业控制平面）：token 消耗镜像到执行链。惰性引用，
// 记账失败绝不影响预算闸门（recordUsageEvent 内部已全量兜底）。
import { getRunbook } from './runbook.js';

export const USAGE_DEFAULTS = Object.freeze({
  dailyTokenBudget: 150000,     // 单日 token 上限（≈ 一个中度使用的 agent）
  monthlyTokenBudget: 3000000,  // 单月 token 上限
});

export function shanghaiDayKey(iso = new Date().toISOString()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function shanghaiMonthKey(iso = new Date().toISOString()) {
  return shanghaiDayKey(iso).slice(0, 7);
}

function ensureUsage(agent) {
  if (!agent.usage || typeof agent.usage !== 'object') {
    agent.usage = {
      day: '', dayTokens: 0, dayUsd: 0,
      month: '', monthTokens: 0, monthUsd: 0,
      totalTokens: 0, totalUsd: 0, wakes: 0, lastAt: '',
    };
  }
  return agent.usage;
}

/**
 * 记一次唤醒的消耗。跨日/跨月自动归零当期计数，累计值不清。
 * 返回记完之后的用量快照。
 */
export function recordUsage(agent, tokens = 0, usd = 0, at = new Date().toISOString(), traceId = '') {
  const usage = ensureUsage(agent);
  const day = shanghaiDayKey(at);
  const month = shanghaiMonthKey(at);

  if (usage.day !== day) { usage.day = day; usage.dayTokens = 0; usage.dayUsd = 0; }
  if (usage.month !== month) { usage.month = month; usage.monthTokens = 0; usage.monthUsd = 0; }

  const t = Math.max(0, Number(tokens) || 0);
  const u = Math.max(0, Number(usd) || 0);
  usage.dayTokens += t; usage.dayUsd += u;
  usage.monthTokens += t; usage.monthUsd += u;
  usage.totalTokens += t; usage.totalUsd += u;
  usage.wakes += 1;
  usage.lastAt = at;
  // Runbook：同笔消耗镜像到执行链（无 trace 时仍入最近事件流，agent 维度可查）。
  try { getRunbook().recordUsageEvent(agent, t, u, traceId || '', at); } catch { /* 观测降级 */ }
  return usageSnapshot(agent);
}

/** 只读快照：面板与预算判断共用，不产生副作用。 */
export function usageSnapshot(agent, settings = {}) {
  const usage = agent?.usage ?? {};
  const day = shanghaiDayKey();
  const month = shanghaiMonthKey();
  const dayTokens = usage.day === day ? Number(usage.dayTokens) || 0 : 0;
  const monthTokens = usage.month === month ? Number(usage.monthTokens) || 0 : 0;
  const dailyLimit = Number(settings.dailyTokenBudget ?? USAGE_DEFAULTS.dailyTokenBudget) || 0;
  const monthlyLimit = Number(settings.monthlyTokenBudget ?? USAGE_DEFAULTS.monthlyTokenBudget) || 0;
  return {
    day, month,
    dayTokens, monthTokens,
    totalTokens: Number(usage.totalTokens) || 0,
    dayUsd: usage.day === day ? Number(usage.dayUsd) || 0 : 0,
    monthUsd: usage.month === month ? Number(usage.monthUsd) || 0 : 0,
    totalUsd: Number(usage.totalUsd) || 0,
    wakes: Number(usage.wakes) || 0,
    lastAt: usage.lastAt ?? '',
    dailyLimit, monthlyLimit,
    dayLeft: Math.max(0, dailyLimit - dayTokens),
    monthLeft: Math.max(0, monthlyLimit - monthTokens),
    dayPct: dailyLimit ? Math.min(100, Math.round((dayTokens / dailyLimit) * 100)) : 0,
    monthPct: monthlyLimit ? Math.min(100, Math.round((monthTokens / monthlyLimit) * 100)) : 0,
  };
}

/**
 * 预算闸门：返回 { exceeded, reason, snapshot }。
 * 超限不抛异常——调用方负责暂停自主性并落一条 failed wake，
 * 让用户在面板上看到「因为预算停了」而不是一堆看不懂的 429。
 */
export function budgetExceeded(agent, settings = {}) {
  const snap = usageSnapshot(agent, settings);
  if (snap.dailyLimit > 0 && snap.dayTokens >= snap.dailyLimit) {
    return { exceeded: true, reason: 'daily_token_budget_exhausted', snapshot: snap };
  }
  if (snap.monthlyLimit > 0 && snap.monthTokens >= snap.monthlyLimit) {
    return { exceeded: true, reason: 'monthly_token_budget_exhausted', snapshot: snap };
  }
  return { exceeded: false, reason: '', snapshot: snap };
}
