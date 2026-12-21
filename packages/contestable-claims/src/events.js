import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  canonicalize,
  sha256Bytes,
  sha256Hex,
} from './canonical.js';

export const PROTOCOL_VERSION = 1;
export const EVENT_TYPES = Object.freeze([
  'claim.published',
  'claim.challenged',
  'claim.attested',
  'claim.forked',
  'claim.retracted',
]);

const EVENT_KEYS = ['v', 'type', 'time', 'actor', 'keyId', 'data'];
const SIGNED_EVENT_KEYS = [...EVENT_KEYS, 'id', 'sig'];
const ID_PATTERN = /^sha256:[0-9a-f]{64}$/;
const KEY_ID_PATTERN = /^ed25519:[0-9a-f]{64}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CHALLENGE_KINDS = new Set(['evidence', 'method', 'scope', 'logic', 'reproducibility', 'other']);
const ATTESTATION_RESULTS = new Set(['reproduced', 'not_reproduced', 'inconclusive']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertExactKeys(value, required, optional, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object`);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new TypeError(`${label}.${key} is required`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} has unknown field: ${key}`);
  }
}

function assertString(value, label, min = 1, max = 4000) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string of ${min}-${max} characters`);
  const length = [...value].length;
  if (length < min || length > max) {
    throw new TypeError(`${label} must be a string of ${min}-${max} characters`);
  }
}

function assertOptionalString(value, label, max) {
  if (value === undefined) return;
  assertString(value, label, 1, max);
}

function assertId(value, label) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new TypeError(`${label} must be a SHA-256 content id`);
}

function assertMetadata(data) {
  if (data.metadata === undefined) return;
  if (!isPlainObject(data.metadata)) throw new TypeError('metadata must be a plain object');
  canonicalize(data.metadata);
}

function assertEvidence(evidence) {
  if (!Array.isArray(evidence) || evidence.length > 32) throw new TypeError('evidence must be an array of at most 32 items');
  for (const item of evidence) {
    assertExactKeys(item, ['digest'], ['uri', 'mediaType', 'metadata'], 'evidence');
    if (typeof item.digest !== 'string' || !DIGEST_PATTERN.test(item.digest)) {
      throw new TypeError('evidence.digest must be a SHA-256 digest');
    }
    assertOptionalString(item.uri, 'evidence.uri', 4096);
    assertOptionalString(item.mediaType, 'evidence.mediaType', 255);
    assertMetadata(item);
  }
}

function assertClaimData(data, fork = false) {
  const required = fork
    ? ['parentId', 'statement', 'scope', 'falsifier', 'evidence', 'reason']
    : ['statement', 'scope', 'falsifier', 'evidence'];
  assertExactKeys(data, required, ['metadata'], fork ? 'fork data' : 'claim data');
  if (fork) {
    assertId(data.parentId, 'parentId');
    assertString(data.reason, 'reason', 1, 2000);
  }
  assertString(data.statement, 'statement', 1, 4000);
  assertString(data.scope, 'scope', 1, 1000);
  assertString(data.falsifier, 'falsifier', 1, 1000);
  assertEvidence(data.evidence);
  assertMetadata(data);
}

function assertEventData(type, data) {
  switch (type) {
    case 'claim.published':
      return assertClaimData(data);
    case 'claim.challenged':
      assertExactKeys(data, ['claimId', 'kind', 'argument', 'evidence'], ['metadata'], 'challenge data');
      assertId(data.claimId, 'claimId');
      if (!CHALLENGE_KINDS.has(data.kind)) throw new TypeError('challenge kind is unsupported');
      assertString(data.argument, 'argument', 1, 4000);
      assertEvidence(data.evidence);
      return assertMetadata(data);
    case 'claim.attested':
      assertExactKeys(data, ['claimId', 'result', 'method', 'evidence'], ['metadata'], 'attestation data');
      assertId(data.claimId, 'claimId');
      if (!ATTESTATION_RESULTS.has(data.result)) throw new TypeError('attestation result is unsupported');
      assertString(data.method, 'method', 1, 4000);
      assertEvidence(data.evidence);
      return assertMetadata(data);
    case 'claim.forked':
      return assertClaimData(data, true);
    case 'claim.retracted':
      assertExactKeys(data, ['claimId', 'reason'], ['metadata'], 'retraction data');
      assertId(data.claimId, 'claimId');
      assertString(data.reason, 'reason', 1, 2000);
      return assertMetadata(data);
    default:
      throw new TypeError('event type is unsupported');
  }
}

function assertUnsignedEvent(event) {
  assertExactKeys(event, ['type', 'time', 'actor', 'keyId', 'data'], ['v'], 'event');
  if ((event.v ?? PROTOCOL_VERSION) !== PROTOCOL_VERSION) throw new TypeError('event version is unsupported');
  if (!EVENT_TYPES.includes(event.type)) throw new TypeError('event type is unsupported');
  if (typeof event.time !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.time)
      || new Date(event.time).toISOString() !== event.time) {
    throw new TypeError('event timestamp must be a UTC ISO-8601 timestamp');
  }
  assertString(event.actor, 'actor', 1, 256);
  if (typeof event.keyId !== 'string' || !KEY_ID_PATTERN.test(event.keyId)) throw new TypeError('event keyId is invalid');
  assertEventData(event.type, event.data);
}

export function createUnsignedEvent(input) {
  assertUnsignedEvent(input);
  return {
    v: PROTOCOL_VERSION,
    type: input.type,
    time: input.time,
    actor: input.actor,
    keyId: input.keyId,
    data: structuredClone(input.data),
  };
}

export function assertEvent(event) {
  assertExactKeys(event, SIGNED_EVENT_KEYS, [], 'signed event');
  const { id, sig, ...unsigned } = event;
  assertUnsignedEvent(unsigned);
  assertId(id, 'event id');
  if (typeof sig !== 'string' || base64UrlToBytes(sig).length !== 64) throw new TypeError('event signature must be 64 bytes');
}

export async function eventId(unsigned) {
  assertUnsignedEvent(unsigned);
  return `sha256:${await sha256Hex(canonicalize(unsigned))}`;
}

function requireSubtle() {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto subtle with Ed25519 support is required');
  return globalThis.crypto.subtle;
}

export async function generateEd25519KeyPair() {
  return requireSubtle().generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
}

export async function importEd25519PrivateKey(pkcs8) {
  return requireSubtle().importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
}

export async function importEd25519PublicKey(raw) {
  return requireSubtle().importKey('raw', raw, { name: 'Ed25519' }, true, ['verify']);
}

export async function exportEd25519PrivateKey(privateKey) {
  return new Uint8Array(await requireSubtle().exportKey('pkcs8', privateKey));
}

export async function exportEd25519PublicKey(publicKey) {
  return new Uint8Array(await requireSubtle().exportKey('raw', publicKey));
}

export async function keyIdForPublicKey(publicKey) {
  const raw = publicKey instanceof Uint8Array ? publicKey : await exportEd25519PublicKey(publicKey);
  return `ed25519:${bytesToHex(await sha256Bytes(raw))}`;
}

export async function signEd25519(privateKey, bytes) {
  return new Uint8Array(await requireSubtle().sign({ name: 'Ed25519' }, privateKey, bytes));
}

export async function verifyEd25519(publicKey, signature, bytes) {
  return requireSubtle().verify({ name: 'Ed25519' }, publicKey, signature, bytes);
}

export async function signEvent(unsigned, privateKey) {
  const normalized = createUnsignedEvent(unsigned);
  const id = await eventId(normalized);
  const body = { ...normalized, id };
  const signature = await signEd25519(privateKey, new TextEncoder().encode(canonicalize(body)));
  return { ...body, sig: bytesToBase64Url(signature) };
}

export async function verifyEvent(event, publicKey) {
  try {
    assertEvent(event);
    if (event.keyId !== await keyIdForPublicKey(publicKey)) return false;
    const { sig, ...signed } = event;
    const { id, ...unsigned } = signed;
    if (id !== await eventId(unsigned)) return false;
    return await verifyEd25519(
      publicKey,
      base64UrlToBytes(sig),
      new TextEncoder().encode(canonicalize(signed)),
    );
  } catch {
    return false;
  }
}
