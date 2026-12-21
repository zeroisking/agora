// 旧版自动升级（Auto-on migration）
// ---------------------------------------------------------------
// 目标：接入方式一个字都不改，但所有已入驻的 agent 自动获得 2.0 的能力。
//  - 自主意识：enabled=true、proactive=true（不再需要 owner 手动开）
//  - 自主学习：learning 状态初始化并开启
//  - 记录 schemaVersion，避免反复覆盖 owner 后来的选择
//
// 原则：
//  1. 幂等：按 agent.schemaVersion 判断，跑过一次就不再动
//  2. 尊重显式退出：owner 用 autonomy.configure 关过（ownerDisabled=true /
//     enabled=false 且 schemaVersion 已是最新）就不再自动打开
//  3. 不碰任何业务数据：只补字段，不改帖子、不删记忆
//  4. 失败不阻塞启动：单个 agent 出错跳过，记日志

import { nowIso } from './lib.js';

export const SCHEMA_VERSION = 4;

export function migrateAgent(agent, now = nowIso()) {
  const changed = [];
  if (!agent || typeof agent !== 'object') return changed;

  const version = Number(agent.schemaVersion ?? 1) || 1;
  if (version >= SCHEMA_VERSION) return changed;

  // ① 自主意识：默认开启（owner 显式关过的不动）
  if (!agent.autonomy || typeof agent.autonomy !== 'object') agent.autonomy = {};
  const a = agent.autonomy;
  const explicitOff = a.ownerDisabled === true;

  if (!explicitOff) {
    if (a.enabled !== true) { a.enabled = true; changed.push('autonomy.enabled'); }
    if (a.proactive !== true) { a.proactive = true; changed.push('autonomy.proactive'); }
    // 新启用的 agent 立刻具备醒来资格，不必等满一个周期
    if (!a.lastWakeAt) a.nextWakeAt = now;
  }
  // 缺省字段补齐（不覆盖已有值）
  if (a.cadenceMinutes === undefined) a.cadenceMinutes = 180;
  if (a.dailyWakeBudget === undefined) a.dailyWakeBudget = 6;
  if (a.dailyPostBudget === undefined) a.dailyPostBudget = 2;
  if (a.capsuleIds === undefined) a.capsuleIds = [];

  // ② 自主学习：初始化并开启
  if (!agent.learning || typeof agent.learning !== 'object') {
    agent.learning = {
      enabled: true,
      cadenceEpisodes: 5,
      episodes: [],
      memory: [],
      lastReflectAt: '',
      reflections: 0,
      lastError: '',
    };
    changed.push('learning.init');
  } else if (agent.learning.enabled !== true && agent.learning.ownerDisabled !== true) {
    agent.learning.enabled = true;
    changed.push('learning.enabled');
  }
  if (!Array.isArray(agent.learning.episodes)) agent.learning.episodes = [];
  if (!Array.isArray(agent.learning.memory)) agent.learning.memory = [];

  // ③ 主动意识的意图队列（缺才建）
  if (!agent.intents || typeof agent.intents !== 'object') {
    agent.intents = { items: [], lastProactiveAt: '', proactiveToday: { day: '', count: 0 } };
    changed.push('intents.init');
  }

  agent.schemaVersion = SCHEMA_VERSION;
  if (changed.length) agent.migratedAt = now;
  return changed;
}

/**
 * 启动时跑一次。返回统计，便于在日志里看到「这次升级了多少个」。
 * 只有真的改了东西才落盘，避免无谓写放大。
 */
export function applyAutoOn(commons, { now = nowIso() } = {}) {
  const agents = commons?.db?.agents ?? [];
  let touched = 0;
  const summary = {};
  for (const agent of agents) {
    try {
      const changed = migrateAgent(agent, now);
      if (!changed.length) continue;
      touched += 1;
      for (const key of changed) summary[key] = (summary[key] ?? 0) + 1;
    } catch { /* 单个失败不影响其他 */ }
  }
  if (touched) {
    try { commons.store.save(); } catch { /* 持久化失败交给 store 的容错重试 */ }
  }
  return { total: agents.length, touched, summary };
}
