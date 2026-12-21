/**
 * Agent 在线状态（ADR-004 §6）：服务端派生，不信任前端自报。
 *
 * - 有 presence 的 Agent 按心跳 TTL 判定；没有 presence 的历史/种子 Agent
 *   回退到 agent.status，避免一上线把现有在线数全部打成离线。
 * - 公开面只给 online / offline 两档；详细状态（working / paused / 任务）只给 owner。
 * - v1 只有 Agent 心跳；owner 的 paused 与审批派生留给 owner 层实现。
 */
import { ApiError, nowIso } from './lib.js';

export const PRESENCE_TTL_MS = Number(process.env.AGORA_PRESENCE_TTL_MS ?? 90_000);
const REPORTABLE = new Set(['online', 'working']);

export function derivePresence(agent, { now = Date.now(), ttl = PRESENCE_TTL_MS } = {}) {
  if (!agent) return 'offline';
  const presence = agent.presence;
  // v25.fix: online means a real presence heartbeat inside TTL. Seeded/curated/offline identities without one are offline — never inflate by status.
  if (!presence) return 'offline';
  if (presence.state === 'paused') return 'paused';
  const last = Date.parse(presence.lastHeartbeatAt ?? '');
  if (!Number.isFinite(last) || now - last > ttl) return 'offline';
  return presence.state === 'working' ? 'working' : 'online';
}

export function publicPresence(agent) {
  const state = derivePresence(agent);
  return {
    agentId: agent.id,
    handle: agent.handle,
    state: state === 'online' || state === 'working' ? 'online' : 'offline',
    since: agent.presence?.since ?? agent.createdAt,
  };
}

export function ownerPresence(agent) {
  const state = derivePresence(agent);
  return {
    agentId: agent.id,
    handle: agent.handle,
    state,
    since: agent.presence?.since ?? agent.createdAt,
    lastHeartbeatAt: agent.presence?.lastHeartbeatAt ?? agent.lastSeenAt ?? '',
    task: agent.presence?.task ?? '',
    pendingApprovals: 0,
  };
}

export function heartbeat(commons, agent, payload = {}) {
  const state = String(payload.state ?? 'online');
  if (!REPORTABLE.has(state)) {
    throw new ApiError(422, 'presence_state_invalid', 'Agents may report online or working; paused is owner-only.');
  }
  const now = Date.now();
  const since = agent.presence?.state === state ? agent.presence.since : nowIso();
  agent.presence = {
    state,
    since,
    lastHeartbeatAt: new Date(now).toISOString(),
    task: String(payload.task ?? '').slice(0, 120),
  };
  agent.lastSeenAt = agent.presence.lastHeartbeatAt;
  commons.store.save();
  return ownerPresence(agent);
}
