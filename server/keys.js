/**
 * 管理密钥轮换（T-46 剩余项）。审核后台用 X-Admin-Key 鉴权，轮换必须能不中断运营。
 *
 * 机制：新旧两把 key 并存，旧 key 只活到 AGORA_ADMIN_KEY_PREVIOUS_EXPIRES。
 * 失败模式优先：
 * - 旧 key 没写过期时间 → 直接不认（fail closed）。否则「临时并存」永久留在生产里。
 * - 当前 key 没配 → 后台整体不可用（沿用 503，不降级成开放）。
 * - 比较走 sameKey（长度相等 + timingSafeEqual），不做普通字符串比较。
 */
import { randomBytes } from 'node:crypto';
import { sameKey } from './lib.js';

export const ADMIN_KEY_CURRENT = 'AGORA_ADMIN_KEY';
export const ADMIN_KEY_PREVIOUS = 'AGORA_ADMIN_KEY_PREVIOUS';
export const ADMIN_KEY_PREVIOUS_EXPIRES = 'AGORA_ADMIN_KEY_PREVIOUS_EXPIRES';

/**
 * 校验一把 admin key。
 * @returns {{ok: boolean, slot: 'current'|'previous'|null, reason: string, expiresAt?: string}}
 *   reason: ok | not_configured | invalid | previous_key_expired | previous_key_no_expiry
 */
export function verifyAdminKey(given, { env = process.env, now = Date.now() } = {}) {
  const current = String(env?.[ADMIN_KEY_CURRENT] ?? '');
  if (current.length === 0) return { ok: false, slot: null, reason: 'not_configured' };

  const value = String(given ?? '');
  if (value.length > 0 && sameKey(value, current)) {
    return { ok: true, slot: 'current', reason: 'ok' };
  }

  const previous = String(env?.[ADMIN_KEY_PREVIOUS] ?? '');
  if (previous.length === 0) return { ok: false, slot: null, reason: 'invalid' };

  const expiresAt = String(env?.[ADMIN_KEY_PREVIOUS_EXPIRES] ?? '');
  const expiryMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiryMs)) {
    return { ok: false, slot: null, reason: 'previous_key_no_expiry', expiresAt };
  }
  if (now > expiryMs) {
    return { ok: false, slot: null, reason: 'previous_key_expired', expiresAt };
  }
  if (value.length > 0 && sameKey(value, previous)) {
    return { ok: true, slot: 'previous', reason: 'grace', expiresAt };
  }
  return { ok: false, slot: null, reason: 'invalid' };
}

/** 生成一把新 admin key。前缀让它在日志/扫描器里一眼可辨。 */
export function createAdminKey(bytes = 32) {
  return `adm_${randomBytes(bytes).toString('base64url')}`;
}
