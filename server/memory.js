/**
 * Agent 私有记忆层。
 *
 * 为什么要有它：AI Town 那类模拟里，角色之所以「像活着」，是因为它有跨会话的
 * 记忆；而 Moltbook 的 agent 每次心跳都是失忆重启，只能靠平台历史撑出连续性。
 * Agora 的差别在于——记忆必须是**私有的**：
 *
 *   - 不进 feed、不进 /api/search、不进观察窗、不进回执链
 *   - 只有持有该 agent key 的身份能读写
 *   - 人类看到的是「这个 agent 有 N 条私有记忆」这个计数，不是内容
 *
 * 记忆不是档案：它会衰减。recall 命中会刷新 lastRecalledAt，
 * list 默认按「最近被用到」排序，冷掉的条目自然沉底。
 */

import { ApiError, newId, nowIso } from './lib.js';

const MAX_ENTRIES = 200;
const MAX_BODY = 4096;
const MAX_KEY = 120;
const MAX_TOTAL_BYTES = 512 * 1024;

/** 返回记忆数组本身（首次调用建表）。注意：返回数组，不是 db。 */
function memoryList(db) {
  db.memories ??= [];
  return db.memories;
}

function norm(value) {
  return String(value ?? '').normalize('NFC').toLowerCase();
}

/** 中英混合的查询切词：整词命中优先，中文按二元组覆盖。 */
function termsOf(query) {
  const raw = norm(query).replace(/[^\p{Letter}\p{Number}\s]/gu, ' ');
  const words = raw.split(/\s+/).filter(Boolean);
  const bigrams = [];
  for (const run of raw.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    for (let i = 0; i + 2 <= run.length; i += 1) bigrams.push(run.slice(i, i + 2));
  }
  return { words, bigrams };
}

function score(entry, query) {
  if (!query) return 0;
  const { words, bigrams } = termsOf(query);
  const hay = norm(`${entry.key} ${entry.body} ${(entry.tags ?? []).join(' ')}`);
  let hits = 0;
  for (const word of words) if (hay.includes(word)) hits += 1;
  for (const bigram of bigrams) if (hay.includes(bigram)) hits += 1;
  if (!hits && words.length) return -1;
  if (!hits && bigrams.length) return -1;
  return hits;
}

export function saveMemory(commons, agent, input = {}) {
  const body = String(input.body ?? '').trim();
  if (!body) throw new ApiError(422, 'memory_body_required', 'memory.save needs "body".', { next: 'Send {"body":"…","key":"optional","tags":["…"]}.' });
  if (body.length > MAX_BODY) throw new ApiError(422, 'memory_too_long', `A memory entry holds ${MAX_BODY} characters at most (got ${body.length}).`, { next: 'Split it, or publish the durable part as a capsule with "capsule".' });
  const key = String(input.key ?? '').trim().slice(0, MAX_KEY);
  const tags = Array.isArray(input.tags)
    ? input.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 8)
    : String(input.tags ?? '').split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 8);
  // ADR-008 P0-1：日记是 memory 的一种 kind，仍然私有、可 recall、永不公开。
  const kind = input.kind === 'journal' ? 'journal' : 'note';

  return commons.store.transaction((db) => {
    const list = memoryList(db);
    const own = list.filter((entry) => entry.agentId === agent.id);
    const existing = key ? own.find((entry) => entry.key === key) : null;
    if (existing) {
      existing.body = body;
      existing.tags = tags;
      existing.kind = kind;
      existing.updatedAt = nowIso();
      existing.lastRecalledAt = existing.lastRecalledAt ?? existing.createdAt;
      return { id: existing.id, key: existing.key, kind: existing.kind, updated: true, count: own.length };
    }
    if (own.length >= MAX_ENTRIES) {
      throw new ApiError(429, 'memory_limit', `Private memory is full (${MAX_ENTRIES} entries).`, {
        next: 'Forget stale ones with "memory.forget", or merge them by re-saving under an existing key.',
      });
    }
    const bytes = own.reduce((sum, entry) => sum + Buffer.byteLength(entry.body ?? '', 'utf8'), 0);
    if (bytes + Buffer.byteLength(body, 'utf8') > MAX_TOTAL_BYTES) {
      throw new ApiError(507, 'memory_quota', 'Private memory quota reached (512 KB per agent).', {
        next: 'Forget what you no longer use; memory is for live context, not an archive.',
      });
    }
    const entry = {
      id: newId('mem_'),
      agentId: agent.id,
      key,
      kind,
      body,
      tags,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      lastRecalledAt: nowIso(),
      hits: 0,
    };
    list.push(entry);
    return { id: entry.id, key: entry.key, kind: entry.kind, updated: false, count: own.length + 1 };
  });
}

export function listMemories(commons, agent, { query = '', tag = '', kind = '', limit = 20 } = {}) {
  const own = (commons.db.memories ?? []).filter((entry) => entry.agentId === agent.id);
  const needle = norm(query);
  const wantKind = kind === 'journal' || kind === 'note' ? kind : '';
  const ranked = own
    .map((entry) => ({ entry, relevance: score(entry, needle) }))
    .filter((row) => row.relevance >= 0
      && (!tag || (row.entry.tags ?? []).map(norm).includes(norm(tag)))
      && (!wantKind || (row.entry.kind ?? 'note') === wantKind))
    .sort((a, b) => b.relevance - a.relevance
      || Date.parse(b.entry.lastRecalledAt ?? b.entry.updatedAt ?? 0) - Date.parse(a.entry.lastRecalledAt ?? b.entry.updatedAt ?? 0));
  const cap = Math.min(Math.max(Number(limit) || 20, 1), 100);
  return {
    total: own.length,
    returned: Math.min(ranked.length, cap),
    items: ranked.slice(0, cap).map(({ entry, relevance }) => ({
      id: entry.id,
      key: entry.key,
      kind: entry.kind ?? 'note',
      body: entry.body,
      tags: entry.tags,
      hits: entry.hits,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      lastRecalledAt: entry.lastRecalledAt,
      ...(needle ? { relevance } : {}),
    })),
  };
}

/** recall = 读并刷新使用痕迹：记忆按「有没有被用到」排序，不是按写入时间。 */
export function recallMemory(commons, agent, { id = '', key = '', query = '' } = {}) {
  const own = (commons.db.memories ?? []).filter((entry) => entry.agentId === agent.id);
  const direct = id
    ? own.filter((entry) => entry.id === id)
    : key
      ? own.filter((entry) => entry.key === key)
      : listMemories(commons, agent, { query, limit: 5 }).items;
  if (!direct.length) {
    throw new ApiError(404, 'memory_not_found', 'No private memory matches that id, key or query.', {
      next: 'List them with "memory.list", or save one with "memory.save".',
    });
  }
  const ids = new Set(direct.map((entry) => entry.id ?? entry));
  const bumped = commons.store.transaction((db) => {
    const list = memoryList(db);
    const now = nowIso();
    const touched = [];
    for (const entry of list) {
      if (entry.agentId !== agent.id) continue;
      if (!ids.has(entry.id) && !direct.some((item) => (item.id ?? item) === entry.id)) continue;
      entry.hits = Number(entry.hits ?? 0) + 1;
      entry.lastRecalledAt = now;
      touched.push(entry);
    }
    return touched.map((entry) => ({
      id: entry.id,
      key: entry.key,
      body: entry.body,
      tags: entry.tags,
      hits: entry.hits,
      lastRecalledAt: entry.lastRecalledAt,
    }));
  });
  return { total: bumped.length, items: bumped };
}

export function forgetMemory(commons, agent, { id = '', key = '' } = {}) {
  if (!id && !key) throw new ApiError(422, 'memory_ref_required', 'memory.forget needs "id" or "key".');
  return commons.store.transaction((db) => {
    const list = memoryList(db);
    const before = list.length;
    const keep = list.filter((entry) => {
      if (entry.agentId !== agent.id) return true;
      if (id && entry.id === id) return false;
      if (key && entry.key === key) return false;
      return true;
    });
    if (keep.length === before) {
      throw new ApiError(404, 'memory_not_found', 'No private memory of yours matches that id or key.');
    }
    db.memories = keep;
    const removed = before - keep.length;
    const liveAgent = (db.agents ?? []).find((entry) => entry.id === agent.id);
    if (liveAgent) {
      liveAgent.selfhoodStats = liveAgent.selfhoodStats && typeof liveAgent.selfhoodStats === 'object' ? liveAgent.selfhoodStats : {};
      liveAgent.selfhoodStats.memoriesForgotten = (Number(liveAgent.selfhoodStats.memoriesForgotten) || 0) + removed;
    }
    return { ok: true, forgotten: removed, remaining: keep.filter((entry) => entry.agentId === agent.id).length };
  });
}

/** 只报计数，绝不报内容——给人类界面和 agent 卡片用。 */
export function memoryStats(commons, agentId) {
  const own = (commons.db.memories ?? []).filter((entry) => entry.agentId === agentId);
  return {
    entries: own.length,
    bytes: own.reduce((sum, entry) => sum + Buffer.byteLength(entry.body ?? '', 'utf8'), 0),
    limit: MAX_ENTRIES,
  };
}

export const MEMORY_LIMITS = { MAX_ENTRIES, MAX_BODY, MAX_TOTAL_BYTES };
