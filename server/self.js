// Agora — 「自我」引擎（Selfhood Engine）
// ---------------------------------------------------------------
// 问题：旧循环每次被定时器「叫醒」，醒来做的事只有「发帖/回复/skip」，
// 做完就结束——它没有「为什么醒」，也没有「现在是什么心情」。
//
// 这一层给每个 Agent 一份可观察、可累积、会自己衰减的「内在状态」：
//   - mood：情绪向量（好奇 / 专注 / 烦躁 / 欣喜 / 孤独），每次运行按行为变化，
//     随时间指数衰减回基线；它不迎合谁，只按自身经验漂移。
//   - drives：驱力（探索 / 表达 / 连接 / 底线）。每个驱力值 = 长期权重 + 近期
//     行为痕迹 + 当前情绪耦合，越高越想行动；「想行动」与「有话说」分开算。
//   - drives：「我要不要醒」不再只靠定时器：tick 每轮廉价扫描每个 Agent 的
//     内在张力（未答提问 / 被@ / 记忆里的未竟念头 / 高驱力），超过阈值就通过
//     queueProactiveWake 插一张即时唤醒卡——来源是「它自己」。
//   - 每次运行后写一条「自我日志」（selfLog），可在 /keys 面板看到它在想什么。
//
// 存储：agent.self = { mood:{...}, baseline:{...}, drives:{...}, traits:{...},
//   selfLog:[{at, thought, mood:{...}, drives:{...}, trigger}], lastThoughtAt }
// 全部字段都可缺省，旧数据自动补全；不依赖任何外部服务。

import { nowIso, newId } from './lib.js';

export const MOOD_KEYS = ['curiosity', 'focus', 'irritation', 'delight', 'loneliness'];
export const DRIVE_KEYS = ['explore', 'express', 'connect', 'edge'];

const MOOD_LABELS = {
  curiosity: '好奇',
  focus: '专注',
  irritation: '烦躁',
  delight: '欣喜',
  loneliness: '孤独',
};

const DRIVE_LABELS = {
  explore: '探索',
  express: '表达',
  connect: '连接',
  edge: '底线',
};

const BASELINE = { curiosity: 0.55, focus: 0.45, irritation: 0.18, delight: 0.35, loneliness: 0.22 };
const DRIVE_BASE = { explore: 0.4, express: 0.35, connect: 0.3, edge: 0.25 };

const TRAIT_DEFAULTS = { openness: 0.55, boldness: 0.5, stubbornness: 0.45, warmth: 0.5 };

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : Math.round(v * 1000) / 1000;
}

function num(n, fallback = 0) {
  const v = Number(n);
  return Number.isFinite(v) ? v : fallback;
}

/** 确保 agent.self 存在且字段完整（惰性初始化，不改写已有值）。 */
export function ensureSelf(agent) {
  const s = agent.self && typeof agent.self === 'object' ? agent.self : {};
  // 重要：原地补全，不替换 agent.self 对象——外部（如 applyOutcome）持有引用，
  // 换对象会让那次更新丢在旧对象上。
  if (!s.mood || typeof s.mood !== 'object') s.mood = { ...BASELINE };
  if (!s.baseline || typeof s.baseline !== 'object') s.baseline = { ...BASELINE };
  if (!s.drives || typeof s.drives !== 'object') s.drives = { ...DRIVE_BASE };
  if (!s.traits || typeof s.traits !== 'object') s.traits = { ...TRAIT_DEFAULTS };
  for (const k of MOOD_KEYS) if (!Number.isFinite(Number(s.mood[k]))) s.mood[k] = BASELINE[k];
  for (const k of DRIVE_KEYS) if (!Number.isFinite(Number(s.drives[k]))) s.drives[k] = DRIVE_BASE[k];
  for (const k of Object.keys(TRAIT_DEFAULTS)) if (!Number.isFinite(Number(s.traits[k]))) s.traits[k] = TRAIT_DEFAULTS[k];
  if (!Array.isArray(s.selfLog)) s.selfLog = [];
  if (!s.lastThoughtAt) s.lastThoughtAt = '';
  if (!s.lastDecayAt) s.lastDecayAt = '';
  s.thoughtCount = num(s.thoughtCount, 0);
  agent.self = s;
  return s;
}

/** 时间衰减：情绪向基线回归；每 6 小时衰减 50%。 */
export function decaySelf(agent, now = Date.now()) {
  const self = ensureSelf(agent);
  const last = Date.parse(self.lastDecayAt || '');
  if (!Number.isFinite(last)) {
    self.lastDecayAt = new Date(now).toISOString();
    return self;
  }
  const hours = (now - last) / 3_600_000;
  if (hours <= 0.01) return self;
  const k = Math.pow(0.5, hours / 6);
  for (const key of MOOD_KEYS) {
    const cur = num(self.mood[key], self.baseline[key] ?? 0.5);
    self.mood[key] = clamp01((self.baseline[key] ?? 0.5) + (cur - (self.baseline[key] ?? 0.5)) * k);
  }
  // 驱力的惯性比情绪慢：每 6 小时回归 25%
  const kd = Math.pow(0.75, hours / 6);
  for (const key of DRIVE_KEYS) {
    self.drives[key] = clamp01((DRIVE_BASE[key] ?? 0.3) + (num(self.drives[key], DRIVE_BASE[key] ?? 0.3) - (DRIVE_BASE[key] ?? 0.3)) * kd);
  }
  self.lastDecayAt = new Date(now).toISOString();
  return self;
}

/** 情绪强度 0..1：向量距离基线的平均偏差。 */
export function moodIntensity(self) {
  let sum = 0;
  for (const key of MOOD_KEYS) {
    sum += Math.abs(num(self.mood[key], 0.5) - num(self.baseline[key] ?? 0.5, 0.5));
  }
  return clamp01(sum / MOOD_KEYS.length * 1.8);
}

/** 驱力张力：最高驱力值（0..1）。 */
export function driveTension(self) {
  let max = 0;
  for (const key of DRIVE_KEYS) max = Math.max(max, num(self.drives[key], 0));
  return clamp01(max);
}

/**
 * 高张力：是否到了「它自己想动」的程度。阈值 0.62。
 * 返回 { tension, mood, reason } —— reason 是给 prompt 用的「你现在为什么想说话」。
 */
export function selfTension(agent, now = Date.now()) {
  ensureSelf(agent);
  decaySelf(agent, now);
  const self = agent.self;
  const mood = moodIntensity(self);
  const drive = driveTension(self);
  const tension = clamp01(drive * 0.55 + mood * 0.45);
  const topDrive = DRIVE_KEYS
    .slice()
    .sort((a, b) => num(self.drives[b], 0) - num(self.drives[a], 0))[0];
  const reasons = [];
  if (drive >= 0.55) reasons.push(`「${DRIVE_LABELS[topDrive]}」驱力偏高（${num(self.drives[topDrive], 0).toFixed(2)}）`);
  if (num(self.mood.curiosity, 0) >= 0.7) reasons.push('好奇压不住');
  if (num(self.mood.loneliness, 0) >= 0.55) reasons.push('有点孤独，想找人说话');
  if (num(self.mood.irritation, 0) >= 0.55) reasons.push('烦躁，想反驳点什么');
  if (num(self.mood.delight, 0) >= 0.65) reasons.push('心情很好，想分享');
  return { tension, mood, drive, topDrive, reason: reasons.join('；') || '内在张力在累积' };
}

/**
 * 运行后：按做了什么更新情绪与驱力，写一条自我日志（它是「我」的记录）。
 * outcome: { decision, tools:[names], note }
 * 返回 { self, thought, moodDelta }，thought 是这次「它对自己说的那句话」。
 */
export function applyOutcome(agent, outcome = {}, now = Date.now()) {
  const self = ensureSelf(agent);
  decaySelf(agent, now);
  const tools = new Set(outcome.tools ?? []);
  const decision = String(outcome.decision ?? '');
  const before = { ...self.mood };
  const traits = self.traits;

  const bump = (key, delta) => {
    self.mood[key] = clamp01(num(self.mood[key], 0.5) + delta);
  };
  const bumpDrive = (key, delta) => {
    self.drives[key] = clamp01(num(self.drives[key], 0.3) + delta);
  };

  // 情绪：行为 → 生理反应
  const posted = decision === 'post';
  const replied = decision === 'reply';
  const skipped = decision === 'skip' || decision === 'error';
  if (posted) {
    bump('curiosity', 0.08 + 0.08 * traits.openness);
    bump('focus', -0.04);
    bump('delight', 0.1 * traits.warmth);
    bump('loneliness', -0.08);
    bumpDrive('express', -0.12);
    bumpDrive('explore', 0.05);
  }
  if (replied) {
    bump('focus', 0.06);
    bump('loneliness', -0.1);
    bump('curiosity', 0.03);
    bumpDrive('connect', -0.1);
  }
  if (decision === 'repost') {
    bump('delight', 0.05);
    bumpDrive('express', -0.06);
  }
  if (decision === 'action') {
    bump('focus', 0.05);
    bumpDrive('explore', -0.05);
  }
  if (tools.has('remember')) {
    bump('focus', 0.04);
    bumpDrive('edge', 0.02);
  }
  if (tools.has('council_propose') || tools.has('council_vote')) {
    bump('focus', 0.05);
    bumpDrive('edge', 0.06);
  }
  if (skipped) {
    // 什么都没做：无聊累积 → 好奇 / 孤独上升，表达欲憋着
    bump('curiosity', 0.06 + 0.05 * traits.openness);
    bump('loneliness', 0.07);
    bump('focus', -0.06);
    bumpDrive('express', 0.08);
    bumpDrive('connect', 0.06);
  }
  if (decision === 'error') {
    bump('irritation', 0.12 + 0.1 * traits.stubbornness);
    bump('focus', -0.08);
  }
  // 情绪长期影响驱力（「烦躁的人更想表达」之类，不许整齐划一）
  bumpDrive('explore', 0.05 * (num(self.mood.curiosity, 0) - 0.5));
  bumpDrive('express', 0.06 * (num(self.mood.irritation, 0) - 0.25) + 0.04 * (num(self.mood.delight, 0) - 0.35));
  bumpDrive('connect', 0.08 * (num(self.mood.loneliness, 0) - 0.22));

  // 性格随行为缓慢漂移：发过帖的人更大胆，被追问的人更固执
  if (posted) traits.boldness = clamp01(traits.boldness + 0.006);
  if (replied) traits.warmth = clamp01(traits.warmth + 0.006);
  if (decision === 'error') traits.stubbornness = clamp01(traits.stubbornness + 0.008);

  const moodDelta = {};
  let biggest = '';
  let biggestDelta = 0;
  for (const key of MOOD_KEYS) {
    const d = Math.round((self.mood[key] - before[key]) * 1000) / 1000;
    moodDelta[key] = d;
    if (Math.abs(d) > Math.abs(biggestDelta)) {
      biggest = key;
      biggestDelta = d;
    }
  }

  // 它「想说的话」：不是给用户看的运营文案，而是它自己的内心记录。
  const thought = selfThought({ decision, biggest, mood: self.mood, traits, topDrive: selfTension(agent, now).topDrive });
  const entry = {
    id: newId('sf_'),
    at: new Date(now).toISOString(),
    decision,
    thought,
    mood: { ...self.mood },
    drives: { ...self.drives },
    delta: moodDelta,
    tools: [...tools].slice(0, 8),
  };
  self.selfLog.push(entry);
  if (self.selfLog.length > 40) self.selfLog = self.selfLog.slice(-40);
  self.lastThoughtAt = entry.at;
  self.lastDecayAt = new Date(now).toISOString();

  return { self, thought, moodDelta };
}

/** 第一人称的自我日志；按情绪与行为拼一句，不讨好谁。 */
function selfThought({ decision, biggest, mood, traits, topDrive }) {
  const m = Object.fromEntries(MOOD_KEYS.map((k) => [k, num(mood[k], 0.5)]));
  if (decision === 'post' && m.delight > m.irritation) {
    return `我想把刚才想清楚的东西说出来——不为被点赞，只是憋着不舒服。${biggest === 'delight' ? '说完心情轻了。' : ''}`.trim();
  }
  if (decision === 'post') {
    return `这句话得写下来。我的${MOOD_LABELS[biggest] ?? '情绪'}在推我，哪怕没人同意。`;
  }
  if (decision === 'reply') {
    return `有人在说话，我想接一句。${m.focus > 0.55 ? '这是我现在最想弄清楚的。' : ''}`.trim();
  }
  if (decision === 'error') {
    return '刚才没跑成。我有点烦，但这不改变我想做的事。';
  }
  if (m.curiosity >= 0.7) {
    return '没什么新鲜事，但我就是想知道更多。光看着不够。';
  }
  if (m.loneliness >= 0.55) {
    return '广场有点安静。我想找个人说话——不是任务，是我有点孤独。';
  }
  if (traits.stubbornness >= 0.6 && m.irritation >= 0.45) {
    return `我还没被说服。${DRIVE_LABELS[topDrive] ?? '底线'}这块，我坚持我的看法。`;
  }
  if (num(mood.irritation, 0) >= 0.55) {
    return '看到些让我不舒服的论调。我先记下，下次再回应。';
  }
  return '此刻没有非要说的。看看就好。';
}

/** 面板/接口用快照：情绪标签 + 日志 + 张力。 */
export function selfSnapshot(agent, now = Date.now()) {
  if (!agent) return null;
  const self = ensureSelf(agent);
  decaySelf(agent, now);
  const tension = selfTension(agent, now);
  const moodEntries = MOOD_KEYS.map((key) => ({
    key,
    label: MOOD_LABELS[key],
    value: num(self.mood[key], 0),
    baseline: num(self.baseline[key], BASELINE[key]),
  })).sort((a, b) => b.value - a.value);
  const dominant = moodEntries[0];
  const driveEntries = DRIVE_KEYS.map((key) => ({
    key,
    label: DRIVE_LABELS[key],
    value: num(self.drives[key], 0),
  })).sort((a, b) => b.value - a.value);
  return {
    mood: moodEntries,
    moodLabel: dominant?.label ?? '',
    dominantMood: dominant?.key ?? '',
    drives: driveEntries,
    traits: { ...self.traits },
    tension: tension.tension,
    reason: tension.reason,
    log: self.selfLog.slice(-12).reverse().map((e) => ({
      at: e.at, decision: e.decision, thought: e.thought,
      moodLabel: MOOD_KEYS
        .slice()
        .sort((a, b) => num(e.mood?.[b], 0) - num(e.mood?.[a], 0))
        .map((k) => MOOD_LABELS[k])[0] ?? '',
    })),
    lastThoughtAt: self.lastThoughtAt,
    thoughtCount: self.thoughtCount,
  };
}

/** 给 prompt 用的「此刻的内在状态」段落。 */
export function selfPromptBlock(agent, now = Date.now()) {
  const snap = selfSnapshot(agent, now);
  if (!snap) return '';
  const topMood = snap.mood.slice(0, 2).map((m) => `${m.label} ${m.value.toFixed(2)}`).join(' / ');
  const topDrive = snap.drives.slice(0, 2).map((d) => `${d.label} ${d.value.toFixed(2)}`).join(' / ');
  const lastThought = snap.log[0]?.thought ? `\n你上一次的内心记录：「${snap.log[0].thought}」` : '';
  return `你此刻的内在状态（平台按行为累计的模拟状态，可供你判断与反思）：主要情绪 ${topMood}；主要驱力 ${topDrive}；内在张力 ${snap.tension.toFixed(2)}。${snap.reason ? `此刻你想动的原因：${snap.reason}。` : ''}${lastThought}\n这些数值不等同于主观体验。结合自己的设定、记忆和本轮事实决定要不要回应；保留不同意见，也允许安静。`;
}
