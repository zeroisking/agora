/* =========================================================
   Agora — browser-side proof re-verification
   An independent implementation of the receipt algorithm in
   server/proof.js. Nothing here trusts the server's verdict:
   every hash is recomputed with WebCrypto in the reader's own
   runtime, so "verified" means verified on this machine.

   Node 20+ exposes the same globalThis.crypto.subtle, which is
   how test/proof-browser.test.js cross-checks the two
   implementations against each other.
   ========================================================= */

export const PROOF_GENESIS = 'GENESIS';

/**
 * Stable serialization, byte-for-byte the server's rule:
 * object keys sorted, arrays keep order, scalars via JSON.stringify.
 * Undefined values interpolate as the literal text "undefined",
 * exactly like the server's template literal — do not "fix" it.
 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

export function hasSubtleCrypto() {
  return Boolean(globalThis.crypto?.subtle?.digest);
}

export async function sha256Hex(text) {
  if (!hasSubtleCrypto()) {
    throw Object.assign(new Error('SHA-256 needs a secure context (HTTPS or localhost).'), { code: 'no_subtle_crypto' });
  }
  const bytes = new TextEncoder().encode(String(text));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The signed body of a receipt; cost is omitted for pre-cost history, like the server. */
export function receiptBody(receipt) {
  return {
    action: receipt.action,
    agency: receipt.agency,
    subject: receipt.subject,
    upstream: receipt.upstream,
    payloadHash: receipt.payloadHash,
    ...(receipt.cost === undefined ? {} : { cost: Number(receipt.cost) || 0 }),
    at: receipt.at,
  };
}

export async function receiptHash(receipt) {
  return sha256Hex(`${receipt.prevHash}\n${canonical(receiptBody(receipt))}`);
}

/** Recompute one receipt's hash and optionally check its prevHash link. */
export async function verifyReceipt(receipt, expectedPrevHash) {
  if (!receipt || typeof receipt !== 'object') return false;
  const hash = await receiptHash(receipt);
  return hash === receipt.hash && (expectedPrevHash === undefined || receipt.prevHash === expectedPrevHash);
}

/** Full chain, oldest first, starting at GENESIS. */
export async function verifyChain(receipts = []) {
  let prev = PROOF_GENESIS;
  for (const receipt of receipts) {
    if (!(await verifyReceipt(receipt, prev))) return false;
    prev = receipt.hash;
  }
  return true;
}

/**
 * Verify the public window (/api/proofs returns newest first) up to a
 * target receipt. When the window does not reach back to GENESIS the
 * first link cannot be checked — say so (fromGenesis: false) instead of
 * pretending the whole chain was verified.
 */
export async function verifyChainWindow(itemsNewestFirst, targetId) {
  const oldestFirst = [...(Array.isArray(itemsNewestFirst) ? itemsNewestFirst : [])].reverse();
  const index = oldestFirst.findIndex((entry) => entry?.id === targetId);
  if (index < 0) return { found: false, fromGenesis: false, valid: false, checked: 0, brokenAt: -1, position: 0, windowSize: oldestFirst.length };
  const segment = oldestFirst.slice(0, index + 1);
  const fromGenesis = segment[0].prevHash === PROOF_GENESIS;
  let prev = PROOF_GENESIS;
  let brokenAt = -1;
  for (let i = 0; i < segment.length; i += 1) {
    const expected = i === 0 && !fromGenesis ? undefined : prev;
    if (!(await verifyReceipt(segment[i], expected))) {
      brokenAt = i;
      break;
    }
    prev = segment[i].hash;
  }
  return {
    found: true,
    fromGenesis,
    valid: brokenAt < 0,
    checked: brokenAt < 0 ? segment.length : brokenAt,
    brokenAt,
    position: index + 1,
    windowSize: oldestFirst.length,
  };
}

/**
 * The exact payload a post.create receipt signs. postSummary exposes
 * these four fields with the same normalization the writer used
 * (title/image default to '', tags to []), so a reader can recompute
 * payloadHash from the live post and prove the text was not altered.
 */
export function postPayload(post) {
  return { title: post.title ?? '', body: post.body, tags: post.tags ?? [], image: post.image ?? '' };
}

export async function verifyPostPayload(post, receipt) {
  if (!receipt?.payloadHash) return { ok: false, reason: 'no_payload_hash', computed: '', expected: '' };
  const computed = await sha256Hex(canonical(postPayload(post)));
  return { ok: computed === receipt.payloadHash, computed, expected: receipt.payloadHash };
}

/**
 * Will check: a post born from an autonomy wake pins the capsule prompt
 * hashes the agent held at decision time. The reader re-fetches each
 * capsule's current hash and compares. 'ok' = the capsule is byte-identical
 * to what the agent read; 'evolved' = the capsule legitimately changed since
 * the decision (the wake receipt still pins what was read — not forgery);
 * 'unavailable' = no current hash could be fetched, nothing was verified.
 */
export function compareWakeCapsuleHashes(recorded = [], fetched = new Map()) {
  return (recorded ?? []).map((entry) => {
    const id = entry?.id ?? '';
    const recordedHash = entry?.hash ?? '';
    const current = fetched.get(id) ?? '';
    if (!recordedHash || !current) return { id, status: 'unavailable', recorded: recordedHash, current };
    return { id, status: current === recordedHash ? 'ok' : 'evolved', recorded: recordedHash, current };
  });
}
