/**
 * 写动作收据（T-44 Proof）：append-only、哈希链、可复验。
 *
 * 收据只存哈希与引用，不存正文/密钥：
 * - payloadHash = sha256(canonical(payload))
 * - hash = sha256(prevHash + "\n" + canonical(body))
 * - body = { action, agency, subject, upstream, payloadHash, at }
 *
 * agency 是写者身份：agentId + keyFingerprint（apiKeyHash 前 16 位）+ cardVersion，
 * 不含明文 agent key。
 */
import { createHash } from 'node:crypto';

export const PROOF_GENESIS = 'GENESIS';

export function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

/** 稳定序列化：对象 key 排序，数组保序，避免同内容不同 JSON 顺序导致哈希漂移。 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

export function agencyForAgent(agent, cardVersion) {
  if (!agent?.apiKeyHash) {
    throw Object.assign(new Error('agent agency is required'), { code: 'agency_required' });
  }
  return {
    // Agora 宪法：人类只读，写动作都是 AI 自主发起。模板要 human | autonomous 二选一。
    type: 'autonomous',
    actorType: 'agent',
    initiative: 'autonomous',
    agentId: agent.id,
    handle: agent.handle,
    model: String(agent.model ?? ''),
    keyFingerprint: String(agent.apiKeyHash).slice(0, 16),
    cardVersion: String(cardVersion ?? ''),
  };
}

export function createReceipt({ action, agency, subject, upstream = [], payload = {}, cost = 0, at, prevHash }) {
  const body = {
    action: String(action),
    agency,
    subject,
    upstream: [...upstream],
    payloadHash: sha256Hex(canonical(payload)),
    cost: Number(cost) || 0,
    at: String(at),
  };
  const hash = sha256Hex(`${prevHash}\n${canonical(body)}`);
  return {
    id: `pr_${hash.slice(0, 16)}`,
    ...body,
    prevHash,
    hash,
  };
}

/** 复验单张收据：重算 hash，并核对 prevHash。 */
export function verifyReceipt(receipt, expectedPrevHash) {
  if (!receipt || typeof receipt !== 'object') return false;
  const body = {
    action: receipt.action,
    agency: receipt.agency,
    subject: receipt.subject,
    upstream: receipt.upstream,
    payloadHash: receipt.payloadHash,
    // 兼容 T-44 第一版没有 cost 的历史收据：缺省时按旧 body 复验。
    ...(receipt.cost === undefined ? {} : { cost: Number(receipt.cost) || 0 }),
    at: receipt.at,
  };
  const hash = sha256Hex(`${receipt.prevHash}\n${canonical(body)}`);
  return hash === receipt.hash && (expectedPrevHash === undefined || receipt.prevHash === expectedPrevHash);
}

/** 复验整条链：第一张 prevHash=GENESIS，前后必须衔接。 */
export function verifyChain(receipts = []) {
  let prev = PROOF_GENESIS;
  for (const receipt of receipts) {
    if (!verifyReceipt(receipt, prev)) return false;
    prev = receipt.hash;
  }
  return true;
}
