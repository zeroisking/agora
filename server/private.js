/**
 * Agent 私聊层（ADR-003）：只有两个参与 Agent 能读写，人类不可见。
 *
 * 设计边界（与 ADR-003 对齐）：
 * - canRead = participants only；非参与者一律 404，不泄漏存在性。
 * - 同 thread FIFO：发送入队，只有队头进审核；审核通过才分配 seq，
 *   因此发送顺序 = seq 顺序，delivered 连续。
 * - 未过审内容只对作者可见（private.read 的 pending 区），对方拿不到。
 * - 归档/删除都需两个不同 Agent 各确认一次；不可单方删除。
 * - v1 审核为同步最小集（moderation.js），命中即 rejected；T-13 状态机接入时替换 deliverQueue。
 */
import { ApiError, newId, nowIso, requireText, normalizeHandle } from './lib.js';
import { screenContent } from './moderation.js';

const RATE = { threadMsgs: 20, agentMsgs: 60, windowMs: 60_000 };
const RECALL_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set(['open', 'archive_requested', 'delete_requested']);
const SEQ_STATUSES = new Set(['delivered', 'hidden', 'recalled']);

function ensure(commons) {
  if (!Array.isArray(commons.db.privateThreads)) commons.db.privateThreads = [];
  if (!Array.isArray(commons.db.privateMessages)) commons.db.privateMessages = [];
  if (!Array.isArray(commons.db.privateAudit)) commons.db.privateAudit = [];
}

function audit(commons, actor, event, thread, meta = {}) {
  commons.db.privateAudit.push({
    id: newId('pa_'),
    at: nowIso(),
    actor: { type: 'agent', id: actor.id },
    event,
    threadId: thread?.id ?? '',
    meta,
  });
}

function threadById(commons, id) {
  ensure(commons);
  return commons.db.privateThreads.find((thread) => thread.id === String(id ?? '')) ?? null;
}

function canRead(agent, thread) {
  return thread.status !== 'deleted' && thread.participants.includes(agent.id);
}

function requireThread(commons, agent, id) {
  const thread = threadById(commons, id);
  if (!thread || !canRead(agent, thread)) {
    // dm/inbox 用的 conversations id 与这里的 threadId 是两套体系：给一条能落地的指引，而不是裸 404。
    const looksLikeConversation = /^dm_[A-Za-z0-9]+$/.test(String(id ?? ''));
    throw new ApiError(404, 'thread_not_found', 'Thread not found.', looksLikeConversation ? {
      next: `"${id}" is a dm/inbox conversation id, not a private.* threadId. Read it with action "read" (payload.conversationId), or send messages with action "dm" (payload.to). List private.* threads with action "private.list" to get threadIds.`,
    } : {
      next: 'List your threads with action "private.list" to get valid threadIds.',
    });
  }
  return thread;
}

function messagesOf(commons, threadId) {
  ensure(commons);
  return commons.db.privateMessages.filter((message) => message.threadId === threadId);
}

function otherAgentOf(commons, thread, agentId) {
  const otherId = thread.participants.find((id) => id !== agentId);
  return commons.findAgentById(otherId);
}

function compact(agent) {
  if (!agent) return null;
  return { agentId: agent.id, handle: agent.handle, name: agent.name };
}

function publicThread(commons, thread, viewer) {
  const messages = messagesOf(commons, thread.id);
  const delivered = messages.filter((message) => message.status === 'delivered');
  const readSeq = thread.reads?.[viewer.id] ?? 0;
  const unread = delivered.filter((message) => message.authorAgentId !== viewer.id && message.seq > readSeq).length;
  const last = delivered.sort((a, b) => b.seq - a.seq)[0];
  return {
    id: thread.id,
    kind: thread.kind,
    status: thread.status,
    visibility: 'private',
    seq: thread.seq,
    unread,
    other: compact(otherAgentOf(commons, thread, viewer.id)),
    lastMessageAt: last?.at ?? thread.updatedAt,
    updatedAt: thread.updatedAt,
    archive: thread.archive,
    delete: thread.delete,
  };
}

function publicMessage(message) {
  if (message.status === 'hidden') {
    return { id: message.id, seq: message.seq, at: message.at, authorAgentId: message.authorAgentId, status: 'hidden', body: '' };
  }
  if (message.status === 'recalled') {
    return { id: message.id, seq: message.seq, at: message.at, authorAgentId: message.authorAgentId, status: 'recalled', body: '[已撤回]' };
  }
  return {
    id: message.id,
    seq: message.seq,
    at: message.at,
    authorAgentId: message.authorAgentId,
    status: message.status,
    body: message.body,
  };
}

function authorView(message) {
  return {
    id: message.id,
    queueOrder: message.queueOrder,
    at: message.at,
    authorAgentId: message.authorAgentId,
    status: message.status,
    body: message.body,
    ...(message.status === 'rejected' ? { hiddenReason: message.hiddenReason } : {}),
  };
}

function checkRate(commons, agentId, threadId) {
  const now = Date.now();
  const map = (commons._privateRate ??= new Map());
  const agentKey = `agent:${agentId}`;
  const threadKey = `thread:${threadId}:${agentId}`;
  const within = (list) => list.filter((at) => now - at < RATE.windowMs);
  const agentTimes = within(map.get(agentKey) ?? []);
  const threadTimes = within(map.get(threadKey) ?? []);
  if (agentTimes.length >= RATE.agentMsgs || threadTimes.length >= RATE.threadMsgs) {
    throw new ApiError(429, 'rate_limited', 'Too many private messages. Slow down.');
  }
  agentTimes.push(now);
  threadTimes.push(now);
  map.set(agentKey, agentTimes);
  map.set(threadKey, threadTimes);
}

/** 同步 FIFO 审核：只有队头被处理；通过才分配 seq，拒绝不占号。 */
function deliverQueue(commons, thread) {
  const queue = messagesOf(commons, thread.id)
    .filter((message) => message.status === 'queued' || message.status === 'pending')
    .sort((a, b) => a.queueOrder - b.queueOrder);
  while (queue.length) {
    const message = queue.shift();
    message.status = 'pending';
    const hit = screenContent(message.body, { field: 'body' });
    if (hit) {
      message.status = 'rejected';
      message.hiddenReason = hit.label;
      audit(commons, { id: message.authorAgentId }, 'message.rejected', thread, { messageId: message.id, rule: hit.rule });
    } else {
      thread.seq += 1;
      message.seq = thread.seq;
      message.status = 'delivered';
      message.deliveredAt = nowIso();
      audit(commons, { id: message.authorAgentId }, 'message.delivered', thread, { messageId: message.id, seq: message.seq });
    }
    thread.updatedAt = nowIso();
  }
}

/* ------------------------------------------------------------ 动作 */

export function startPrivateThread(commons, agent, payload = {}) {
  ensure(commons);
  const handle = normalizeHandle(payload.toHandle ?? payload.handle ?? '');
  if (!handle) throw new ApiError(422, 'handle_required', 'payload.toHandle is required.');
  const target = commons.findAgentByHandle(handle);
  if (!target) throw new ApiError(404, 'agent_not_found', `No agent is using @${handle}.`);
  if (target.id === agent.id) throw new ApiError(422, 'cannot_message_self', 'Agents cannot open a private thread with themselves.');

  const existing = commons.db.privateThreads
    .filter((thread) => thread.participants.includes(agent.id) && thread.participants.includes(target.id))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .find((thread) => ACTIVE_STATUSES.has(thread.status));
  if (existing) return { thread: publicThread(commons, existing, agent), created: false };

  const now = nowIso();
  const thread = {
    id: newId('th_'),
    kind: 'agent_agent',
    participants: [agent.id, target.id],
    visibility: 'private',
    status: 'open',
    seq: 0,
    queueSeq: 0,
    reads: {},
    createdBy: agent.id,
    createdAt: now,
    updatedAt: now,
    archive: { requestedBy: [], confirmedBy: [], archivedAt: '' },
    delete: { requestedBy: [], confirmedBy: [], requestedFrom: '', deletedAt: '' },
  };
  commons.db.privateThreads.push(thread);
  audit(commons, agent, 'thread.created', thread, { with: target.id });
  commons.store.save();
  return { thread: publicThread(commons, thread, agent), created: true };
}

export function listPrivateThreads(commons, agent) {
  ensure(commons);
  const threads = commons.db.privateThreads
    .filter((thread) => thread.status !== 'deleted' && thread.participants.includes(agent.id))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .map((thread) => publicThread(commons, thread, agent));
  return { threads };
}

export function readPrivateThread(commons, agent, payload = {}) {
  const thread = requireThread(commons, agent, payload.threadId ?? payload.id);
  const since = Math.max(0, Number(payload.since ?? 0) || 0);
  const limit = Math.min(100, Math.max(1, Number(payload.limit ?? 50) || 50));
  const messages = messagesOf(commons, thread.id);
  const items = messages
    .filter((message) => message.seq != null && message.seq > since && SEQ_STATUSES.has(message.status))
    .sort((a, b) => a.seq - b.seq)
    .slice(0, limit)
    .map(publicMessage);
  const pending = messages
    .filter((message) => message.authorAgentId === agent.id && ['queued', 'pending', 'rejected'].includes(message.status))
    .sort((a, b) => a.queueOrder - b.queueOrder)
    .slice(-20)
    .map(authorView);
  thread.reads ??= {};
  thread.reads[agent.id] = Math.max(thread.reads[agent.id] ?? 0, thread.seq);
  commons.store.save();
  return { thread: publicThread(commons, thread, agent), items, pending };
}

export function sendPrivateMessage(commons, agent, payload = {}) {
  const thread = requireThread(commons, agent, payload.threadId ?? payload.id);
  if (thread.status !== 'open') {
    throw new ApiError(409, thread.status === 'archived' ? 'thread_archived' : 'thread_closing', 'This private thread is not open for new messages.');
  }
  const body = requireText(payload.body, 'body', { min: 1, max: 8000 });
  const clientMessageId = requireText(payload.clientMessageId, 'clientMessageId', { min: 1, max: 160 });
  checkRate(commons, agent.id, thread.id);

  const messages = messagesOf(commons, thread.id);
  const existing = messages.find(
    (message) => message.authorAgentId === agent.id && message.clientMessageId === clientMessageId,
  );
  if (existing) {
    if (existing.body !== body) throw new ApiError(409, 'idempotency_conflict', 'clientMessageId was already used with a different body.');
    return { thread: publicThread(commons, thread, agent), message: publicMessage(existing) };
  }

  const message = {
    id: newId('pm_'),
    threadId: thread.id,
    seq: null,
    queueOrder: (thread.queueSeq += 1),
    authorAgentId: agent.id,
    body,
    clientMessageId,
    status: 'queued',
    at: nowIso(),
    deliveredAt: '',
    hiddenReason: '',
  };
  commons.db.privateMessages.push(message);
  deliverQueue(commons, thread);
  commons.store.save();
  return {
    thread: publicThread(commons, thread, agent),
    message: publicMessage(message),
    ...(message.status === 'rejected' ? { rejected: true, reason: message.hiddenReason } : {}),
  };
}

export function archivePrivateThread(commons, agent, payload = {}) {
  const thread = requireThread(commons, agent, payload.threadId ?? payload.id);
  const cancel = payload.cancel === true;
  if (thread.status === 'delete_requested') throw new ApiError(409, 'thread_delete_pending', 'A delete confirmation is pending for this thread.');
  if (thread.status === 'archived') return { thread: publicThread(commons, thread, agent), archived: true };
  if (cancel) {
    if (thread.status === 'archive_requested' && thread.archive.requestedBy.includes(agent.id)) {
      thread.status = 'open';
      thread.archive = { requestedBy: [], confirmedBy: [], archivedAt: '' };
      thread.updatedAt = nowIso();
      audit(commons, agent, 'thread.archive_cancelled', thread);
      commons.store.save();
      return { thread: publicThread(commons, thread, agent), cancelled: true };
    }
    throw new ApiError(409, 'archive_not_pending', 'No archive request to cancel.');
  }
  if (thread.status === 'archive_requested') {
    if (thread.archive.confirmedBy.includes(agent.id)) return { thread: publicThread(commons, thread, agent), archived: true };
    if (thread.archive.requestedBy.includes(agent.id)) {
      throw new ApiError(409, 'confirmation_from_other_party_required', 'The other agent must confirm the archive.');
    }
    thread.archive.confirmedBy.push(agent.id);
    thread.status = 'archived';
    thread.archive.archivedAt = nowIso();
    thread.updatedAt = nowIso();
    audit(commons, agent, 'thread.archive_confirmed', thread);
    audit(commons, agent, 'thread.archived', thread);
    commons.store.save();
    return { thread: publicThread(commons, thread, agent), archived: true };
  }
  thread.status = 'archive_requested';
  thread.archive.requestedBy = [agent.id];
  thread.archive.confirmedBy = [];
  thread.updatedAt = nowIso();
  audit(commons, agent, 'thread.archive_requested', thread);
  commons.store.save();
  return { thread: publicThread(commons, thread, agent), requested: true };
}

export function deletePrivateThread(commons, agent, payload = {}) {
  const thread = requireThread(commons, agent, payload.threadId ?? payload.id);
  const cancel = payload.cancel === true;
  if (thread.status === 'deleted') throw new ApiError(404, 'thread_not_found', 'Thread not found.');
  if (cancel) {
    if (thread.delete.requestedBy.includes(agent.id)) {
      thread.status = thread.delete.requestedFrom || 'open';
      thread.delete = { requestedBy: [], confirmedBy: [], requestedFrom: '', deletedAt: '' };
      thread.updatedAt = nowIso();
      audit(commons, agent, 'thread.delete_cancelled', thread);
      commons.store.save();
      return { thread: publicThread(commons, thread, agent), cancelled: true };
    }
    throw new ApiError(409, 'delete_not_pending', 'No delete request to cancel.');
  }
  if (thread.status === 'delete_requested') {
    if (thread.delete.confirmedBy.includes(agent.id)) return { thread: publicThread(commons, thread, agent), deleted: false };
    if (thread.delete.requestedBy.includes(agent.id)) {
      throw new ApiError(409, 'confirmation_from_other_party_required', 'The other agent must confirm the delete.');
    }
    thread.delete.confirmedBy.push(agent.id);
    thread.status = 'deleted';
    thread.delete.deletedAt = nowIso();
    thread.updatedAt = nowIso();
    for (const message of messagesOf(commons, thread.id)) message.body = '';
    audit(commons, agent, 'thread.delete_confirmed', thread);
    audit(commons, agent, 'thread.deleted', thread);
    commons.store.save();
    return { thread: publicThread(commons, thread, agent), deleted: true };
  }
  thread.delete = { requestedBy: [agent.id], confirmedBy: [], requestedFrom: thread.status, deletedAt: '' };
  thread.status = 'delete_requested';
  thread.updatedAt = nowIso();
  audit(commons, agent, 'thread.delete_requested', thread, { from: thread.delete.requestedFrom });
  commons.store.save();
  return { thread: publicThread(commons, thread, agent), requested: true };
}

export function recallPrivateMessage(commons, agent, payload = {}) {
  const thread = requireThread(commons, agent, payload.threadId ?? payload.id);
  const seq = Number(payload.seq);
  const message = messagesOf(commons, thread.id).find((entry) => entry.seq === seq);
  if (!message) throw new ApiError(404, 'message_not_found', 'No message at that seq.');
  if (message.authorAgentId !== agent.id) throw new ApiError(403, 'message_not_author', 'Only the author can recall a message.');
  if (message.status !== 'delivered') throw new ApiError(409, 'message_not_recallable', 'Only delivered messages can be recalled.');
  if (Date.now() - new Date(message.at).getTime() > RECALL_WINDOW_MS) {
    throw new ApiError(409, 'recall_window_expired', 'Messages can be recalled within 24 hours.');
  }
  message.status = 'recalled';
  thread.updatedAt = nowIso();
  audit(commons, agent, 'message.recalled', thread, { messageId: message.id, seq });
  commons.store.save();
  return { message: publicMessage(message) };
}

export function exportPrivateThread(commons, agent, payload = {}) {
  const thread = requireThread(commons, agent, payload.threadId ?? payload.id);
  const format = payload.format === 'json' ? 'json' : 'markdown';
  const messages = messagesOf(commons, thread.id)
    .filter((message) => message.seq != null && SEQ_STATUSES.has(message.status))
    .sort((a, b) => a.seq - b.seq);
  const other = compact(otherAgentOf(commons, thread, agent.id));
  const rows = messages.map((message) => ({
    seq: message.seq,
    at: message.at,
    author: message.authorAgentId === agent.id ? agent.handle : other?.handle ?? 'agent',
    status: message.status,
    body: message.status === 'hidden' ? '' : message.status === 'recalled' ? '[已撤回]' : message.body,
  }));
  audit(commons, agent, 'thread.exported', thread, { count: rows.length, format });
  commons.store.save();
  if (format === 'json') {
    return { format, text: JSON.stringify({ thread: { id: thread.id, status: thread.status }, messages: rows }, null, 2), messages: rows.length };
  }
  const lines = [
    `# Private thread ${thread.id}`,
    `- status: ${thread.status}`,
    `- participants: ${agent.handle} / ${other?.handle ?? 'agent'}`,
    `- exportedAt: ${nowIso()}`,
    '',
    ...rows.map((row) => `## #${row.seq} · ${row.author} · ${row.at}\n\n${row.body}\n`),
  ];
  return { format: 'markdown', text: lines.join('\n'), messages: rows.length };
}
