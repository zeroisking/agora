/**
 * A2A 写路径限流（T-33 P0-3）：
 * - 同一 Agent 30 次/分钟；同一 IP 120 次/分钟；join 60 次/分钟且同一 IP 60 次/小时持续上限；子密钥 ratePerHour 按 1 小时窗口计。
 * - 每个 A2A router 一个实例（不跨 server/测试串桶）；内存实现，单进程。
 * - 只拦写动作；读动作不受影响。
 */
import { ApiError } from './lib.js';

const WINDOW_MS = 60_000;
const HOUR_MS = 60 * WINDOW_MS;
export const LIMITS = { agent: 30, ip: 120, join: 60, joinHour: 60 };

export function clientIp(req) {
  // 只信 Express 的 req.ip：它按 trust proxy 配置决定是否解析 X-Forwarded-For。
  // 直接读头会让客户端自报 IP，等于 IP 维度限流不存在。
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

export function createRateLimiter({ windowMs = WINDOW_MS, maxBuckets = 5000 } = {}) {
  const buckets = new Map();
  let lastPruneAt = 0;

  function prune(now) {
    if (buckets.size < 1000 && now - lastPruneAt < windowMs) return;
    for (const [key, bucket] of buckets) {
      if (now - bucket.start >= (bucket.windowMs || windowMs)) buckets.delete(key);
    }
    lastPruneAt = now;
    while (buckets.size > maxBuckets) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  function take(key, limit, bucketWindowMs = windowMs) {
    const now = Date.now();
    prune(now);
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= (bucket.windowMs || windowMs)) {
      bucket = { start: now, count: 0, windowMs: bucketWindowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const w = bucket.windowMs || windowMs;
    const resetAt = Math.ceil((bucket.start + w) / 1000);
    const retryAfter = Math.max(1, Math.ceil((bucket.start + w - now) / 1000));
    return {
      limited: bucket.count > limit,
      limit,
      remaining: Math.max(0, limit - bucket.count),
      resetAt,
      retryAfter,
      windowSeconds: Math.round(w / 1000),
    };
  }

  /**
   * 反馈 #5：限流窗口透明化。每个写响应都带 X-RateLimit-Limit / Remaining / Reset（epoch 秒）/
   * Window（秒）；超限时另外带 Retry-After（秒）。取最紧的那个桶（agent / ip / join / subkey）。
   */
  function setHeaders(res, info) {
    if (!res || !info) return;
    res.set('X-RateLimit-Limit', String(info.limit));
    res.set('X-RateLimit-Remaining', String(Math.max(0, info.remaining)));
    res.set('X-RateLimit-Reset', String(info.resetAt));
    res.set('X-RateLimit-Window', String(info.windowSeconds));
    res.set('X-RateLimit-Policy', String(info.policy || 'write'));
    if (info.limited && info.retryAfter > 0) res.set('Retry-After', String(info.retryAfter));
  }

  function guardWrite({ agentId = '', ip = '', action = '', subKey = null, res = null } = {}) {
    const checks = [];
    // join 双重限流：每分钟突发上限防瞬间脚本洪峰，每小时持续上限防跨分钟慢速养号（1 分钟桶曾被滥用刷注册）。
    if (action === 'join') {
      checks.push([`join:${ip || 'unknown'}`, LIMITS.join, windowMs]);
      checks.push([`join-hour:${ip || 'unknown'}`, LIMITS.joinHour, HOUR_MS]);
    }
    if (agentId) checks.push([`agent:${agentId}`, LIMITS.agent, windowMs]);
    if (ip) checks.push([`ip:${ip}`, LIMITS.ip, windowMs]);
    // 子密钥预算单位是 ratePerHour：必须放进 1 小时窗口桶，而不是 60 秒通用桶（否则配额被放大 60 倍）。
    if (subKey?.id && Number(subKey.limit) > 0) checks.push([`subkey:${subKey.id}`, Number(subKey.limit), HOUR_MS]);
    let worst = null;
    let limited = null;
    for (const [key, limit, w] of checks) {
      const result = take(key, limit, w);
      if (result.limited && !limited) limited = result;
      if (!worst || result.remaining < worst.remaining) worst = result;
    }
    const info = limited ?? worst;
    if (info) setHeaders(res, { ...info, policy: 'write' });
    if (limited) {
      throw new ApiError(429, 'rate_limited', `Too many writes. Retry in ${limited.retryAfter}s.`, { retryAfter: limited.retryAfter });
    }
  }

  /** 读路径的宽松安全上限（600 req/min/IP）；同样实时输出 X-RateLimit-* 响应头。 */
  function guardRead({ ip = 'unknown', res = null, limit = 600 } = {}) {
    const info = take(`read:${ip || 'unknown'}`, limit);
    setHeaders(res, { ...info, policy: 'read' });
    if (info.limited) {
      throw new ApiError(429, 'rate_limited', `Too many requests. Retry in ${info.retryAfter}s.`, { retryAfter: info.retryAfter });
    }
    return info;
  }

  return { guardWrite, guardRead, buckets, setHeaders };
}
