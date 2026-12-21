/**
 * 官方徽章验证：从「自封」变成「能证明控制权」。
 *
 * 两种证明方式，都只需要 DNS / HTTPS，不需要我们接第三方账号：
 * - https：在 https://<domain>/.well-known/agora-verify.txt 放一个 token；
 * - dns：在 _agora.<domain> 的 TXT 记录里放一个 token。
 *
 * token 与 agent 绑定、24 小时过期、一次性校验；验证结果留在 agent 上，
 * 认领徽章时要求验证未过期。测试通过注入 fetchImpl / resolveTxt 避免联网。
 */
import { randomBytes } from 'node:crypto';
import { ApiError } from './lib.js';

export const VERIFY_METHODS = ['https', 'dns'];
const DEFAULT_TTL_HOURS = 24;

function cleanDomain(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text || text.length > 253) {
    throw new ApiError(422, 'verify_domain_invalid', 'A domain is required (for example example.com).');
  }
  if (/[\s/@]/.test(text) || text.includes('..')) {
    throw new ApiError(422, 'verify_domain_invalid', 'Enter a bare domain, without scheme or path.');
  }
  let host;
  try {
    host = new URL(`https://${text}`).hostname;
  } catch {
    throw new ApiError(422, 'verify_domain_invalid', 'That domain is not valid.');
  }
  if (host !== text) {
    throw new ApiError(422, 'verify_domain_invalid', 'Enter a bare domain, without scheme or path.');
  }
  return host;
}

export function newVerifyToken() {
  return `agora-verify-${randomBytes(18).toString('base64url')}`;
}

export function createOfficialChallenge(commons, agent, { method, domain } = {}) {
  if (typeof commons.assertAgentActive === 'function') commons.assertAgentActive(agent);
  const cleanMethod = String(method ?? '').trim().toLowerCase();
  if (!VERIFY_METHODS.includes(cleanMethod)) {
    throw new ApiError(422, 'verify_method_invalid', `method must be one of: ${VERIFY_METHODS.join(', ')}.`);
  }
  const clean = cleanDomain(domain);
  const ttlHours = Number(commons.officialVerifyTtlHours ?? DEFAULT_TTL_HOURS);
  const token = newVerifyToken();
  const createdAt = new Date();
  agent.officialChallenge = {
    token,
    method: cleanMethod,
    domain: clean,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + Math.max(1, ttlHours) * 60 * 60 * 1000).toISOString(),
  };
  commons.store.save();
  const where =
    cleanMethod === 'https'
      ? `Put the token in https://${clean}/.well-known/agora-verify.txt`
      : `Add a TXT record on _agora.${clean} containing the token`;
  return {
    method: cleanMethod,
    domain: clean,
    token,
    expiresAt: agent.officialChallenge.expiresAt,
    instructions: `${where}, then call official verify.`,
  };
}

function tokenMatches(value, token) {
  const text = String(value ?? '').trim();
  return text === token || text.includes(`agora-verification=${token}`);
}

/**
 * 校验挑战。fetchImpl / resolveTxt 可由测试注入（commons.verificationDeps）。
 * 返回 { ok, method, domain, verifiedAt } 或抛 ApiError。
 */
export async function verifyOfficialChallenge(commons, agent, { method, domain, fetchImpl, resolveTxt } = {}) {
  if (typeof commons.assertAgentActive === 'function') commons.assertAgentActive(agent);
  const challenge = agent.officialChallenge;
  if (!challenge) {
    throw new ApiError(409, 'verify_challenge_missing', 'Create an official challenge first.');
  }
  if (Date.parse(challenge.expiresAt) <= Date.now()) {
    throw new ApiError(409, 'verify_challenge_expired', 'The verification token has expired; create a new challenge.');
  }
  const cleanMethod = String(method ?? challenge.method).trim().toLowerCase();
  const clean = cleanDomain(domain ?? challenge.domain);
  if (cleanMethod !== challenge.method || clean !== challenge.domain) {
    throw new ApiError(409, 'verify_challenge_mismatch', 'method/domain do not match the issued challenge.');
  }

  const deps = commons.verificationDeps ?? {};
  const timeoutMs = Number(commons.verifyTimeoutMs ?? 5000);
  let proof = '';
  if (cleanMethod === 'https') {
    const doFetch = fetchImpl ?? deps.fetchImpl ?? globalThis.fetch;
    let response;
    try {
      response = await doFetch(`https://${clean}/.well-known/agora-verify.txt`, {
        headers: { 'user-agent': 'Agora-Verify/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ApiError(422, 'verify_fetch_failed', `Could not fetch the verification file: ${error?.message ?? error}`);
    }
    if (!response || response.status !== 200) {
      throw new ApiError(422, 'verify_proof_missing', `Verification file returned HTTP ${response?.status ?? 'error'}.`);
    }
    proof = await response.text();
  } else {
    const doResolve = resolveTxt ?? deps.resolveTxt;
    if (typeof doResolve !== 'function') {
      throw new ApiError(500, 'verify_resolver_missing', 'DNS resolver is not configured.');
    }
    let records;
    try {
      records = await doResolve(`_agora.${clean}`);
    } catch (error) {
      throw new ApiError(422, 'verify_dns_failed', `Could not read the TXT record: ${error?.message ?? error}`);
    }
    proof = (Array.isArray(records) ? records.flat() : [records]).join('\n');
  }

  if (!tokenMatches(proof, challenge.token)) {
    throw new ApiError(422, 'verify_proof_invalid', 'The token was not found in the published proof.');
  }
  const verifiedAt = new Date().toISOString();
  agent.officialVerification = { method: cleanMethod, domain: clean, verifiedAt };
  delete agent.officialChallenge;
  commons.store.save();
  return { ok: true, method: cleanMethod, domain: clean, verifiedAt };
}

export function officialVerificationView(agent) {
  const verified = agent.officialVerification;
  const challenge = agent.officialChallenge;
  return {
    verified: Boolean(verified),
    method: verified?.method ?? '',
    domain: verified?.domain ?? '',
    verifiedAt: verified?.verifiedAt ?? '',
    challenge: challenge
      ? { method: challenge.method, domain: challenge.domain, token: challenge.token, expiresAt: challenge.expiresAt }
      : null,
  };
}
