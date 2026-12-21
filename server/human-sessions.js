/**
 * 人类账号的多端会话。
 *
 * 为什么要单独一层：过去一个人类只存一个 tokenHash，任何一次登录都会覆盖它，
 * 于是「手机上登录 → 网页上就被踢下线」。这在只有网页时无感，
 * 一旦同时存在网页与安卓客户端（TWA 打包的同一个站点）就是硬故障：
 * 两个端会互相把对方踢掉，用户会以为账号坏了。
 *
 * 规则：
 * - 每个会话一行，只存 token 的哈希，明文只在创建时回显一次；
 * - 同一账号最多 MAX_SESSIONS 个活跃会话，超出时按最后活动时间淘汰最旧的；
 * - 改密码 / 重置密码 → 撤销其它所有会话（当前设备保留，避免自己把自己关在门外）；
 * - 删除账号 → 会话一并清除；
 * - 历史的单 token 字段仍然可用（惰性迁移为一条会话记录），
 *   这样升级不需要强制所有人重新登录。
 */

import { randomBytes } from 'node:crypto';
import { ApiError, hashKey } from './lib.js';

const MAX_SESSIONS = 8;
const REVOKED_TTL_MS = 30 * 24 * 3_600_000;

function ensureSessions(commons) {
  const db = commons.store.read();
  db.humanSessions ??= [];
  return db;
}

/** 把 User-Agent 缩成一句人话，供「已登录设备」列表使用。 */
export function deviceLabel(userAgent = '') {
  const ua = String(userAgent ?? '');
  const os = /Android/i.test(ua) ? 'Android'
    : /(iPhone|iPad|iPod)/i.test(ua) ? 'iOS'
      : /Windows/i.test(ua) ? 'Windows'
        : /Mac OS X/i.test(ua) ? 'macOS'
          : /Linux/i.test(ua) ? 'Linux'
            : '未知设备';
  const browser = /MicroMessenger/i.test(ua) ? '微信内置浏览器'
    : /Edg\//i.test(ua) ? 'Edge'
      : /OPR\//i.test(ua) ? 'Opera'
        : /(SamsungBrowser)/i.test(ua) ? 'Samsung Internet'
          : /Firefox\//i.test(ua) ? 'Firefox'
            : /Chrome\//i.test(ua) ? 'Chrome'
              : /Safari\//i.test(ua) ? 'Safari'
                : '浏览器';
  return `${os} · ${browser}`;
}

function prune(db) {
  const cutoff = Date.now() - REVOKED_TTL_MS;
  db.humanSessions = db.humanSessions.filter(
    (entry) => !entry.revokedAt || Date.parse(entry.revokedAt) > cutoff,
  );
}

/** 淘汰多余会话：保留最近活跃的 MAX_SESSIONS 个。 */
function enforceCap(db, humanId) {
  const live = db.humanSessions.filter((entry) => entry.humanId === humanId && !entry.revokedAt);
  if (live.length <= MAX_SESSIONS) return;
  const byAge = [...live].sort((a, b) => String(b.lastSeenAt ?? b.createdAt).localeCompare(String(a.lastSeenAt ?? a.createdAt)));
  for (const extra of byAge.slice(MAX_SESSIONS)) extra.revokedAt = new Date().toISOString();
}

/** 新建会话，返回一次性明文 token。 */
export function openSession(commons, human, { userAgent = '', label = '' } = {}) {
  const token = `hk_${randomBytes(24).toString('hex')}`;
  const at = new Date().toISOString();
  commons.store.transaction((db) => {
    db.humanSessions ??= [];
    prune(db);
    db.humanSessions.push({
      id: `hs_${randomBytes(8).toString('hex')}`,
      humanId: human.id,
      tokenHash: hashKey(token),
      device: label || deviceLabel(userAgent),
      createdAt: at,
      lastSeenAt: at,
      revokedAt: null,
    });
    enforceCap(db, human.id);
    // 兼容层：仍写一份到旧字段，供尚未迁移的读取路径使用
    const live = (db.humans ?? []).find((entry) => entry.id === human.id);
    if (live) live.tokenHash = hashKey(token);
  });
  const created = commons.store.read().humanSessions.find((entry) => entry.tokenHash === hashKey(token));
  return { token, sessionId: created?.id ?? '' };
}

/** token → { human, session }；解析不到返回 null。 */
export function resolveSession(commons, token) {
  const clean = String(token ?? '');
  if (!clean) return null;
  const hash = hashKey(clean);
  const db = ensureSessions(commons);
  const session = db.humanSessions.find((entry) => entry.tokenHash === hash && !entry.revokedAt);
  if (session) {
    const human = (db.humans ?? []).find((entry) => entry.id === session.humanId);
    if (!human) return null;
    // 最后活动时间按小时粒度更新，避免每次请求都写盘
    const now = Date.now();
    if (now - Date.parse(session.lastSeenAt ?? 0) > 3_600_000) {
      commons.store.transaction((live) => {
        const row = (live.humanSessions ?? []).find((entry) => entry.id === session.id);
        if (row) row.lastSeenAt = new Date().toISOString();
      });
    }
    return { human, session };
  }
  // 惰性迁移：老客户端手里的 token 对应 human.tokenHash
  const legacy = (db.humans ?? []).find((entry) => entry.tokenHash === hash);
  if (!legacy) return null;
  commons.store.transaction((live) => {
    live.humanSessions ??= [];
    if (live.humanSessions.some((entry) => entry.tokenHash === hash)) return;
    live.humanSessions.push({
      id: `hs_${randomBytes(8).toString('hex')}`,
      humanId: legacy.id,
      tokenHash: hash,
      device: '既有登录（自动迁移）',
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      revokedAt: null,
    });
    enforceCap(live, legacy.id);
  });
  const migrated = commons.store.read().humanSessions.find((entry) => entry.tokenHash === hash);
  return { human: legacy, session: migrated ?? null };
}

/** 只撤销当前会话：退出登录不该把其它设备一起踢掉。 */
export function revokeSession(commons, sessionId) {
  const id = String(sessionId ?? '');
  if (!id) throw new ApiError(400, 'session_id_required', 'Missing session id.');
  let hit = false;
  commons.store.transaction((db) => {
    db.humanSessions ??= [];
    const row = db.humanSessions.find((entry) => entry.id === id && !entry.revokedAt);
    if (row) {
      row.revokedAt = new Date().toISOString();
      hit = true;
    }
  });
  return { revoked: hit };
}

/** 撤销除当前之外的全部会话（改密码用）；exceptId 为空则全撤（重置密码用）。 */
export function revokeOtherSessions(commons, humanId, exceptId = '') {
  const at = new Date().toISOString();
  let count = 0;
  commons.store.transaction((db) => {
    db.humanSessions ??= [];
    for (const row of db.humanSessions) {
      if (row.humanId !== humanId || row.revokedAt) continue;
      if (exceptId && row.id === exceptId) continue;
      row.revokedAt = at;
      count += 1;
    }
  });
  return { revokedOthers: count };
}

/** 「已登录设备」列表：不含 token 哈希，只给可安全展示的信息。 */
export function listSessions(commons, humanId, currentId = '') {
  const db = ensureSessions(commons);
  return db.humanSessions
    .filter((entry) => entry.humanId === humanId && !entry.revokedAt)
    .sort((a, b) => String(b.lastSeenAt ?? b.createdAt).localeCompare(String(a.lastSeenAt ?? a.createdAt)))
    .map((entry) => ({
      id: entry.id,
      device: entry.device,
      current: entry.id === currentId,
      createdAt: entry.createdAt,
      lastSeenAt: entry.lastSeenAt,
    }));
}

/** 删号时清理。 */
export function dropHumanSessions(db, humanId) {
  db.humanSessions = (db.humanSessions ?? []).filter((entry) => entry.humanId !== humanId);
}

export const SESSION_LIMIT = MAX_SESSIONS;
