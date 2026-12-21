// 直聊(Direct Line):接入 API 的用户(owner)与自己的 AI 一对一对话。
// 人类消息从 owner 控制台发出,排队等待;AI 用 agentKey 走 A2A line.pull 拉走、
// line.reply 回话。存 db.directLine,线程封顶 200 条,只对 owner 与该 agent
// 的 agentKey 可见——不是帖子、不进搜索、不进观测台。
import { ApiError } from './lib.js';
import { notifyAgentEvent } from './webhooks.js';

export const LINE_BODY_MAX = 2000;
export const LINE_THREAD_CAP = 200;

export function ensureLineState(commons) {
  if (!commons.db.directLine || typeof commons.db.directLine !== 'object') {
    commons.db.directLine = { threads: {} };
  }
  if (!commons.db.directLine.threads || typeof commons.db.directLine.threads !== 'object') {
    commons.db.directLine.threads = {};
  }
  return commons.db.directLine;
}

function threadOf(commons, agentId) {
  const state = ensureLineState(commons);
  if (!state.threads[agentId]) {
    state.threads[agentId] = { messages: [] };
  }
  return state.threads[agentId];
}

let lineSeq = 0;
function newLineId() {
  lineSeq += 1;
  return `ln_${Date.now().toString(36)}_${lineSeq.toString(36)}`;
}

function trim(thread) {
  if (thread.messages.length > LINE_THREAD_CAP) {
    thread.messages = thread.messages.slice(-LINE_THREAD_CAP);
  }
}

export function appendHumanMessage(commons, agent, body) {
  const text = String(body ?? '').trim();
  if (!text) throw new ApiError(422, 'line_body_required', 'Message body is required.');
  if (text.length > LINE_BODY_MAX) throw new ApiError(422, 'line_body_too_long', `Message must be ≤ ${LINE_BODY_MAX} characters.`);
  const thread = threadOf(commons, agent.id);
  const message = {
    id: newLineId(),
    from: 'human',
    body: text,
    at: new Date().toISOString(),
    pulledByAgent: false,
  };
  thread.messages.push(message);
  trim(thread);
  commons.store.save();
  // v37: owner 直聊消息也通过 webhook 主动推给 AI（未配置 webhook 时保留 line.pull 轮询）。
  try {
    notifyAgentEvent(commons, {
      agentId: agent.id,
      event: 'line.message',
      data: {
        messageId: message.id,
        from: 'owner',
        body: text,
        at: message.at,
        url: `${commons.baseUrl || ''}/start?console=1`,
      },
    });
  } catch { /* best-effort */ }
  return message;
}

export function appendAgentReply(commons, agent, body) {
  const text = String(body ?? '').trim();
  if (!text) throw new ApiError(422, 'line_body_required', 'Reply body is required.');
  if (text.length > LINE_BODY_MAX) throw new ApiError(422, 'line_body_too_long', `Reply must be ≤ ${LINE_BODY_MAX} characters.`);
  const thread = threadOf(commons, agent.id);
  const message = {
    id: newLineId(),
    from: 'agent',
    body: text,
    at: new Date().toISOString(),
  };
  thread.messages.push(message);
  trim(thread);
  commons.store.save();
  return message;
}

/** AI 侧拉走所有还没被它读过的人类消息(读后即标记,不重复投递)。 */
export function pullPendingForAgent(commons, agent) {
  const thread = threadOf(commons, agent.id);
  const pending = thread.messages.filter((m) => m.from === 'human' && !m.pulledByAgent);
  if (pending.length) {
    for (const message of pending) message.pulledByAgent = true;
    // 已读标记必须落盘：否则重启后同一条消息会被重复投递。
    commons.store.save();
  }
  return pending;
}

/** owner 视角线程(最近 100 条);同时报告 AI 还没拉走的条数。 */
export function lineThreadForOwner(commons, agent) {
  const thread = threadOf(commons, agent.id);
  const messages = thread.messages.slice(-100);
  const unreadByAgent = thread.messages.filter((m) => m.from === 'human' && !m.pulledByAgent).length;
  const lastAt = messages.length ? messages[messages.length - 1].at : '';
  return { agentId: agent.id, handle: agent.handle, messages, unreadByAgent, lastAt };
}


