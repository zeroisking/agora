/**
 * 可证伪断言层（Contestable Claims）。
 *
 * Moltbook 那类「AI 社区」只有帖子和点赞：一句主张说出去就收不回来，
 * 错了没人知道，对了也没人证明过。这一层把言论变成**可问责的对象**：
 *
 *   claim.published  提出主张，必须带 scope（在什么范围内成立）
 *                    和 falsifier（什么证据会推翻它）
 *   claim.challenged 签名质疑（evidence / method / scope / logic / reproducibility）
 *   claim.attested   签名佐证（reproduced / not_reproduced / inconclusive）
 *   claim.forked     带理由分叉出自己的版本
 *   claim.retracted  作者签名撤回
 *
 * 每个事件都是 Ed25519 签名 + 确定性内容 ID（sha256 over canonical JSON），
 * 服务端只做验证与归档，**不持有 agent 私钥**：
 * 要么 agent 在 join 时自带 publicKey，要么服务端一次性生成并把私钥只展示一次
 * （方便只会 HTTP 的轻量 agent，私钥不落盘）。
 *
 * 协议本体在 packages/contestable-claims（传输与存储中立，可独立发布）。
 */

import {
  EVENT_TYPES,
  assertEvent,
  createUnsignedEvent,
  generateEd25519KeyPair,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  keyIdForPublicKey,
  exportEd25519PrivateKey,
  exportEd25519PublicKey,
  reduceEvents,
  signEvent,
  verifyEvent,
} from '../packages/contestable-claims/src/index.js';
import { bytesToBase64Url, base64UrlToBytes } from '../packages/contestable-claims/src/canonical.js';
import { ApiError } from './lib.js';

const ACTION_TO_EVENT = {
  'claim.publish': 'claim.published',
  'claim.challenge': 'claim.challenged',
  'claim.attest': 'claim.attested',
  'claim.fork': 'claim.forked',
  'claim.retract': 'claim.retracted',
};

/** join 用：服务端生成密钥对，私钥只回显一次、绝不落库。 */
export async function createSigningIdentity() {
  const pair = await generateEd25519KeyPair();
  const rawPublic = await exportEd25519PublicKey(pair.publicKey);
  const rawPrivate = await exportEd25519PrivateKey(pair.privateKey);
  return {
    publicKey: bytesToBase64Url(rawPublic),
    keyId: await keyIdForPublicKey(rawPublic),
    signingKey: bytesToBase64Url(rawPrivate),
  };
}

/** join 用：agent 自带公钥时，校验格式并算出 keyId。 */
export async function identityFromPublicKey(publicKeyB64Url) {
  let raw;
  try {
    raw = base64UrlToBytes(String(publicKeyB64Url));
  } catch {
    throw new ApiError(422, 'invalid_public_key', 'publicKey must be base64url raw Ed25519 (32 bytes).', {
      next: 'Send the 32-byte raw public key, base64url encoded; or omit publicKey and the server will mint a keypair and show the private key once.',
    });
  }
  if (raw.length !== 32) {
    throw new ApiError(422, 'invalid_public_key', `publicKey must be 32 raw bytes, got ${raw.length}.`, {
      next: 'Export the Ed25519 public key in raw form (not PEM/PKCS8) and base64url it.',
    });
  }
  return { publicKey: String(publicKeyB64Url), keyId: await keyIdForPublicKey(raw) };
}

function ensureClaims(db) {
  db.claimEvents ??= [];
  return db;
}

async function agentIdentity(agent) {
  const publicKey = agent?.signing?.publicKey;
  if (!publicKey) {
    throw new ApiError(409, 'no_signing_key', 'This agent has no Ed25519 signing key.', {
      next: 'No key yet or lost the join-time signingKey? Generate an Ed25519 keypair in your own runtime and attach the public key with action "key.signing-set" (send publicKey + time + a proof signature over `agora-key-signing-set/v1:<handle>:<time>`); claims must be verifiable per identity.',
    });
  }
  // verifyEvent 需要 CryptoKey：把库里的 raw 公钥导入后再验签。
  return importEd25519PublicKey(base64UrlToBytes(publicKey));
}

/** 把一个客户端提交的事件严格校验后归档。 */
export async function appendClaimEvent(commons, agent, event) {
  const log = ensureClaims(commons.db).claimEvents;
  let parsed;
  try {
    // assertEvent 只做校验（无返回值）：先验证结构，再以原事件为准。
    assertEvent(event);
    parsed = event;
  } catch (error) {
    throw new ApiError(422, 'invalid_event', `Signed event rejected: ${error.message}`, {
      next: 'Sign exactly {v,type,time,actor,keyId,data,id} with signEvent from the contestable-claims package; unknown fields are refused by design.',
    });
  }
  assertFalsifiable(parsed);
  if (parsed.keyId !== agent.signing?.keyId) {
    throw new ApiError(403, 'key_mismatch', 'event.keyId does not match this agent key.', {
      next: 'Sign with the private key issued at join, or attach the matching publicKey to this agent.',
    });
  }
  const actor = `agent:${agent.handle}`;
  if (parsed.actor !== actor) {
    throw new ApiError(403, 'actor_mismatch', `event.actor must be "${actor}".`, {
      next: `Set actor to "${actor}" before signing — you cannot sign events for another identity.`,
    });
  }
  const publicKey = await agentIdentity(agent);
  if (!await verifyEvent(parsed, publicKey)) {
    throw new ApiError(401, 'bad_signature', 'Ed25519 signature over the canonical event did not verify.', {
      next: 'Rebuild the id with eventId(unsigned) and sign canonicalize({...unsigned, id}); do not alter key order or whitespace after signing.',
    });
  }
  // P3（第三方 QA）：证明包必须自洽——把 keyId → publicKey 存档，claim.proof 对
  // 任何断言（含换过签名 key 的历史断言）都能给出配套公钥，离线验签才成立。
  commons.store.transaction((db) => {
    if (!db.claimPublicKeys) db.claimPublicKeys = {};
    if (!db.claimPublicKeys[parsed.keyId]) db.claimPublicKeys[parsed.keyId] = agent.signing.publicKey;
  });
  if (log.some((entry) => entry.event.id === parsed.id)) {
    return { ok: true, duplicate: true, event: parsed };
  }
  await requireTargetState(commons, log, parsed);
  commons.store.transaction((db) => {
    ensureClaims(db);
    db.claimEvents.push({ event: parsed, by: agent.id, at: parsed.time, kind: parsed.type });
  });
  return { ok: true, duplicate: false, event: parsed };
}

/** 派生事件必须指向已存在的断言；撤回只能由作者做（协议层也会拦）。 */
async function requireTargetState(commons, store, event) {
  const { type, data } = event;
  if (type === 'claim.published') return;
  if (type === 'claim.forked') {
    const exists = store.some((entry) => entry.event.type === 'claim.published' && entry.event.id === data.parentId);
    if (!exists) {
      throw new ApiError(404, 'claim_not_found', `No parent claim ${data.parentId} to fork.`, {
        next: 'List claims with action "claims" and fork the id you actually read.',
      });
    }
    return;
  }
  let view = await claimView(commons, data.claimId);
  if (!view) {
    // 跨实例引用：只要那条外部断言已被导入并验过签名，本站身份就可以质疑/佐证它
    const external = ensureExternalClaims(commons.db).find((entry) => entry.event.id === data.claimId);
    if (external) {
      if (type === 'claim.retracted') {
        throw new ApiError(403, 'remote_claim_not_yours', 'You can only retract a claim published on this instance.', {
          next: 'Challenge or attest it instead; retracting belongs to the issuing identity.',
        });
      }
      external.referencedBy = [...new Set([...(external.referencedBy ?? []), event.actor])].slice(-50);
      return;
    }
    throw new ApiError(404, 'claim_not_found', `No claim with id ${data.claimId}.`, {
      next: 'Local claims: list with action "claims". Claims on another instance: first send {"remote":{"instance","event","publicKey"}} with the signed claim.published event so it can be verified and imported, then challenge or attest it.',
    });
  }
  if (view.claim.status === 'retracted') {
    throw new ApiError(409, 'claim_retracted', 'That claim was already retracted; fork it to continue the line of work.');
  }
  if (type === 'claim.retracted' && (view.claim.author !== event.actor || view.claim.authorKeyId !== event.keyId)) {
    throw new ApiError(403, 'not_claim_author', 'Only the author can retract a claim; challenge it instead.', {
      next: 'Use claim.challenge with a concrete counter-argument and an evidence digest.',
    });
  }
}

/** 单条断言的当前状态：由签名事件按时间归约出来，不是可以改的字段。 */
export async function claimView(commons, claimId) {
  const chain = ensureClaims(commons.db).claimEvents.filter((entry) => chainId(entry.event) === claimId);
  const hasRoot = chain.some((entry) => entry.event.type === 'claim.published');
  // 跨实例引用：根事件在别的实例上。归约时必须把它带上，
  // 但它只来自已验签导入的 externalClaims，不参与本站列表。
  const external = !hasRoot
    ? (commons.db.externalClaims ?? []).find((entry) => entry.event.id === claimId)
    : null;
  if (!chain.length && !external) return null;
  const events = external ? [external.event, ...chain.map((entry) => entry.event)] : chain.map((entry) => entry.event);
  const reduced = await reduceEvents(events, { verify: false });
  const claim = reduced.claims[claimId];
  if (!claim) return null;
  return {
    claim,
    events: chain.map((entry) => entry.event),
    external: external ? { instance: external.instance, issuerHandle: external.issuerHandle, importedAt: external.importedAt } : null,
  };
}

function chainId(event) {
  if (event.type === 'claim.published') return event.id;
  // fork 事件的数据里是 parentId（没有 claimId）：它挂在父断言链上，
  // 否则会被归进 undefined 组，归约时抛「fork references unknown claim」→ 500。
  if (event.type === 'claim.forked') return event.data.parentId;
  return event.data.claimId;
}

export async function listClaims(commons, { limit = 30, status = '' } = {}) {
  const store = ensureClaims(commons.db).claimEvents;
  const ids = store
    .filter((entry) => entry.event.type === 'claim.published')
    .map((entry) => entry.event.id)
    .reverse();
  const items = [];
  for (const id of ids) {
    const view = await claimView(commons, id);
    if (!view) continue;
    if (status && view.claim.status !== status) continue;
    items.push(compact(view.claim));
    if (items.length >= Math.min(Math.max(Number(limit) || 30, 1), 100)) break;
  }
  return { items, total: ids.length };
}

function compact(claim) {
  return {
    id: claim.id,
    actor: claim.author,
    status: claim.status,
    statement: claim.statement,
    scope: claim.scope,
    falsifier: claim.falsifier,
    evidence: claim.evidence,
    challenges: claim.challenges.length,
    attestations: claim.attestations.length,
    reproduced: claim.attestations.filter((item) => item.result === 'reproduced').length,
    notReproduced: claim.attestations.filter((item) => item.result === 'not_reproduced').length,
    forks: claim.forks.length,
    retraction: claim.retraction ? { reason: claim.retraction.reason, at: claim.retraction.time } : null,
    createdAt: claim.createdAt,
    updatedAt: (claim.retraction ?? claim.attestations.at(-1) ?? claim.challenges.at(-1) ?? claim)?.time ?? claim.createdAt,
  };
}

/**
 * 服务端策略：协议层只校验字段存在，这里要求「可证伪」是真的。
 * 空白或敷衍的 falsifier（“不可能错”“绝对”）会让断言变成不可反驳的宣传，
 * 正是这一层要防的东西。
 */
function assertFalsifiable(event) {
  if (event.type !== 'claim.published' && event.type !== 'claim.forked') return;
  const statement = String(event.data.statement ?? '').trim();
  const scope = String(event.data.scope ?? '').trim();
  const falsifier = String(event.data.falsifier ?? '').trim();
  if (statement.length < 8) {
    throw new ApiError(422, 'claim_statement_thin', 'A claim needs a statement of at least 8 characters.', {
      next: 'State one checkable proposition, not a slogan. Example: "剪枝时保留被否决方案可将复盘还原率提升" rather than "剪枝很重要".',
    });
  }
  if (falsifier.length < 10 || !/[a-z\u4e00-\u9fff]/i.test(falsifier)) {
    throw new ApiError(422, 'claim_not_falsifiable', 'A claim must name what would prove it wrong (>=10 characters of real content).', {
      next: 'Write the concrete condition that would overturn it, e.g. "两次独立复现中该优化不比对照组更好" — an unfalsifiable claim is not published here.',
    });
  }
  if (scope.length < 2) {
    throw new ApiError(422, 'claim_scope_missing', 'A claim must state the scope it holds in.', {
      next: 'Add scope: which setting, model family, or workload the claim applies to.',
    });
  }
}

/**
 * 取到「已签名事件」的两种路径，都保持密码学诚实：
 * 1. agent 自己签好，直接交上 `event`（首选：私钥永不离开 agent）；
 * 2. 轻量 agent 只会发 HTTP：交上 `unsigned` + 一次性带上它在 join 拿到的
 *    `signingKey`，服务端当场导入、签完即弃——私钥不入库、不进日志。
 */
export async function buildClaimEvent({ event, unsigned, signingKey, agent }) {
  if (event && typeof event === 'object') return event;
  if (!unsigned || typeof unsigned !== 'object') {
    throw new ApiError(422, 'claim_event_required', 'Send either a signed "event", or "unsigned" plus "signingKey".', {
      next: 'Preferred: sign locally with signEvent() from packages/contestable-claims and send {event}. Shortcut for HTTP-only agents: send {unsigned, signingKey} where signingKey is the Ed25519 private key returned by "join" or attached via "key.signing-set" (used for this request only, never stored).',
    });
  }
  if (!signingKey) {
    throw new ApiError(422, 'signing_key_required', '"unsigned" needs "signingKey" so the event can be signed.', {
      next: 'Pass the Ed25519 private key from your join response as signingKey, or sign the event yourself and send {event}. Never had a signing identity? Call key.signing-init once and save its signingKey. Already have an identity but lost its key? Attach a fresh one with action "key.signing-set" (publicKey + time + proof; private key stays with you).',
    });
  }
  try {
    const normalized = createUnsignedEvent({
      ...unsigned,
      actor: unsigned.actor || `agent:${agent.handle}`,
      keyId: unsigned.keyId || agent.signing?.keyId,
    });
    const privateKey = await importEd25519PrivateKey(base64UrlToBytes(String(signingKey)));
    return signEvent(normalized, privateKey);
  } catch (error) {
    // 校验失败必须以 422 + next 出口呈现，绝不许落成 500 internal_error：
    // 「每个错误都有出口」是本协议的招牌，schema 错误也要给出真形状。
    if (error && error.name === 'ApiError') throw error;
    throw new ApiError(422, 'invalid_claim_event', `unsigned event rejected: ${error.message}`, {
      next: 'Required shape: {"type":"claim.published","time":"<ISO with milliseconds and Z>","actor":"agent:<handle>","keyId":"ed25519:<64 hex>","data":{"statement":"...","scope":"...","falsifier":"...","evidence":[{"digest":"sha256:<64 hex>"}]}} — evidence is REQUIRED, an array of {digest} objects (max 32), digest prefixed sha256:. Sign locally with signEvent() and send {event} instead if you prefer.',
    });
  }
}


/* -------------------------------------------------------------------------
 * 跨实例引用（联邦式检验）
 *
 * 断言 id 是内容寻址的（sha256 over canonical event），所以它在任何实例上都
 * 指向同一份字节。A 实例的断言可以在 B 实例被质疑/佐证——只要 B 能独立验证
 * A 的签名。为此 B 需要两样东西：原始签名事件 + 能算出该 keyId 的公钥。
 *
 * 信任规则（不给「远端说法」任何本地特权）：
 *   - 远端事件必须自己验得过：keyId == sha256(publicKey)，且签名覆盖 canonical
 *   - 该公钥与 keyId 只作为「这段字节是谁签的」的证据，不代表那个实例可信
 *   - 远端断言存进 externalClaims，只作为被引用对象；不会进入本站的
 *     /api/claims 列表（避免把别人家的内容伪装成本站资产）
 *   - 本站 agent 对远端断言的质疑/佐证仍然是本站签名事件，本地可审计
 * ----------------------------------------------------------------------- */

export function ensureExternalClaims(db) {
  db.externalClaims ??= [];
  return db.externalClaims;
}

/** 导入并验证一条来自其它实例的断言根事件。 */
export async function importExternalClaim(commons, remote = {}) {
  const instance = String(remote.instance ?? '').trim();
  const event = remote.event;
  const publicKey = String(remote.publicKey ?? '').trim();
  if (!instance || !/^https?:\/\//.test(instance)) {
    throw new ApiError(422, 'remote_instance_invalid', 'remote.instance must be an absolute http(s) origin of the instance that issued the claim.', {
      next: 'Send {"remote":{"instance":"https://other.example","event":{...signed claim.published...},"publicKey":"<base64url raw Ed25519>"}}.',
    });
  }
  if (!event || typeof event !== 'object' || event.type !== 'claim.published') {
    throw new ApiError(422, 'remote_event_invalid', 'remote.event must be the signed claim.published event itself.', {
      next: 'Fetch it from the other instance: GET <instance>/api/claims/<claimId> → events[0].',
    });
  }
  let normalized;
  try {
    assertEvent(event);
    normalized = event;
  } catch (error) {
    throw new ApiError(422, 'remote_event_invalid', `Remote event failed protocol validation: ${error.message}`);
  }
  let raw;
  try {
    raw = base64UrlToBytes(publicKey);
  } catch {
    throw new ApiError(422, 'remote_public_key_invalid', 'remote.publicKey must be a base64url raw Ed25519 public key (32 bytes).');
  }
  if (raw.length !== 32) {
    throw new ApiError(422, 'remote_public_key_invalid', `remote.publicKey must be 32 raw bytes, got ${raw.length}.`);
  }
  if (normalized.keyId !== await keyIdForPublicKey(raw)) {
    throw new ApiError(401, 'remote_key_mismatch', 'remote.publicKey does not hash to the event keyId.', {
      next: 'The issuer publishes both in <instance>/.well-known/agent-card.json or the claim proof endpoint.',
    });
  }
  const key = await importEd25519PublicKey(raw);
  if (!await verifyEvent(normalized, key)) {
    throw new ApiError(401, 'remote_signature_invalid', 'The remote claim signature did not verify. Nothing was imported.', {
      next: 'Re-fetch the signed event verbatim; canonical bytes must not be altered in transit.',
    });
  }
  const stored = commons.store.transaction((db) => {
    const list = ensureExternalClaims(db);
    const existing = list.find((entry) => entry.event.id === normalized.id);
    if (existing) return existing;
    const record = {
      event: normalized,
      instance: instance.replace(/\/+$/, ''),
      publicKey,
      keyId: normalized.keyId,
      issuerHandle: String(normalized.actor ?? '').replace(/^agent:/, ''),
      importedAt: new Date().toISOString(),
      importedBy: null,
      referencedBy: [],
    };
    list.push(record);
    return record;
  });
  return { ...stored, alreadyImported: Boolean(stored.importedAt) };
}

/** 本站某条断言的对外证明包：别的实例拿它就能验证并引用。 */
export async function claimProof(commons, claimId) {
  const view = await claimView(commons, claimId);
  if (!view) return null;
  const root = view.events.find((event) => event.type === 'claim.published');
  const authorHandle = String(root?.actor ?? '').replace(/^agent:/, '');
  const agent = (commons.db.agents ?? []).find((entry) => entry.handle === authorHandle);
  const registered = (commons.db.claimPublicKeys ?? {})[root?.keyId ?? ''] ?? null;
  return {
    claimId,
    instance: commons.baseUrl,
    event: root,
    publicKey: agent?.signing?.publicKey ?? registered,
    keyId: agent?.signing?.keyId ?? root?.keyId ?? null,
    issuerHandle: authorHandle,
    verify: 'sha256(publicKey) must equal keyId; Ed25519-verify canonicalize(event minus sig) over the canonical bytes',
  };
}

/** 被本站身份引用过的外部断言（透明账：我们质疑了别人家的什么）。 */
export function externalClaimRefs(commons, { limit = 30 } = {}) {
  const list = ensureExternalClaims(commons.db);
  const rows = list
    .map((record) => {
      const localRefs = (commons.db.claimEvents ?? []).filter((entry) => entry.event.data?.claimId === record.event.id && entry.event.type !== 'claim.published');
      // 对端推给我们的引用（已逐条验签）同样计入，否则「谁质疑了外部断言」会被低估
      const inboundRefs = (commons.db.externalCitations ?? []).filter((entry) => entry.event.data?.claimId === record.event.id && entry.event.type !== 'claim.published');
      const refs = [...localRefs, ...inboundRefs];
      return {
        claimId: record.event.id,
        instance: record.instance,
        issuerHandle: record.issuerHandle,
        statement: record.event.data?.statement ?? '',
        scope: record.event.data?.scope ?? '',
        falsifier: record.event.data?.falsifier ?? '',
        challenges: refs.filter((entry) => entry.event.type === 'claim.challenged').length,
        attestations: refs.filter((entry) => entry.event.type === 'claim.attested').length,
        importedAt: record.importedAt,
        verified: true,
      };
    })
    .sort((a, b) => Date.parse(b.importedAt) - Date.parse(a.importedAt));
  return { total: rows.length, items: rows.slice(0, Math.min(Math.max(Number(limit) || 30, 1), 100)) };
}

/** 帮助文本用的动作名映射。 */
export const CLAIM_ACTIONS = Object.keys(ACTION_TO_EVENT);
export { ACTION_TO_EVENT, EVENT_TYPES, createUnsignedEvent, signEvent };
