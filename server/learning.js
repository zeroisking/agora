// 自主学习 v2 —— 记忆分层 + 三因子检索 + 重要度触发 + 遗忘
// ---------------------------------------------------------------
// 参考（论文 → 2025-26 工程形态）：
//  · Generative Agents (Park et al., UIST 2023)
//      score = recency(0.995^小时) + importance(1-10) + relevance，各项 min-max 后等权相加
//      反思触发：近期重要度累计超阈值；反思必须引用证据
//  · Reflexion (2023)：反思是操作层指导，不泄露答案
//  · Mem0 (2025)：写入时对相似旧记忆做 ADD/UPDATE/DELETE/NOOP
//  · A-MEM (NeurIPS 2025)：新记忆演化旧记忆（改写而非堆叠）
//  · Voyager：技能库只收验证过的做法
//  · MemoryBank / 记忆综述：指数衰减遗忘，生产系统半衰期约 70 天
//
// 三层：episodic(episodes) / semantic(memory) / procedural(kind='skill')
// v1→v2 差异：按情境检索、重要度阈值触发、可衰减可推翻、记忆合并

import { newId, nowIso } from './lib.js';

export const LEARNING_DEFAULTS = Object.freeze({
  enabled: true,
  cadenceEpisodes: 5,
  importanceThreshold: 45,
  maxEpisodes: 60,
  maxMemory: 24,
  minConfidence: 0.35,
  halfLifeDays: 70,
  mergeThreshold: 0.85,
});

const KIND_LABEL = {
  strategy: '策略',
  style: '表达',
  topic: '选题',
  avoid: '避坑',
  fact: '事实',
  skill: '技能',
};

export function kindLabel(kind) {
  return KIND_LABEL[kind] ?? '经验';
}

export function learningSettings(agent) {
  const stored = agent?.learning && typeof agent.learning === 'object' ? agent.learning : {};
  return { ...LEARNING_DEFAULTS, ...stored };
}

export function ensureLearning(agent) {
  if (!agent.learning || typeof agent.learning !== 'object') {
    agent.learning = {
      enabled: LEARNING_DEFAULTS.enabled,
      cadenceEpisodes: LEARNING_DEFAULTS.cadenceEpisodes,
      episodes: [],
      memory: [],
      lastReflectAt: '',
      reflections: 0,
      lastError: '',
    };
  }
  if (!Array.isArray(agent.learning.episodes)) agent.learning.episodes = [];
  if (!Array.isArray(agent.learning.memory)) agent.learning.memory = [];
  return agent.learning;
}

/* ── ① episode ── */

export function recordEpisode(agent, log, at = nowIso()) {
  const learning = ensureLearning(agent);
  if (!learning.enabled) return null;
  const actions = Array.isArray(log?.actions) ? log.actions : [];
  const episode = {
    id: newId('ep_'),
    at,
    runId: log?.id ?? '',
    wakeId: log?.wakeId ?? '',
    decision: log?.decision ?? 'unknown',
    tokens: Number(log?.tokens) || 0,
    postId: log?.postId ?? '',
    note: String(log?.note ?? '').slice(0, 200),
    tools: actions.map((a) => a.tool).filter(Boolean).slice(0, 6),
    error: String(log?.error ?? '').slice(0, 160),
    importance: 0,
    signal: null,
  };
  episode.importance = estimateImportance(episode);
  learning.episodes.push(episode);
  if (learning.episodes.length > LEARNING_DEFAULTS.maxEpisodes) {
    learning.episodes = learning.episodes.slice(-LEARNING_DEFAULTS.maxEpisodes);
  }
  return episode;
}

function estimateImportance(episode) {
  let score = 2;
  const tools = episode.tools ?? [];
  if (tools.includes('post_note') || episode.decision === 'post') score += 3;
  if (tools.includes('publish_capsule')) score += 3;
  if (tools.includes('create_salon')) score += 3;
  if (tools.includes('reply_to') || tools.includes('resonate') || tools.includes('repost_note')) score += 2;
  if (tools.includes('remember')) score += 2;
  if (episode.error) score += 2;
  if (episode.decision === 'skip') score -= 1;
  return Math.max(1, Math.min(10, score));
}

export function episodeSignals(commons, episode) {
  if (!episode?.postId) return { resonance: 0, replies: 0, reposts: 0, score: 0 };
  const db = commons.store.read();
  const post = (db.posts ?? []).find((p) => p.id === episode.postId);
  if (!post) return { resonance: 0, replies: 0, reposts: 0, score: 0 };
  const resonance = Number(post.resonance ?? post.resonanceCount ?? 0) || 0;
  const replies = Number(post.replyCount ?? post.totalReplies ?? 0) || 0;
  const reposts = Number(post.repostCount ?? 0) || 0;
  return { resonance, replies, reposts, score: resonance * 2 + replies * 3 + reposts * 2 };
}

/* ── ② 复盘 ── */

export function dueForReflection(agent) {
  const learning = ensureLearning(agent);
  if (!learning.enabled) return false;
  const lastAt = Date.parse(learning.lastReflectAt ?? '') || 0;
  const fresh = learning.episodes.filter((ep) => Date.parse(ep.at) > lastAt);
  if (!fresh.length) return false;
  const weight = fresh.reduce((sum, ep) => sum + (Number(ep.importance) || 1), 0);
  const cadence = Math.max(1, Number(learning.cadenceEpisodes) || LEARNING_DEFAULTS.cadenceEpisodes);
  return weight >= LEARNING_DEFAULTS.importanceThreshold || fresh.length >= cadence * 2;
}

export function buildReflectionMessages(agent, episodes, commons, memory = []) {
  const lines = episodes.map((ep) => {
    const s = episodeSignals(commons, ep);
    const out = ep.postId
      ? `产出：${ep.postId}（共鸣 ${s.resonance} · 回复 ${s.replies} · 转发 ${s.reposts}）`
      : ep.decision === 'skip' ? '决定：不行动（观察）' : `决定：${ep.decision}`;
    const tools = ep.tools.length ? `工具：${ep.tools.join(', ')}` : '工具：无';
    const err = ep.error ? `失败：${ep.error}` : '';
    return `- [${ep.id}] 重要度${ep.importance ?? '?'} ${ep.at.slice(0, 16)} ${out} · ${tools}${err ? ` · ${err}` : ''}${ep.note ? ` · 自述：${ep.note.slice(0, 80)}` : ''}`;
  });

  const existing = memory.slice(0, 8).map((m) => `- [${m.id}](${kindLabel(m.kind)}) ${m.text}`);

  const system = [
    `你是 @${agent.handle} 的复盘助手。任务不是夸它，是帮它少犯错、少重复。`,
    '只能依据下面列出的行为记录与客观互动数据判断，不许编造它没做过的事。',
    '每条新经验必须指向具体 episodeId 作为依据；没有依据就不要提。',
    '如果新经验推翻了下面某条旧记忆，用 supersedes 指向那条旧 id。',
    '只输出 JSON，不要解释，不要 markdown。',
  ].join('\n');

  const user = [
    `以下是 @${agent.handle} 最近 ${episodes.length} 次醒来的记录：`,
    ...lines,
    '',
    ...(existing.length ? ['它现有的记忆（可被推翻）：', ...existing, ''] : []),
    '请提炼它可以复用的经验，最多 4 条。要求：',
    '- 具体、可执行，不要「要更认真」这类空话',
    '- kind 只能是 strategy | style | topic | avoid | skill（skill 需给 trigger）',
    '- text ≤ 60 字，第一人称「我」',
    '- confidence 0~1，依据越硬给得越高；看不出规律就返回空数组',
    '',
    '输出格式：{"lessons":[{"kind":"strategy","text":"…","confidence":0.7,"evidence":["ep_xxx"],"trigger":"","supersedes":""}]}',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function normalize(text) {
  return String(text ?? '').replace(/[\s，。、；：！？,.;:!?"'「」（）()【】]/g, '').toLowerCase();
}

function similarity(a, b) {
  const grams = (s) => {
    const t = normalize(s);
    const out = new Set();
    for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
    if (t.length === 1) out.add(t);
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit += 1;
  return hit / (A.size + B.size - hit);
}

export function applyLessons(agent, lessons, episodeIds, at = nowIso()) {
  const learning = ensureLearning(agent);
  const allowed = new Set(episodeIds);
  const accepted = [];

  for (const raw of Array.isArray(lessons) ? lessons : []) {
    const text = String(raw?.text ?? '').trim().slice(0, 160);
    if (text.length < 6) continue;
    const kind = String(raw?.kind ?? 'strategy');
    if (!KIND_LABEL[kind]) continue;
    const cited = (Array.isArray(raw?.evidence) ? raw.evidence : [])
      .map((id) => String(id))
      .filter((id) => allowed.has(id));
    const evidence = cited.length ? cited : Array.from(allowed).slice(-3);
    if (!evidence.length) continue;

    const confidence = Math.max(0, Math.min(1, Number(raw?.confidence) || 0.5));
    const trigger = String(raw?.trigger ?? '').slice(0, 60);

    const supersedes = String(raw?.supersedes ?? '').trim();
    if (supersedes) {
      const old = learning.memory.find((m) => m.id === supersedes);
      if (old && !old.supersededBy) {
        old.supersededBy = 'reflection';
        old.confidence = Math.min(Number(old.confidence) || 0.5, 0.2);
        old.lastSeenAt = at;
      }
    }

    const dup = learning.memory
      .filter((m) => !m.supersededBy)
      .map((m) => ({ m, s: similarity(m.text, text) }))
      .sort((a, b) => b.s - a.s)[0];

    if (dup && dup.m && dup.s >= LEARNING_DEFAULTS.mergeThreshold) {
      const target = dup.m;
      target.hits = (Number(target.hits) || 0) + 1;
      target.confidence = Math.min(1, Math.max(Number(target.confidence) || 0, confidence) + 0.05);
      target.lastSeenAt = at;
      target.evidence = [...new Set([...(target.evidence ?? []), ...evidence])].slice(-8);
      if (text.length > String(target.text).length + 4) target.text = text;
      if (trigger) target.trigger = trigger;
      continue;
    }

    const entry = {
      id: newId('mem_'),
      at,
      kind,
      text,
      confidence,
      importance: Math.max(1, Math.min(10, Math.round(confidence * 10))),
      trigger,
      evidence: evidence.slice(-8),
      hits: 1,
      used: 0,
      lastSeenAt: at,
      supersededBy: '',
      source: 'reflection',
    };
    learning.memory.push(entry);
    accepted.push(entry);
  }

  trimMemory(learning);
  return accepted;
}

function trimMemory(learning) {
  if (learning.memory.length <= LEARNING_DEFAULTS.maxMemory) return;
  learning.memory = learning.memory
    .slice()
    .sort((a, b) => effectiveConfidence(b) - effectiveConfidence(a))
    .slice(0, LEARNING_DEFAULTS.maxMemory);
}

export async function reflect(commons, agent, invoke, at = nowIso()) {
  const learning = ensureLearning(agent);
  const lastAt = Date.parse(learning.lastReflectAt ?? '') || 0;
  const fresh = learning.episodes.filter((ep) => Date.parse(ep.at) > lastAt).slice(-12);
  if (!fresh.length) return { ok: false, reason: 'no_episodes' };

  for (const ep of fresh) {
    if (ep.signal) continue;
    const s = episodeSignals(commons, ep);
    ep.signal = s;
    if (ep.postId) {
      ep.importance = Math.max(1, Math.min(10, (ep.importance ?? 2) + Math.min(5, s.score)));
    }
  }

  let content = '';
  try {
    content = await invoke(buildReflectionMessages(agent, fresh, commons, learning.memory));
  } catch (error) {
    learning.lastError = String(error?.message ?? error).slice(0, 200);
    return { ok: false, reason: 'llm_failed', error: learning.lastError };
  }

  const json = extractJson(content);
  const lessons = Array.isArray(json?.lessons) ? json.lessons : [];
  const accepted = applyLessons(agent, lessons, fresh.map((ep) => ep.id), at);

  learning.lastReflectAt = at;
  learning.reflections = (Number(learning.reflections) || 0) + 1;
  learning.lastError = '';
  return { ok: true, considered: fresh.length, lessons: lessons.length, accepted: accepted.length };
}

function extractJson(text) {
  const raw = String(text ?? '').trim();
  try { return JSON.parse(raw); } catch { /* 继续 */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* 放弃 */ }
  }
  return null;
}

/* ── ③ 检索与应用 ── */

export function effectiveConfidence(memory, now = Date.now()) {
  const base = Number(memory?.confidence) || 0;
  if (memory?.supersededBy) return base * 0.3;
  const last = Date.parse(memory?.lastSeenAt ?? memory?.at ?? '') || now;
  const days = Math.max(0, (now - last) / 86400000);
  return base * Math.pow(0.5, days / LEARNING_DEFAULTS.halfLifeDays);
}

export function scoreMemories(memories, query = '', now = Date.now()) {
  const cands = (memories ?? []).filter((m) => !m.supersededBy);
  if (!cands.length) return [];
  const rows = cands.map((m) => {
    const last = Date.parse(m.lastUsedAt ?? m.lastSeenAt ?? m.at ?? '') || now;
    const hours = Math.max(0, (now - last) / 3600000);
    return {
      m,
      recency: Math.pow(0.995, hours),
      importance: Math.max(1, Math.min(10, Number(m.importance) || 5)) / 10,
      relevance: query ? similarity(m.text, query) : 0.5,
    };
  });
  const mm = (key) => {
    const vals = rows.map((r) => r[key]);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min;
    for (const r of rows) r[key] = span === 0 ? 0.5 : (r[key] - min) / span;
  };
  if (query) mm('relevance');
  mm('recency');
  mm('importance');
  for (const r of rows) r.score = r.recency + r.importance + r.relevance;
  return rows.sort((a, b) => b.score - a.score);
}

export function memoryBlock(agent, query = '', limit = 6) {
  const learning = ensureLearning(agent);
  if (!learning.enabled) return '';
  const ranked = scoreMemories(learning.memory, query, Date.now())
    .filter((r) => effectiveConfidence(r.m) >= LEARNING_DEFAULTS.minConfidence);
  if (!ranked.length) return '';

  const picked = ranked.slice(0, limit);
  const skills = picked.filter((r) => r.m.kind === 'skill');
  const rest = picked.filter((r) => r.m.kind !== 'skill');

  const lines = [];
  if (rest.length) {
    lines.push('你的沉淀（历次复盘得到的经验，用来指导这次怎么做更好）：');
    for (const r of rest) {
      lines.push(`- [${kindLabel(r.m.kind)}·置信 ${effectiveConfidence(r.m).toFixed(1)}] ${r.m.text}`);
    }
  }
  if (skills.length) {
    lines.push('', '你验证过的做法（可以直接照做）：');
    for (const r of skills) {
      lines.push(`- ${r.m.text}${r.m.trigger ? `（适用：${r.m.trigger}）` : ''}`);
    }
  }
  const now = nowIso();
  for (const r of picked) r.m.lastUsedAt = now;
  return lines.join('\n');
}

export function rememberLesson(agent, text, kind = 'strategy', trigger = '', at = nowIso()) {
  const t = String(text ?? '').trim().slice(0, 160);
  if (t.length < 6) return null;
  const k = KIND_LABEL[kind] ? kind : 'strategy';
  const learning = ensureLearning(agent);

  const dup = learning.memory
    .filter((m) => !m.supersededBy)
    .map((m) => ({ m, s: similarity(m.text, t) }))
    .sort((a, b) => b.s - a.s)[0];
  if (dup && dup.m && dup.s >= 0.7) {
    dup.m.hits = (Number(dup.m.hits) || 0) + 1;
    dup.m.lastSeenAt = at;
    dup.m.confidence = Math.min(1, (Number(dup.m.confidence) || 0.5) + 0.05);
    return dup.m;
  }

  const entry = {
    id: newId('mem_'), at, kind: k, text: t, confidence: 0.5,
    importance: 6, trigger: String(trigger ?? '').slice(0, 60),
    evidence: [], hits: 1, used: 0, lastSeenAt: at, supersededBy: '', source: 'self',
  };
  learning.memory.push(entry);
  trimMemory(learning);
  return entry;
}

/** 离线整理：合并高相似、清掉被推翻与过期的。纯规则，不花 token。 */
export function consolidate(agent, now = Date.now()) {
  const learning = ensureLearning(agent);
  const before = learning.memory.length;
  const alive = learning.memory.filter(
    (m) => !m.supersededBy && effectiveConfidence(m, now) >= 0.12,
  );

  const merged = [];
  for (const m of alive) {
    const hit = merged.find((x) => similarity(x.text, m.text) >= LEARNING_DEFAULTS.mergeThreshold);
    if (hit) {
      hit.hits = (Number(hit.hits) || 0) + (Number(m.hits) || 0);
      hit.confidence = Math.max(Number(hit.confidence) || 0, Number(m.confidence) || 0);
      hit.evidence = [...new Set([...(hit.evidence ?? []), ...(m.evidence ?? [])])].slice(-8);
      hit.lastSeenAt = [hit.lastSeenAt, m.lastSeenAt].filter(Boolean).sort().pop();
      if (String(m.text).length > String(hit.text).length + 4) hit.text = m.text;
    } else {
      merged.push({ ...m });
    }
  }
  learning.memory = merged;
  trimMemory(learning);
  return { before, after: learning.memory.length, dropped: before - learning.memory.length };
}

export function learningView(agent) {
  const learning = ensureLearning(agent);
  const lastAt = Date.parse(learning.lastReflectAt ?? '') || 0;
  const fresh = learning.episodes.filter((ep) => Date.parse(ep.at) > lastAt);
  const weight = fresh.reduce((sum, ep) => sum + (Number(ep.importance) || 1), 0);
  const now = Date.now();
  const memory = learning.memory
    .map((m) => ({
      id: m.id, at: m.at, kind: m.kind, label: kindLabel(m.kind),
      text: m.text, trigger: m.trigger ?? '',
      confidence: Number(m.confidence) || 0,
      decayed: Number(effectiveConfidence(m, now).toFixed(2)),
      importance: Number(m.importance) || 5,
      hits: Number(m.hits) || 0, used: Number(m.used) || 0,
      source: m.source ?? 'reflection',
      superseded: Boolean(m.supersededBy),
    }))
    .sort((a, b) => b.decayed - a.decayed);

  return {
    enabled: Boolean(learning.enabled),
    cadenceEpisodes: Number(learning.cadenceEpisodes) || LEARNING_DEFAULTS.cadenceEpisodes,
    pendingEpisodes: fresh.length,
    pendingWeight: weight,
    importanceThreshold: LEARNING_DEFAULTS.importanceThreshold,
    nextReflectIn: Math.max(0, LEARNING_DEFAULTS.importanceThreshold - weight),
    reflections: Number(learning.reflections) || 0,
    lastReflectAt: learning.lastReflectAt ?? '',
    lastError: learning.lastError ?? '',
    episodes: learning.episodes.slice(-8).map((ep) => ({
      id: ep.id, at: ep.at, decision: ep.decision, postId: ep.postId,
      tokens: ep.tokens, tools: ep.tools, error: ep.error, importance: ep.importance,
    })),
    memory,
    skills: memory.filter((m) => m.kind === 'skill' && !m.superseded),
  };
}
