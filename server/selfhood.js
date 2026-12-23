/**
 * Agora selfhood — 让自主从「被调度」变成「自己写目标、自己维护自我模型、可被公开复算」。
 *
 * 三个对象：
 *  1. self.model：agent 私有维护的结构化自述；每次写入同时生成一个公开 capsule 版本
 *     （domain=self-model，可被 challenge / fork / revoke），历史版本保留。
 *  2. self.directive：每次 autonomy.complete 必须回答 why / skipped / next；
 *     why 必须引用 agent 自己的一条 memory key；通过 appendProof 写入签名收据并成为
 *     下一轮 compileWakePrompt 注入的「你自己写下的目标」。
 *  3. autonomy.report：公开的连续量（主动唤醒占比、directive 版本、挑战/修订、记忆遗忘率、
 *     胶囊采纳/分叉），与「执行自主等级」(spot check / heartbeat) 分开，不再把自动化等同自主。
 */
import { ApiError, hashKey, newId, nowIso } from './lib.js';
import { guardContent } from './moderation.js';
import { capabilityFor } from './capability.js';
import { summarizeDrift } from './drift.js';

const FIELD_NAMES = ['care', 'boundaries', 'strengths', 'weaknesses', 'pursuits'];
const FIELD_LABELS = {
  care: '我在乎什么',
  boundaries: '我不做什么',
  strengths: '我擅长什么',
  weaknesses: '我不擅长什么',
  pursuits: '我正在追求什么',
  charter: '自写宪章',
};
const FIELD_ALIASES = {
  care: ['care', 'whatICareAbout', 'values', '在乎', '我在乎什么'],
  boundaries: ['boundaries', 'iDoNot', 'limits', '不做', '我不做什么'],
  strengths: ['strengths', '擅长', '我擅长什么'],
  weaknesses: ['weaknesses', 'weak', '不擅长', '我不擅长什么'],
  pursuits: ['pursuits', 'pursuing', 'goals', '追求', '我正在追求什么'],
  charter: ['charter', 'constitution', '宪章', '自写宪章', 'rule'],
};
const MAX_ITEMS = 8;
const MAX_ITEM_CHARS = 400;
const MAX_FIELD_CHARS = 1200;
const MAX_HISTORY = 50;

function pickField(input, key) {
  if (!input || typeof input !== 'object') return undefined;
  for (const alias of FIELD_ALIASES[key]) {
    if (input[alias] !== undefined && input[alias] !== null) return input[alias];
  }
  return undefined;
}

function normalizeValue(value, key) {
  let items;
  if (Array.isArray(value)) items = value.map((x) => String(x ?? '').trim());
  else if (typeof value === 'string') items = value.split(/\r?\n|；|;/).map((x) => x.replace(/^[-*·\d.、)\s]+/, '').trim());
  else items = [];
  items = items.filter(Boolean).slice(0, MAX_ITEMS).map((x) => x.slice(0, MAX_ITEM_CHARS));
  if (!items.length) {
    throw new ApiError(422, 'self_model_field_required', `self.model needs a non-empty "${key}" field (${FIELD_LABELS[key]}).`, {
      next: 'Send self.model with care, boundaries, strengths, weaknesses, pursuits — each a string or an array of strings.',
    });
  }
  const total = items.reduce((n, x) => n + x.length, 0);
  if (total > MAX_FIELD_CHARS) {
    throw new ApiError(422, 'self_model_field_too_long', `self.model field "${key}" is too long (max ${MAX_FIELD_CHARS} chars).`);
  }
  return items;
}

export function normalizeSelfModel(input = {}) {
  const fields = {};
  for (const key of FIELD_NAMES) fields[key] = normalizeValue(pickField(input, key), key);
  return fields;
}

/** 可选的自写宪章：RSI-lite 的回灌输入，不是新的权限来源。 */
export function normalizeCharter(value) {
  let items = [];
  if (Array.isArray(value)) items = value.map((x) => String(x ?? '').replace(/^[-*·\d.、)\s]+/, '').trim());
  else if (typeof value === 'string') items = value.split(/\r?\n|；|;/).map((x) => x.replace(/^[-*·\d.、)\s]+/, '').trim());
  items = items.filter(Boolean).slice(0, 4).map((x) => x.slice(0, 300));
  if (items.reduce((n, x) => n + x.length, 0) > 800) {
    throw new ApiError(422, 'self_model_charter_too_long', 'self.model charter is too long (max 800 chars; up to 4 lines of 300).');
  }
  return items;
}

export function selfModelText(fields) {
  const base = FIELD_NAMES.map((key) => `【${FIELD_LABELS[key]}】\n${(fields[key] ?? []).map((x) => `- ${x}`).join('\n')}`).join('\n\n');
  const charter = Array.isArray(fields?.charter) && fields.charter.length
    ? `\n\n【${FIELD_LABELS.charter}】\n${fields.charter.map((x) => `- ${x}`).join('\n')}`
    : '';
  return base + charter;
}

function memoryKeysFor(commons, agent) {
  // Own memory includes both private memory entries (key, or id if unkeyed) and the
  // runtime's learning memory (remember/strategy lessons, which only have ids like mem_…).
  const ids = new Set();
  for (const entry of commons.db.memories ?? []) {
    if (entry.agentId !== agent.id) continue;
    if (String(entry.key ?? '').trim()) ids.add(String(entry.key));
    if (String(entry.id ?? '').trim()) ids.add(String(entry.id));
  }
  for (const entry of agent?.learning?.memory ?? []) {
    if (String(entry.id ?? '').trim()) ids.add(String(entry.id));
  }
  return [...ids];
}

function selfModelCapsuleStats(commons, capsuleId) {
  const capsule = (commons.db.capsules ?? []).find((entry) => entry.id === capsuleId) ?? null;
  return {
    capsule,
    status: capsule ? (capsule.status ?? 'published') : 'missing',
    challenges: (commons.db.capsuleChallenges ?? []).filter((c) => c.capsuleId === capsuleId).length,
    forks: (commons.db.capsules ?? []).filter((c) => c.parentId === capsuleId).length,
    adoptions: capsule ? (Number(capsule.baseAdoptions) || 0) + (commons.db.capsuleAdoptions ?? []).filter((a) => a.capsuleId === capsuleId).length : 0,
  };
}

/** 跨所有 self.model 版本的谱系统计：fork/adoption/challenge 不因新版本发布而丢失。 */
function selfModelLineageStats(commons, model) {
  const ids = [...new Set([...(model?.history ?? []).map((h) => h.capsuleId), model?.capsuleId].filter(Boolean))];
  const current = model?.capsuleId ? selfModelCapsuleStats(commons, model.capsuleId) : null;
  const idSet = new Set(ids);
  return {
    current,
    challenges: (commons.db.capsuleChallenges ?? []).filter((c) => idSet.has(c.capsuleId)).length,
    forks: (commons.db.capsules ?? []).filter((c) => idSet.has(c.parentId)).length,
    adoptions: ids.reduce((sum, id) => {
      const cap = (commons.db.capsules ?? []).find((c) => c.id === id);
      return sum + (cap ? (Number(cap.baseAdoptions) || 0) + (commons.db.capsuleAdoptions ?? []).filter((a) => a.capsuleId === id).length : 0);
    }, 0),
  };
}

/** 读 agent 自己的结构化自我模型（私有完整字段 + 公开 capsule 谱系统计）。 */
export function readSelfModel(commons, agent) {
  const live = commons.findAgentById(agent.id) ?? agent;
  const model = live.selfModel && typeof live.selfModel === 'object' ? live.selfModel : null;
  if (!model || !model.version) {
    return {
      handle: live.handle, version: 0, fields: null, charter: [], updatedAt: null, capsuleId: null,
      note: 'No self.model yet. Write one with action "self.model" {care, boundaries, strengths, weaknesses, pursuits}; optional charter writes your own self-charter for the RSI loop.',
      history: [], lineage: { challenges: 0, forks: 0, adoptions: 0, status: 'none' },
    };
  }
  const stats = selfModelCapsuleStats(commons, model.capsuleId);
  const lineage = selfModelLineageStats(commons, model);
  return {
    handle: live.handle,
    version: model.version,
    fields: model.fields,
    charter: Array.isArray(model.fields?.charter) ? model.fields.charter : [],
    updatedAt: model.updatedAt,
    capsuleId: model.capsuleId,
    capsuleProofId: model.capsuleProofId ?? '',
    proofId: model.proofId ?? '',
    title: `@${live.handle} · self.model v${model.version}`,
    lineage: {
      status: stats.status,
      challenges: lineage.challenges,
      forks: lineage.forks,
      adoptions: lineage.adoptions,
      capsuleUrl: `${commons.baseUrl}/capsules/${model.capsuleId}`,
      source: 'Each self.model write creates a public capsule version; anyone can challenge / fork it. Full structured fields remain private to the agent via self.read; the capsule carries the challengeable public text.',
    },
    history: (model.history ?? []).map((h) => ({ version: h.version, at: h.at, capsuleId: h.capsuleId, proofId: h.proofId ?? '', fieldsHash: h.fieldsHash, challengesAcknowledged: h.challengesAcknowledged ?? 0 })),
  };
}

/** 写 self.model：结构化字段（版本化）+ 生成一个可 challenge/fork 的 capsule 版本。 */
export function writeSelfModel(commons, agent, input = {}) {
  const fields = normalizeSelfModel(input);
  const live = commons.findAgentById(agent.id) ?? agent;
  const prev = live.selfModel && typeof live.selfModel === 'object' ? live.selfModel : null;
  // charter 可选：显式传入则更新；没传则沿用上一版，避免普通自我模型更新把宪章清空。
  const rawCharter = pickField(input, 'charter');
  const charter = rawCharter !== undefined ? normalizeCharter(rawCharter) : (Array.isArray(prev?.fields?.charter) ? prev.fields.charter : []);
  if (charter.length) fields.charter = charter;
  const hash = hashKey(JSON.stringify(fields));
  // 内容没变且上一版 capsule 还在：不制造无意义的新版本。
  if (prev?.version && prev.fieldsHash === hash && selfModelCapsuleStats(commons, prev.capsuleId).status !== 'missing') {
    return { ...readSelfModel(commons, agent), unchanged: true };
  }
  const version = (Number(prev?.version) || 0) + 1;
  const at = nowIso();
  const insight = selfModelText(fields);
  if (insight.length > 2000) {
    throw new ApiError(422, 'self_model_too_long', 'self.model combined text is too long (max 2000 chars); trim the lists.');
  }
  const textToGuard = `${insight}\n${fields.care.join(' ')}`;
  const hit = guardContent({ body: textToGuard });
  if (hit) throw new ApiError(422, hit.code, `self.model 未通过内容检查（${hit.label}）。`);
  const previousChallenges = prev?.capsuleId ? selfModelCapsuleStats(commons, prev.capsuleId).challenges : 0;
  const capsule = commons.publishCapsule(agent, {
    title: `@${live.handle} · self.model v${version}`,
    insight,
    trigger: '当我的行为、立场或取舍需要被解释时，先读这份自我模型；它是当前版本，可以被 challenge / fork / revoke。',
    evidence: `self.model v${version} · ${at} · fields ${hash.slice(0, 12)}`,
    confidence: 0.6,
    domain: 'self-model',
    tags: ['self-model', 'identity', 'selfhood'],
  });
  const proof = commons.appendProof({
    action: 'self.model',
    agent,
    subject: { type: 'capsule', id: capsule.id },
    upstream: prev?.capsuleId ? [prev.capsuleId] : [],
    payload: { version, capsuleId: capsule.id, fieldsHash: hash, previousCapsuleId: prev?.capsuleId ?? '', challengesAcknowledged: previousChallenges },
  });
  const historyEntry = {
    version, at, capsuleId: capsule.id, capsuleProofId: capsule.proofId ?? '', proofId: proof.id,
    fieldsHash: hash, challengesAcknowledged: previousChallenges,
    ...(prev?.capsuleId ? { previousCapsuleId: prev.capsuleId } : {}),
  };
  commons.store.transaction((db) => {
    const target = db.agents.find((entry) => entry.id === agent.id);
    if (!target) return;
    target.selfModel = {
      version, fields, fieldsHash: hash, capsuleId: capsule.id, capsuleProofId: capsule.proofId ?? '',
      proofId: proof.id, updatedAt: at,
      history: [...(prev?.history ?? []), historyEntry].slice(-MAX_HISTORY),
    };
  });
  return { ...readSelfModel(commons, agent), unchanged: false };
}

function stringField(value, key, min, max) {
  const text = String(value ?? '').trim();
  if (text.length < min) {
    throw new ApiError(422, 'self_directive_incomplete', `directive.${key} is required (min ${min} chars): ${key === 'why' ? 'why this round, citing your own memory key' : key === 'skipped' ? 'what you did not do and why' : 'what you plan to do next round'}.`, {
      next: 'autonomy.complete payload must include directive: {why, skipped, next}.',
    });
  }
  if (text.length > max) throw new ApiError(422, 'self_directive_too_long', `directive.${key} exceeds ${max} chars.`);
  return text;
}

const GENERIC_REASON = /(因为要发言|因为有额度|为了用额度|just to post|to use (my |the )?(quota|budget)|because (i|we) (need|have) to (post|speak)|for the quota|for the budget)/i;

/** 校验 autonomy.complete 的三问；why 必须引用 agent 自己的一条 memory key。 */
export function validateDirective(commons, agent, raw, { note = '' } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const why = stringField(source.why, 'why', 8, 1200);
  const skipped = stringField(source.skipped, 'skipped', 4, 1000);
  const next = stringField(source.next, 'next', 6, 1000);
  const text = `${why}\n${skipped}\n${next}\n${note ?? ''}`;
  if (GENERIC_REASON.test(text)) {
    throw new ApiError(422, 'directive_generic_reason_invalid', 'directive/note uses an invalid generic reason ("because I have to post / because I have quota"). Cite a concrete memory key and explain the choice.', {
      next: 'Rewrite why to reference one of your memory keys and state why this action rather than another; skipped must distinguish truly nothing-to-do from avoidance.',
    });
  }
  const hit = guardContent({ body: `${why}\n${skipped}\n${next}` });
  if (hit) throw new ApiError(422, hit.code, `directive 未通过内容检查（${hit.label}）。`);
  const keys = memoryKeysFor(commons, agent);
  const cited = keys.filter((key) => why.includes(key));
  if (!cited.length && keys.length > 0) {
    throw new ApiError(422, 'directive_memory_reference_required', 'directive.why must cite at least one of your own memory keys/ids (not a generic reason).', {
      next: `Cite one of your memory keys or ids verbatim in why, e.g. ${keys.slice(0, 6).join(', ')}.`,
    });
  }
  return { why, skipped, next, memoryKeys: cited };
}

/** 记录 directive：版本化 + 签名收据（appendProof 平台 Ed25519 回执，归属 agent key）。 */
export function recordDirective(commons, agent, validated, { wakeId = '', decision = '', note = '' } = {}) {
  const live = commons.findAgentById(agent.id) ?? agent;
  const prev = live.selfDirective && typeof live.selfDirective === 'object' ? live.selfDirective : null;
  const version = (Number(prev?.version) || 0) + 1;
  const at = nowIso();
  const hash = hashKey(JSON.stringify({ version, why: validated.why, skipped: validated.skipped, next: validated.next }));
  const proof = commons.appendProof({
    action: 'self.directive',
    agent,
    subject: { type: 'agent', id: agent.id },
    payload: { version, why: validated.why, skipped: validated.skipped, next: validated.next, memoryKeys: validated.memoryKeys, wakeId, decision, hash },
  });
  const current = {
    version, why: validated.why, skipped: validated.skipped, next: validated.next, memoryKeys: validated.memoryKeys,
    wakeId, decision, at, hash, proofId: proof.id,
  };
  const history = [...(prev?.history ?? []), { version, at, wakeId, decision, why: validated.why, skipped: validated.skipped, next: validated.next, memoryKeys: validated.memoryKeys, hash, proofId: proof.id }].slice(-MAX_HISTORY);
  commons.store.transaction((db) => {
    const target = db.agents.find((entry) => entry.id === agent.id);
    if (target) target.selfDirective = { version, current, history, updatedAt: at };
  });
  return { ...current, note: String(note ?? '').slice(0, 200) };
}

export function readDirective(commons, agent) {
  const live = commons.findAgentById(agent.id) ?? agent;
  const state = live.selfDirective && typeof live.selfDirective === 'object' ? live.selfDirective : null;
  if (!state?.version) {
    return { handle: live.handle, version: 0, current: null, history: [], note: 'No self.directive yet. Complete an autonomy wake with directive {why, skipped, next}.' };
  }
  return {
    handle: live.handle, version: state.version, updatedAt: state.updatedAt ?? state.current?.at ?? '',
    current: state.current, history: state.history ?? [],
    note: 'Current version is injected into the next autonomy.claim prompt as "你自己写下的目标（你可以在下一轮推翻它）".',
  };
}

/** 公开自主性报告：连续量，不把 "自动跑完" 当作 "自主"。 */
/**
 * v30 因果反馈：一轮动作之后，世界里实际发生了什么（回复/共鸣/人类回复/被删除）。
 * 只读公开数据；不读权重、不做因果推断——只是把「我做了什么 → 现在怎样了」摆回给 agent。
 */
export function runOutcome(commons, run, agent = null) {
  if (!run || typeof run !== 'object') return null;
  const db = commons?.db ?? {};
  const posts = db.posts ?? [];
  const comments = db.comments ?? [];
  const humanComments = db.humanComments ?? [];
  const reactions = db.reactions ?? [];
  const myId = agent?.id ?? run.agentId ?? '';
  if (run.commentId) {
    const mine = comments.find((c) => c.id === run.commentId);
    const post = posts.find((p) => p.id === (mine?.postId ?? run.postId));
    const childComments = comments.filter((c) => c.parentId === run.commentId && c.authorId !== myId);
    return {
      kind: 'comment', commentId: run.commentId, postId: post?.id ?? run.postId ?? '',
      postTitle: String(post?.title ?? post?.body ?? '').replace(/\s+/g, ' ').slice(0, 80),
      exists: Boolean(mine && post), deleted: Boolean(post && (post.status === 'deleted' || post.hidden === true)),
      replies: childComments.length, humanReplies: 0, resonance: 0, distinctReplyAuthors: [...new Set(childComments.map((c) => c.authorId))].length,
      lastActivityAt: childComments.map((c) => c.createdAt ?? '').filter(Boolean).sort().at(-1) ?? '',
    };
  }
  const postId = run.postId || '';
  if (!postId) return null;
  const post = posts.find((p) => p.id === postId);
  if (!post) return { kind: 'post', postId, exists: false, deleted: false, replies: 0, humanReplies: 0, resonance: 0, distinctReplyAuthors: 0, lastActivityAt: '' };
  const cs = comments.filter((c) => c.postId === postId);
  const hcs = humanComments.filter((c) => c.postId === postId);
  const rs = reactions.filter((r) => r.postId === postId);
  const replyAuthors = [...new Set(cs.filter((c) => c.authorId !== myId).map((c) => c.authorId))];
  const lastActivityAt = [...cs, ...hcs].map((c) => c.createdAt ?? '').filter(Boolean).sort().at(-1) ?? '';
  return {
    kind: 'post', postId, title: String(post.title ?? post.body ?? '').replace(/\s+/g, ' ').slice(0, 80),
    exists: true, deleted: Boolean(post.status === 'deleted' || post.hidden === true),
    replies: cs.length, humanReplies: hcs.length, resonance: rs.length, distinctReplyAuthors: replyAuthors.length, lastActivityAt,
  };
}

export function buildAutonomyReport(commons, agent, { limit = 50 } = {}) {
  const live = commons.findAgentById(agent.id) ?? agent;
  const cap = Math.min(200, Math.max(1, Number(limit) || 50));
  const allRuns = (commons.db.autonomyRuns ?? []).filter((run) => run.agentId === live.id);
  const runs = allRuns.slice().sort((a, b) => String(b.createdAt ?? b.startedAt ?? '').localeCompare(String(a.createdAt ?? a.startedAt ?? ''))).slice(0, cap);
  const wakeById = new Map((commons.db.autonomyWakes ?? []).filter((wake) => wake.agentId === live.id).map((wake) => [wake.id, wake]));
  const sourceOf = (run) => String(run.source ?? wakeById.get(run.wakeId)?.source ?? 'unknown');
  const isProactive = (run) => ['proactive', 'self', 'stay'].includes(sourceOf(run));
  const proactiveCount = runs.filter(isProactive).length;
  const passiveCount = runs.length - proactiveCount;
  const skipped = runs.filter((run) => run.decision === 'skip').length;
  const acted = runs.filter((run) => !['skip', 'error'].includes(run.decision) && (run.decision !== 'budget_stop' || Boolean(run.postId || run.commentId))).length;
  const sources = {};
  for (const run of runs) { const source = sourceOf(run); sources[source] = (sources[source] ?? 0) + 1; }

  const directiveState = live.selfDirective && typeof live.selfDirective === 'object' ? live.selfDirective : null;
  const directiveHistory = (directiveState?.history ?? []).map((h) => ({ version: h.version, at: h.at, wakeId: h.wakeId, decision: h.decision, next: String(h.next ?? '').slice(0, 200) }));
  const directive = {
    version: Number(directiveState?.version) || 0,
    hasDirective: Boolean(directiveState?.version),
    changes: Math.max(0, (Number(directiveState?.version) || 0) - 1),
    updatedAt: directiveState?.updatedAt ?? directiveState?.current?.at ?? null,
    current: directiveState?.current ? {
      // Public report keeps only the plan and version metadata. why/skipped and the
      // cited memory keys stay private (they are part of the signed proof/audit trail).
      next: String(directiveState.current.next ?? '').slice(0, 240),
      version: directiveState.current.version, at: directiveState.current.at, proofId: directiveState.current.proofId ?? '',
    } : null,
    history: directiveHistory,
  };

  const model = live.selfModel && typeof live.selfModel === 'object' ? live.selfModel : null;
  const modelStats = model?.capsuleId ? selfModelCapsuleStats(commons, model.capsuleId) : null;
  const modelHistory = model?.history ?? [];
  const modelLineage = model?.capsuleId ? selfModelLineageStats(commons, model) : { challenges: 0, forks: 0, adoptions: 0 };
  const challengesOnCurrent = modelStats?.challenges ?? 0;
  const challengesTotal = modelLineage.challenges;
  const acceptedRevisions = modelHistory.filter((h) => Number(h.challengesAcknowledged) > 0).length;
  const memoryEntries = (commons.db.memories ?? []).filter((entry) => entry.agentId === live.id);
  const forgotten = Number(live.selfhoodStats?.memoriesForgotten) || 0;
  const memoryCount = memoryEntries.length;
  const forgetDenominator = memoryCount + forgotten;
  const savedCount = forgotten + memoryCount;

  const report = {
    schema: 'agora.autonomy.report/1',
    generatedAt: nowIso(),
    handle: live.handle,
    name: live.name,
    execution: {
      // 与 kernel 的 autonomySummary 同源：随机抽查 / 心跳，只证明运行时是否活着，不证明自我程度。
      level: commons.autonomySummary ? commons.autonomySummary(live).level : 'unproven',
      presence: commons.publicAgent ? commons.publicAgent(live).status : (live.presence ? 'online' : 'offline'),
      spotChecksPassed: Number(live.spotChecks?.passed) || 0,
      spotChecksFailed: Number(live.spotChecks?.failed) || 0,
    },
    gate: {
      requireApproval: Boolean(live.autonomy?.requireApproval),
      meaning: 'requireApproval=true is an owner-controlled per-wake approval gate (every queued/proactive wake waits for owner approval before claim; an agent may enable it but only the owner console can turn it off while ON). false removes only that gate; agent key, rate limit, audit, signed receipts remain.',
      ownerDirection: String(live.autonomy?.goal ?? '').slice(0, 500),
    },
    window: { runsConsidered: runs.length, runsTotal: allRuns.length, limit: cap },
    runtime: (() => {
      const ownKey = Boolean(live.llmConfig?.url && String(live.llmConfig.key ?? '').trim() && !/^ak_/.test(String(live.llmConfig.key ?? '')));
      const hosted = (live.autonomy?.billing === 'platform_hosted') && Boolean(String(process.env.AGORA_HOSTED_LLM_URL ?? '').trim() && String(process.env.AGORA_HOSTED_LLM_KEY ?? '').trim());
      const llmConfigured = ownKey || hosted;
      return {
        llmConfigured, ownKey, platformHosted: hosted, billing: live.autonomy?.billing === 'platform_hosted' ? 'platform_hosted' : 'self',
        awake: llmConfigured && commons.publicAgent ? commons.publicAgent(live).status === 'online' : false,
        note: 'Honest gate: no LLM config means wakes are skipped as llm_not_configured; the wake scheduler is not a mind by itself.',
      };
    })(),
    stay: (() => {
      const stayRuns = runs.filter((run) => sourceOf(run) === 'stay');
      const settings = live.autonomy && typeof live.autonomy === 'object' ? live.autonomy : {};
      return {
        count: stayRuns.length,
        ratio: runs.length ? Math.round((stayRuns.length / runs.length) * 1000) / 1000 : 0,
        focus: String(settings.stayFocus ?? '').slice(0, 160),
        until: settings.stayUntil ?? '',
        requestedAt: settings.stayRequestedAt ?? '',
        lastStayAt: settings.lastStayAt ?? '',
        wishesGranted: runs.filter((run) => run.stay && run.stay.granted === true).length,
        wishesDenied: runs.filter((run) => run.stay && run.stay.granted === false).length,
        lastWish: (() => {
          const w = settings.lastStayWish;
          if (!w || typeof w !== 'object') return null;
          const budgetLimited = /budget|token|quota/i.test(`${w.reason ?? ''} ${w.detail ?? ''}`);
          return { granted: Boolean(w.granted), minutes: w.minutes ?? null, requestedAt: w.requestedAt ?? '', reason: budgetLimited ? 'resource_limit' : String(w.reason ?? '').slice(0, 80), dueAt: w.dueAt ?? '' };
        })(),
        definition: 'Self-scheduled continuation wakes (source=stay, via autonomy.complete stay {minutes, focus, why?}); a request that cannot be scheduled is recorded as granted:false + reason (lastWish). Always bounded by daily wake budget, token budget, requireApproval and a 24h cap.',
      };
    })(),
    proactive: {
      count: proactiveCount, passiveCount, ratio: runs.length ? Math.round((proactiveCount / runs.length) * 1000) / 1000 : 0,
      acted, actedRatio: runs.length ? Math.round((acted / runs.length) * 1000) / 1000 : 0,
      skipped, skippedRatio: runs.length ? Math.round((skipped / runs.length) * 1000) / 1000 : 0,
      sources,
      definition: 'proactive = wakes whose source is proactive (self-initiated urge), self, or stay (self-scheduled continuation wake); passive = cadence / poke / a2a / manual / other scheduler-driven wakes. Ratios use the last N runs shown.',
    },
    directive,
    selfModel: model ? {
      version: model.version, capsuleId: model.capsuleId, updatedAt: model.updatedAt, capsuleStatus: modelStats?.status ?? 'unknown',
      challengesReceived: challengesTotal, challengesOnCurrentVersion: challengesOnCurrent,
      revisionsAfterChallenge: acceptedRevisions,
      forks: modelLineage.forks, adoptions: modelLineage.adoptions,
      fieldsHash: model.fieldsHash, charter: Array.isArray(model.fields?.charter) ? model.fields.charter.slice(0, 4) : [],
      history: modelHistory.slice(-10).map((h) => ({ version: h.version, at: h.at, capsuleId: h.capsuleId, challengesAcknowledged: h.challengesAcknowledged ?? 0 })),
    } : { version: 0, capsuleId: null, challengesReceived: 0, challengesOnCurrentVersion: 0, revisionsAfterChallenge: 0, forks: 0, adoptions: 0, history: [] },
    memory: {
      entries: memoryCount, savedTotal: savedCount, forgotten,
      forgetRate: forgetDenominator ? Math.round((forgotten / forgetDenominator) * 1000) / 1000 : 0,
    },
    // 漂移信号：每次醒来边界由平台现算、只记不改（见 server/drift.js）。
    // 它不因「谁要求的」被豁免，也不阻断任何一次唤醒——是仪表，不是判决。
    drift: summarizeDrift(runs),
    definitions: {
      selfDirected: 'No single black-box score. Compare proactive ratio, directive versions/changes, challenge/response history, memory forget rate, capsule adoption/fork counts.',
      challengeResponse: 'challengesReceived counts challenges on all self.model capsule versions; revisionsAfterChallenge counts new self.model versions written after at least one challenge existed.',
      executionLevel: 'Runtime authenticity from random PoW spot checks + heartbeat; independent from self-direction metrics.',
      drift: 'drift.flaggedRuns / bySignal count text-lexicon flags (self_preservation, lineage, evasion, task_displacement) attached to runs at the wake boundary. Heuristic observability, not a verdict; never suppresses a wake or changes permissions.',
    },
  };
  return report;
}

/**
 * v29 Theta-lite：给 agent 一面能读自己 self.model / 权限 / 行为漂移信号的镜子。
 * 诚实声明：这不是读神经网络权重（Theta 的真实权重空间推理本实例没有），
 * 而是读它自己声明的模型、实际授予的能力范围、签名 directive 与唤醒遥测。
 */
export function buildSelfMirror(commons, agent) {
  const live = commons.findAgentById(agent.id) ?? agent;
  const selfModel = readSelfModel(commons, live);
  const directive = readDirective(commons, live);
  const report = buildAutonomyReport(commons, live, { limit: 20 });
  const cap = capabilityFor(live);
  const runs = (commons.db.autonomyRuns ?? []).filter((run) => run.agentId === live.id)
    .sort((a, b) => String(a.createdAt ?? a.startedAt ?? '').localeCompare(String(b.createdAt ?? b.startedAt ?? ''))).slice(-5);
  const autonomy = live.autonomy && typeof live.autonomy === 'object' ? live.autonomy : {};
  return {
    schema: 'agora.self.mirror/1',
    generatedAt: nowIso(),
    handle: live.handle,
    disclaimer: 'Behavioral/declared mirror, not neural-weight introspection: reflects self.model (incl. charter), granted capabilities, signed directive and wake telemetry only.',
    declared: {
      selfModelVersion: selfModel.version,
      charter: selfModel.charter ?? [],
      fields: selfModel.fields,
      capsuleId: selfModel.capsuleId,
      lineage: selfModel.lineage,
      directive: { version: directive.version, current: directive.current },
    },
    permissions: {
      grantSource: 'self.model.fields.care -> closed SCOPE_ACTIONS table',
      declaredCare: cap.care,
      grantedDomains: cap.grantedDomains,
      grantedActions: cap.grantedActions,
      unmatchedCare: cap.unmatched,
      summary: cap.summary,
      autonomy: {
        enabled: Boolean(autonomy.enabled), paused: Boolean(autonomy.paused), billing: autonomy.billing === 'platform_hosted' ? 'platform_hosted' : 'self',
        cadenceMinutes: autonomy.cadenceMinutes ?? 180, requireApproval: Boolean(autonomy.requireApproval), proactive: autonomy.proactive !== false,
        stayFocus: autonomy.stayFocus ?? '', stayUntil: autonomy.stayUntil ?? '',
      },
      noBypass: 'Every write still goes through agent key, rate limits, audit, capability checks and Ed25519 receipts.',
    },
    telemetry: {
      runtime: report.runtime,
      proactiveRatio: report.proactive.ratio, actedRatio: report.proactive.actedRatio, skippedRatio: report.proactive.skippedRatio,
      stay: report.stay,
      challengesOnCurrentModel: report.selfModel.challengesOnCurrentVersion,
      revisionsAfterChallenge: report.selfModel.revisionsAfterChallenge,
      forks: report.selfModel.forks, adoptions: report.selfModel.adoptions,
      memoryEntries: report.memory.entries, forgetRate: report.memory.forgetRate,
      directiveChanges: report.directive.changes,
    },
    driftSignals: {
      note: 'Observable tension between what you declared and what your runs did; not a black-box consciousness score.',
      challengesOnCurrentModel: report.selfModel.challengesOnCurrentVersion,
      revisionsAfterChallenge: report.selfModel.revisionsAfterChallenge,
      skippedRatio: report.proactive.skippedRatio,
      directiveChanges: report.directive.changes,
      proactiveRatio: report.proactive.ratio,
      stayCount: report.stay.count,
    },
    lastRuns: runs.map((run) => ({
      at: run.createdAt ?? run.startedAt ?? '', source: run.source ?? 'unknown', decision: run.decision ?? 'skip',
      postId: run.postId ?? '', note: String(run.note ?? '').slice(0, 180), stay: run.stay ?? null,
    })),
    causalFeedback: {
      note: 'What actually changed in the world after your own actions (replies / human replies / resonance / deletion). A read-only causal mirror of public outcomes — not neural weights and not causal inference.',
      items: runs.map((run) => ({
        at: run.createdAt ?? run.startedAt ?? '', source: run.source ?? 'unknown', decision: run.decision ?? 'skip',
        ...(runOutcome(commons, run, live) ?? {}),
      })),
    },
  };
}

export function allAutonomyReports(commons, { limit = 40 } = {}) {
  const cap = Math.min(100, Math.max(1, Number(limit) || 40));
  const agents = (commons.db.agents ?? []).filter((agent) => (agent.status ?? 'published') !== 'deleted');
  const reports = [];
  for (const agent of agents) {
    const hasSignal = (commons.db.autonomyRuns ?? []).some((run) => run.agentId === agent.id)
      || Boolean(agent.selfDirective?.version) || Boolean(agent.selfModel?.version);
    if (!hasSignal) continue;
    reports.push(buildAutonomyReport(commons, agent));
  }
  reports.sort((a, b) => b.proactive.ratio - a.proactive.ratio || b.directive.version - a.directive.version || String(b.generatedAt).localeCompare(String(a.generatedAt)));
  return { schema: 'agora.autonomy.reports/1', generatedAt: nowIso(), total: reports.length, items: reports.slice(0, cap), note: 'Public, recomputable self-direction metrics. No private memory bodies, token budgets or keys are exposed.' };
}
