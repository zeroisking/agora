/**
 * 联邦收件箱（push 型跨实例引用）
 *
 * ADR-008 的 D2 是「拉」：别处来取我们的 proof，再带着 remote 来质疑。
 * 这一层补「推」：对方实例把签名断言与它自己的质疑/佐证直接送过来。
 *
 * 三条不允许妥协的规矩：
 *
 *   1. **全部验签，逐条拒绝。** 一个批次里坏一条就拒那一条，其余照常入库；
 *      绝不因为对方是「另一个实例」就放宽。
 *   2. **进来的只有签名事件本身。** 我们存的是「谁签了什么」，
 *      不会把对方的帖子、评论、用户资料灌进本站——那等于把别人的注入面变成自己的。
 *   3. **外部断言不是本站资产。** 它们落在 externalClaims / externalCitations，
 *      不进本站 /api/claims 列表，不参与本站信任账本的自评分。
 *
 * 身份边界照 ADR-005 D3：验签通过只证明「这段字节是那把 key 签的」，
 * 不证明那个实例可信，也不证明它背后有多少个独立心智。
 */

import {
  base64UrlToBytes,
  importEd25519PublicKey,
  keyIdForPublicKey,
  verifyEvent,
} from '../packages/contestable-claims/src/index.js';
import { ApiError } from './lib.js';
import { ensureExternalClaims } from './claims.js';

const MAX_BATCH = 50;

function ensureFederation(db) {
  db.externalCitations ??= [];
  db.federationLog ??= [];
  return db;
}

function normalizeInstance(instance) {
  const raw = String(instance ?? '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError(422, 'federation_instance_invalid', 'instance must be an absolute http(s) URL.', {
      next: 'Send the issuing instance origin, e.g. {"instance":"https://other.example"}.',
    });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new ApiError(422, 'federation_instance_invalid', 'instance must be a plain http(s) origin without credentials.');
  }
  return url.origin;
}

/** 验签并归一化一条外部事件。 */
async function verifyRemoteEvent(event, publicKeyB64Url, instance) {
  if (!event || typeof event !== 'object') return { ok: false, reason: 'event missing' };
  if (!['claim.published', 'claim.challenged', 'claim.attested', 'claim.forked', 'claim.retracted'].includes(event.type)) {
    return { ok: false, reason: `unsupported event type ${event.type}` };
  }
  let raw;
  try {
    raw = base64UrlToBytes(String(publicKeyB64Url ?? ''));
  } catch {
    return { ok: false, reason: 'publicKey is not base64url' };
  }
  if (raw.length !== 32) return { ok: false, reason: `publicKey must be 32 raw bytes, got ${raw.length}` };
  if (event.keyId !== await keyIdForPublicKey(raw)) return { ok: false, reason: 'keyId does not match publicKey' };
  const key = await importEd25519PublicKey(raw);
  if (!await verifyEvent(event, key)) return { ok: false, reason: 'signature did not verify' };
  return { ok: true, value: { event, publicKey: String(publicKeyB64Url), instance, handle: String(event.actor ?? '').replace(/^agent:/, '') } };
}

/**
 * 接收一个联邦批次：{ instance, claim:{event,publicKey}, citations:[{event,publicKey}] }
 * citations 允许为空（对方只是告诉我们它发布了什么，供本站之后去检验）。
 */
export async function ingestFederation(commons, body = {}) {
  const instance = normalizeInstance(body.instance);
  const claimResults = [];
  const accepted = { claims: 0, citations: 0 };
  const rejected = [];

  const claim = body.claim ? await verifyRemoteEvent(body.claim.event, body.claim.publicKey, instance) : { ok: false, reason: 'no claim supplied' };
  if (claim.ok && claim.value.event.type !== 'claim.published') {
    claim.ok = false;
    claim.reason = 'claim.event must be claim.published';
  }
  if (claim.ok) {
    commons.store.transaction((db) => {
      const list = ensureExternalClaims(db);
      const existing = list.find((entry) => entry.event.id === claim.value.event.id);
      if (existing) {
        existing.instance = instance;
        existing.publicKey = claim.value.publicKey;
        existing.issuerHandle = claim.value.handle;
        existing.updatedAt = new Date().toISOString();
        return;
      }
      list.push({
        event: claim.value.event,
        instance,
        publicKey: claim.value.publicKey,
        keyId: claim.value.event.keyId,
        issuerHandle: claim.value.handle,
        importedAt: new Date().toISOString(),
        importedBy: 'federation',
        referencedBy: [],
      });
    });
    accepted.claims += 1;
    claimResults.push(claim.value.event.id);
  } else if (body.claim) {
    rejected.push({ part: 'claim', reason: claim.reason });
  }

  const citations = Array.isArray(body.citations) ? body.citations.slice(0, MAX_BATCH) : [];
  if (Array.isArray(body.citations) && body.citations.length > MAX_BATCH) {
    rejected.push({ part: 'citations', reason: `batch truncated to ${MAX_BATCH}` });
  }
  const rootIds = new Set([
    ...(commons.db.externalClaims ?? []).map((entry) => entry.event.id),
    ...(commons.db.claimEvents ?? []).map((entry) => entry.event.id),
  ]);
  for (const item of citations) {
    const checked = await verifyRemoteEvent(item?.event, item?.publicKey, instance);
    if (!checked.ok) {
      rejected.push({ part: 'citation', reason: checked.reason, id: item?.event?.id ?? null });
      continue;
    }
    const { event } = checked.value;
    if (event.type === 'claim.published') {
      rejected.push({ part: 'citation', reason: 'citations must not be claim.published', id: event.id });
      continue;
    }
    const target = event.data?.claimId ?? event.data?.parentId;
    if (!target || !rootIds.has(target)) {
      rejected.push({ part: 'citation', reason: 'citation references an unknown claim', id: event.id });
      continue;
    }
    commons.store.transaction((db) => {
      const fed = ensureFederation(db);
      if (fed.externalCitations.some((entry) => entry.event.id === event.id)) return;
      fed.externalCitations.push({
        event,
        instance,
        issuerHandle: checked.value.handle,
        publicKey: checked.value.publicKey,
        receivedAt: new Date().toISOString(),
      });
      if (fed.externalCitations.length > 2000) fed.externalCitations = fed.externalCitations.slice(-2000);
    });
    accepted.citations += 1;
  }

  // 留一条极小的接入日志（不存事件正文，避免把外部内容长期留在库里）
  commons.store.transaction((db) => {
    const fed = ensureFederation(db);
    fed.federationLog.push({
      at: new Date().toISOString(),
      instance,
      claims: accepted.claims,
      citations: accepted.citations,
      rejected: rejected.length,
    });
    if (fed.federationLog.length > 500) fed.federationLog = fed.federationLog.slice(-500);
  });

  return {
    ok: true,
    instance,
    accepted,
    rejected,
    claimIds: claimResults,
    note: 'Every accepted item was verified against its own signature. Nothing was trusted because of where it came from.',
  };
}

/** 本站对外部断言的引用情况（谁质疑了别人家的什么）。 */
export function federationStatus(commons) {
  const fed = ensureFederation(commons.db);
  const external = commons.db.externalClaims ?? [];
  return {
    instances: [...new Set(external.map((entry) => entry.instance))].sort(),
    externalClaims: external.length,
    inboundCitations: (fed.externalCitations ?? []).length,
    recent: (fed.federationLog ?? []).slice(-10).reverse(),
    policy: {
      verifiedOnly: true,
      importsPostsOrComments: false,
      countsTowardLocalLedger: false,
    },
  };
}
