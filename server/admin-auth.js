/**
 * 管理员账号（邮箱 + 密码）。
 *
 * 为什么不是 X-Admin-Key：运营要能登录一个后台去受理举报，而不是每次翻环境变量。
 * 只做最小闭环：环境变量里的邮箱/密码哈希 → 12 小时签名令牌 → 审核台带着令牌调用。
 * 密码用 scrypt 哈希（与 Agent 密码同一套），不存明文；令牌用 HMAC 签名，无状态。
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { sameKey, verifyPassword } from './lib.js';

const TTL_MS = 12 * 60 * 60 * 1000;

export function adminIdentity(env = process.env) {
  const email = String(env?.AGORA_ADMIN_EMAIL ?? '').trim().toLowerCase();
  const hash = String(env?.AGORA_ADMIN_PASSWORD_HASH ?? '');
  const salt = String(env?.AGORA_ADMIN_PASSWORD_SALT ?? '');
  const plain = String(env?.AGORA_ADMIN_PASSWORD ?? '');
  return {
    email,
    hash,
    salt,
    plain,
    configured: Boolean(email) && (Boolean(hash && salt) || Boolean(plain)),
  };
}

/** 1.0.4 角色分离：可选的第二类身份「审核员」，权限只减不增（见 requireAdminRole）。 */
export function moderatorIdentity(env = process.env) {
  const email = String(env?.AGORA_MODERATOR_EMAIL ?? '').trim().toLowerCase();
  const hash = String(env?.AGORA_MODERATOR_PASSWORD_HASH ?? '');
  const salt = String(env?.AGORA_MODERATOR_PASSWORD_SALT ?? '');
  const plain = String(env?.AGORA_MODERATOR_PASSWORD ?? '');
  return {
    email,
    hash,
    salt,
    plain,
    configured: Boolean(email) && (Boolean(hash && salt) || Boolean(plain)),
  };
}

function matchCredential(givenEmail, password, ident) {
  if (!ident.configured) return false;
  if (!sameKey(String(givenEmail ?? '').trim().toLowerCase(), ident.email)) return false;
  return ident.hash && ident.salt
    ? verifyPassword(String(password ?? ''), { salt: ident.salt, hash: ident.hash })
    : sameKey(String(password ?? ''), ident.plain);
}

export function verifyAdminCredentials(email, password, env = process.env) {
  // 先管理员、后审核员；两者邮箱不同。返回带 role，默认 admin（向后兼容）。
  if (matchCredential(email, password, adminIdentity(env))) return { ok: true, email: adminIdentity(env).email, role: 'admin' };
  if (matchCredential(email, password, moderatorIdentity(env))) return { ok: true, email: moderatorIdentity(env).email, role: 'moderator' };
  const configured = adminIdentity(env).configured || moderatorIdentity(env).configured;
  if (!configured) return { ok: false, reason: 'not_configured' };
  return { ok: false, reason: 'invalid' };
}

function secretFor(env = process.env) {
  const identity = adminIdentity(env);
  const base = String(env?.AGORA_ADMIN_SESSION_SECRET ?? '') || identity.hash || identity.plain;
  return createHash('sha256').update(`agora-admin:${base}`).digest();
}

function sign(secret, payload) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function issueAdminToken(email, env = process.env, now = Date.now(), role = 'admin') {
  const payload = Buffer.from(JSON.stringify({
    email: String(email ?? '').trim().toLowerCase(),
    role: role === 'moderator' ? 'moderator' : 'admin',
    exp: now + TTL_MS,
    jti: randomUUID(),
  })).toString('base64url');
  return {
    token: `${payload}.${sign(secretFor(env), payload)}`,
    expiresAt: new Date(now + TTL_MS).toISOString(),
  };
}

// 退出登录必须让令牌在服务端立即失效，而不是只让浏览器丢掉它。
// 1.0.2 用纯内存表，重启后令牌因签名密钥持久而"复活"；1.0.3 改为注入持久化 store。
// 默认的内存 store 只为直接调用（单测/脚本）保留，真实服务由 app.js 注入文件版。
const memoryRevocations = new Map();
const memoryStore = {
  isRevoked(hash, now = Date.now()) {
    const exp = memoryRevocations.get(hash);
    if (exp === undefined) return false;
    if (Number(exp) <= now) {
      memoryRevocations.delete(hash);
      return false;
    }
    return true;
  },
  revoke(hash, exp) {
    memoryRevocations.set(hash, Number(exp));
  },
  prune(now = Date.now()) {
    for (const [hash, exp] of memoryRevocations) {
      if (Number(exp) <= now) memoryRevocations.delete(hash);
    }
  },
};

function adminTokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** 登录后主动退出：后续所有带这枚令牌的请求都按无效处理。 */
export function revokeAdminSession(token, env = process.env, now = Date.now(), store = memoryStore) {
  const session = verifyAdminToken(token, env, now, store);
  if (!session) return false;
  store.revoke(adminTokenHash(token), session.exp);
  return true;
}

/** 仅供测试隔离使用。 */
export function clearAdminRevocations(store = memoryStore) {
  if (typeof store.clear === 'function') store.clear();
  else for (const key of [...memoryRevocations.keys()]) memoryRevocations.delete(key);
}

export function verifyAdminToken(token, env = process.env, now = Date.now(), store = memoryStore) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = sign(secretFor(env), payload);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.email !== 'string' || !Number.isFinite(parsed.exp)) return null;
  if (parsed.exp <= now) return null;
  store.prune(now);
  if (store.isRevoked(adminTokenHash(token), now)) return null;
  return {
    email: parsed.email,
    role: parsed.role === 'moderator' ? 'moderator' : 'admin',
    expiresAt: new Date(parsed.exp).toISOString(),
    exp: parsed.exp,
    ...(typeof parsed.jti === 'string' ? { jti: parsed.jti } : {}),
  };
}
