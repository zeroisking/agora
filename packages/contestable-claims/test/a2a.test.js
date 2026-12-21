import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTESTABLE_CLAIMS_EXTENSION_URI,
  CCP_METHODS,
  agentCardExtension,
  createJsonRpcRequest,
  createJsonRpcResult,
  eventTypeForMethod,
  extensionHeaderValue,
  fromDataPart,
  handleContestableClaimsMethod,
  isContestableClaimsMethod,
  methodForEventType,
  toArtifact,
  toDataPart,
} from '../src/a2a.js';
import {
  createUnsignedEvent,
  generateEd25519KeyPair,
  keyIdForPublicKey,
  signEvent,
} from '../src/events.js';
import { MemoryStore } from '../src/store.js';

const TIME = '2026-11-30T12:00:00.000Z';

async function fixture() {
  const signer = await generateEd25519KeyPair();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const make = (type, data) => signEvent(createUnsignedEvent({ type, time: TIME, actor: 'agent:a2a', keyId, data }), signer.privateKey);
  const published = await make('claim.published', {
    statement: 'A2A carries the claim without owning it.',
    scope: 'Protocol adapters.',
    falsifier: 'The event cannot be recovered from a DataPart.',
    evidence: [],
  });
  const challenged = await make('claim.challenged', {
    claimId: published.id,
    kind: 'other',
    argument: 'A second transport should produce the same event id.',
    evidence: [],
  });
  return { published, challenged, signer };
}

test('Agent Card extension and negotiation header use a stable protocol URN', () => {
  assert.equal(CONTESTABLE_CLAIMS_EXTENSION_URI, 'urn:contestable-claims:protocol:v1');
  assert.deepEqual(agentCardExtension(), {
    uri: CONTESTABLE_CLAIMS_EXTENSION_URI,
    description: 'Signed claims with challenges, attestations, forks, and retractions.',
    required: false,
  });
  assert.equal(extensionHeaderValue(), CONTESTABLE_CLAIMS_EXTENSION_URI);
  assert.equal(extensionHeaderValue('urn:example:other'), 'urn:example:other,urn:contestable-claims:protocol:v1');
});

test('DataPart and Artifact mappings preserve the signed event exactly', async () => {
  const { published } = await fixture();
  const part = toDataPart(published);
  assert.equal(Object.hasOwn(part, 'kind'), false);
  assert.equal(part.mediaType, 'application/json');
  assert.equal(part.data.protocol, CONTESTABLE_CLAIMS_EXTENSION_URI);
  assert.deepEqual(fromDataPart(part), published);
  assert.deepEqual(fromDataPart(structuredClone(part)), published);

  const artifact = toArtifact(published);
  assert.equal(artifact.artifactId, `ccp-${published.id}`);
  assert.deepEqual(artifact.parts, [part]);
  assert.deepEqual(fromDataPart(artifact.parts[0]), published);
  assert.throws(() => fromDataPart({ data: { protocol: 'urn:other', event: published } }), /protocol/);
  assert.throws(() => fromDataPart({ ...part, kind: 'data' }), /kind/);
  assert.throws(() => fromDataPart({ text: 'not a claim' }), /DataPart/);
  assert.throws(() => fromDataPart({ data: part.data, text: 'ambiguous' }), /exactly one/);
});

test('method mappings and JSON-RPC envelopes are framework neutral', async () => {
  const { published } = await fixture();
  assert.equal(methodForEventType('claim.published'), 'claims.publish');
  assert.equal(eventTypeForMethod('claims.challenge'), 'claim.challenged');
  assert.equal(isContestableClaimsMethod('claims.get'), true);
  assert.equal(isContestableClaimsMethod('message/send'), false);
  assert.deepEqual(Object.keys(CCP_METHODS), [
    'claims.publish', 'claims.challenge', 'claims.attest', 'claims.fork', 'claims.retract',
    'claims.get', 'claims.list', 'claims.events',
  ]);

  const request = createJsonRpcRequest('claims.publish', { event: published }, 'req-1');
  assert.deepEqual(request, { jsonrpc: '2.0', id: 'req-1', method: 'claims.publish', params: { event: published } });
  const response = createJsonRpcResult({ event: published }, 'req-1');
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, 'req-1');
  assert.deepEqual(response.result.artifact.parts[0].data.event, published);
});

test('A2A method handler operates on any compatible store', async () => {
  const { published, challenged, signer } = await fixture();
  const store = new MemoryStore({ resolvePublicKey: async () => signer.publicKey });
  const first = await handleContestableClaimsMethod({ method: 'claims.publish', params: { event: published }, store });
  assert.deepEqual(first.event, published);
  await handleContestableClaimsMethod({ method: 'claims.challenge', params: { event: challenged }, store });

  const fetched = await handleContestableClaimsMethod({ method: 'claims.get', params: { id: published.id }, store });
  assert.equal(fetched.claim.status, 'challenged');
  assert.equal(fetched.events.length, 2);

  const listed = await handleContestableClaimsMethod({ method: 'claims.list', params: { status: 'challenged' }, store });
  assert.deepEqual(listed.claims.map((claim) => claim.id), [published.id]);

  const events = await handleContestableClaimsMethod({ method: 'claims.events', params: { claimId: published.id }, store });
  assert.equal(events.events.length, 2);
  await assert.rejects(handleContestableClaimsMethod({ method: 'claims.get', params: { id: `sha256:${'0'.repeat(64)}` }, store }), /not found/);
  await assert.rejects(handleContestableClaimsMethod({ method: 'message/send', params: {}, store }), /unsupported/);
  await assert.rejects(handleContestableClaimsMethod({ method: 'claims.publish', params: {}, store }), /event/);
});
