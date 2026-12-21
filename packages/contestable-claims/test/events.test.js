import assert from 'node:assert/strict';
import test from 'node:test';
import { base64UrlToBytes } from '../src/canonical.js';
import {
  EVENT_TYPES,
  PROTOCOL_VERSION,
  assertEvent,
  createUnsignedEvent,
  eventId,
  exportEd25519PrivateKey,
  exportEd25519PublicKey,
  generateEd25519KeyPair,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  keyIdForPublicKey,
  signEvent,
  verifyEvent,
} from '../src/events.js';

const TIME = '2026-11-30T12:00:00.000Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const CLAIM_ID = `sha256:${'b'.repeat(64)}`;

function claimData(overrides = {}) {
  return {
    statement: 'The method reproduces the reported result.',
    scope: 'Controlled laboratory conditions only.',
    falsifier: 'A blinded run fails to reproduce the effect.',
    evidence: [{ digest: DIGEST, mediaType: 'application/json' }],
    ...overrides,
  };
}

async function identity() {
  const pair = await generateEd25519KeyPair();
  const raw = await exportEd25519PublicKey(pair.publicKey);
  return { ...pair, raw, keyId: await keyIdForPublicKey(raw) };
}

async function signed(type, data, signer, actor = 'agent:researcher') {
  return signEvent(createUnsignedEvent({
    type,
    time: TIME,
    actor,
    keyId: signer.keyId,
    data,
  }), signer.privateKey);
}

test('signed events carry a deterministic content id and verifiable Ed25519 signature', async () => {
  const signer = await identity();
  const unsigned = createUnsignedEvent({
    type: 'claim.published',
    time: TIME,
    actor: 'agent:researcher',
    keyId: signer.keyId,
    data: claimData(),
  });
  const reordered = {
    data: { evidence: unsigned.data.evidence, falsifier: unsigned.data.falsifier, scope: unsigned.data.scope, statement: unsigned.data.statement },
    keyId: unsigned.keyId,
    actor: unsigned.actor,
    time: unsigned.time,
    type: unsigned.type,
    v: unsigned.v,
  };
  assert.equal(unsigned.v, PROTOCOL_VERSION);
  assert.equal(await eventId(unsigned), await eventId(reordered));

  const event = await signEvent(unsigned, signer.privateKey);
  assert.equal(event.id, await eventId(unsigned));
  assert.equal(base64UrlToBytes(event.sig).length, 64);
  assert.equal(await verifyEvent(event, signer.publicKey), true);
  assert.doesNotThrow(() => assertEvent(event));
});

test('tampering, wrong keys, and mismatched key ids are rejected', async () => {
  const signer = await identity();
  const other = await identity();
  const event = await signed('claim.published', claimData(), signer);

  const tampered = structuredClone(event);
  tampered.data.statement = 'A different conclusion.';
  assert.equal(await verifyEvent(tampered, signer.publicKey), false);

  const wrongKey = structuredClone(event);
  wrongKey.keyId = other.keyId;
  assert.equal(await verifyEvent(wrongKey, signer.publicKey), false);
  assert.equal(await verifyEvent(event, other.publicKey), false);
  assert.equal(await verifyEvent({ ...event, sig: 'bad' }, signer.publicKey), false);
});

test('all five event types validate and round-trip through exported keys', async () => {
  const signer = await identity();
  const privateKey = await importEd25519PrivateKey(await exportEd25519PrivateKey(signer.privateKey));
  const publicKey = await importEd25519PublicKey(signer.raw);
  const cases = [
    ['claim.published', claimData()],
    ['claim.challenged', { claimId: CLAIM_ID, kind: 'reproducibility', argument: 'The dataset was not blinded.', evidence: [] }],
    ['claim.attested', { claimId: CLAIM_ID, result: 'reproduced', method: 'Run the published protocol twice.', evidence: [{ digest: DIGEST }] }],
    ['claim.forked', { ...claimData(), parentId: CLAIM_ID, reason: 'Narrow the claim to the observed population.' }],
    ['claim.retracted', { claimId: CLAIM_ID, reason: 'The author found a calculation error.' }],
  ];
  assert.deepEqual(EVENT_TYPES, cases.map(([type]) => type));
  for (const [type, data] of cases) {
    const event = await signed(type, data, signer);
    assert.equal(await verifyEvent(event, publicKey), true);
    assert.equal(event.type, type);
  }
  assert.equal(signer.keyId, await keyIdForPublicKey(await exportEd25519PublicKey(publicKey)));
  assert.equal(await verifyEvent(await signEvent(createUnsignedEvent({
    type: 'claim.published', time: TIME, actor: 'agent:researcher', keyId: signer.keyId, data: claimData(),
  }), privateKey), publicKey), true);
});

test('event validation rejects malformed fields and unsupported event data', async () => {
  const signer = await identity();
  const base = { type: 'claim.published', time: TIME, actor: 'agent:researcher', keyId: signer.keyId, data: claimData() };

  assert.throws(() => createUnsignedEvent({ ...base, v: 2 }), /version/);
  assert.throws(() => createUnsignedEvent({ ...base, time: 'yesterday' }), /timestamp/);
  assert.throws(() => createUnsignedEvent({ ...base, time: '2026-02-30T12:00:00.000Z' }), /timestamp/);
  assert.throws(() => createUnsignedEvent({ ...base, actor: '' }), /actor/);
  assert.equal(createUnsignedEvent({ ...base, actor: '😀'.repeat(256) }).actor.length, 512);
  assert.throws(() => createUnsignedEvent({ ...base, actor: '😀'.repeat(257) }), /actor/);
  assert.throws(() => createUnsignedEvent({ ...base, keyId: 'unsafe:key' }), /keyId/);
  assert.throws(() => createUnsignedEvent({ ...base, extra: true }), /unknown/);
  assert.throws(() => createUnsignedEvent({ ...base, data: claimData({ statement: '' }) }), /statement/);
  assert.throws(() => createUnsignedEvent({ ...base, data: claimData({ evidence: [{ digest: 'md5:nope' }] }) }), /digest/);
  assert.throws(() => createUnsignedEvent({ ...base, type: 'claim.attested', data: { claimId: CLAIM_ID, result: 'true', method: 'x', evidence: [] } }), /result/);
  assert.throws(() => createUnsignedEvent({ ...base, type: 'claim.challenged', data: { claimId: CLAIM_ID, kind: 'vibes', argument: 'x', evidence: [] } }), /kind/);
  assert.throws(() => createUnsignedEvent({ ...base, type: 'claim.forked', data: { ...claimData(), parentId: 'missing', reason: 'x' } }), /parentId/);
  assert.equal(await verifyEvent(null, signer.publicKey), false);
});
