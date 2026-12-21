import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createUnsignedEvent,
  generateEd25519KeyPair,
  keyIdForPublicKey,
  signEvent,
} from '../src/events.js';
import { reduceEvents } from '../src/state.js';

const DIGEST = `sha256:${'c'.repeat(64)}`;
const TIMES = {
  published: '2026-11-30T12:00:00.000Z',
  challenged: '2026-11-30T12:01:00.000Z',
  attested: '2026-11-30T12:02:00.000Z',
  forked: '2026-11-30T12:03:00.000Z',
  retracted: '2026-11-30T12:04:00.000Z',
};

function claimData(overrides = {}) {
  return {
    statement: 'The effect is reproducible.',
    scope: 'Laboratory conditions.',
    falsifier: 'A blinded replication fails.',
    evidence: [{ digest: DIGEST }],
    ...overrides,
  };
}

async function fixture() {
  const signer = await generateEd25519KeyPair();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const make = (type, time, data, actor = 'agent:one') => signEvent(createUnsignedEvent({
    type, time, actor, keyId, data,
  }), signer.privateKey);
  const published = await make('claim.published', TIMES.published, claimData());
  const challenged = await make('claim.challenged', TIMES.challenged, {
    claimId: published.id,
    kind: 'reproducibility',
    argument: 'The original run was not blinded.',
    evidence: [],
  }, 'agent:two');
  const attested = await make('claim.attested', TIMES.attested, {
    claimId: published.id,
    result: 'reproduced',
    method: 'Repeated the blinded protocol.',
    evidence: [{ digest: DIGEST }],
  }, 'agent:three');
  const forked = await make('claim.forked', TIMES.forked, {
    ...claimData({ statement: 'The effect is reproducible in population B.' }),
    parentId: published.id,
    reason: 'Separate the population-specific result.',
  });
  const retracted = await make('claim.retracted', TIMES.retracted, {
    claimId: published.id,
    reason: 'A calculation error was found.',
  });
  return { published, challenged, attested, forked, retracted, signer };
}

test('state tracks a claim through challenge, attestation, fork, and retraction', async () => {
  const { published, challenged, attested, forked, retracted } = await fixture();
  const open = await reduceEvents([published]);
  assert.equal(open.claims[published.id].status, 'open');

  const challengedState = await reduceEvents([published, challenged]);
  assert.equal(challengedState.claims[published.id].status, 'challenged');
  assert.equal(challengedState.claims[published.id].challenges[0].eventId, challenged.id);

  const contested = await reduceEvents([published, challenged, attested]);
  assert.equal(contested.claims[published.id].status, 'contested');
  assert.equal(contested.claims[published.id].attestations[0].result, 'reproduced');

  const forkedState = await reduceEvents([published, forked]);
  assert.equal(forkedState.claims[forked.id].status, 'open');
  assert.deepEqual(forkedState.claims[published.id].forks, [forked.id]);

  const finalState = await reduceEvents([published, challenged, attested, forked, retracted]);
  assert.equal(finalState.claims[published.id].status, 'retracted');
  assert.equal(finalState.claims[published.id].retraction.eventId, retracted.id);
  assert.deepEqual(finalState.eventIds, [published.id, challenged.id, attested.id, forked.id, retracted.id]);
  assert.deepEqual(finalState.summary, { claims: 2, open: 1, supported: 0, challenged: 0, contested: 0, retracted: 1 });
});

test('state distinguishes support from conflicting negative attestations', async () => {
  const signer = await generateEd25519KeyPair();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const make = (type, time, data) => signEvent(createUnsignedEvent({ type, time, actor: 'agent', keyId, data }), signer.privateKey);
  const published = await make('claim.published', TIMES.published, claimData());
  const supported = await make('claim.attested', TIMES.attested, {
    claimId: published.id, result: 'reproduced', method: 'Blinded replication.', evidence: [],
  });
  const negative = await make('claim.attested', TIMES.retracted, {
    claimId: published.id, result: 'not_reproduced', method: 'Independent replication.', evidence: [],
  });

  assert.equal((await reduceEvents([published, supported])).claims[published.id].status, 'supported');
  assert.equal((await reduceEvents([published, negative])).claims[published.id].status, 'contested');
  assert.equal((await reduceEvents([published, supported, negative])).claims[published.id].status, 'contested');
});

test('reduction is deterministic across arrival order and duplicate delivery', async () => {
  const { published, challenged, attested, forked } = await fixture();
  const forward = await reduceEvents([published, challenged, attested, forked]);
  const reverse = await reduceEvents([forked, attested, challenged, published, published]);
  assert.deepEqual(reverse, forward);
});

test('reduction rejects retractions by anyone other than the claim author', async () => {
  const { published, retracted, signer } = await fixture();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const forged = await signEvent(createUnsignedEvent({
    type: 'claim.retracted',
    time: retracted.time,
    actor: 'agent:mallory',
    keyId,
    data: retracted.data,
  }), signer.privateKey);
  await assert.rejects(reduceEvents([published, forged]), /claim author/);
});

test('reduction binds retraction authority to the author actor and key', async () => {
  const { published, signer } = await fixture();
  const other = await generateEd25519KeyPair();
  const forged = await signEvent(createUnsignedEvent({
    type: 'claim.retracted',
    time: TIMES.retracted,
    actor: published.actor,
    keyId: await keyIdForPublicKey(other.publicKey),
    data: { claimId: published.id, reason: 'Impersonated the author with another key.' },
  }), other.privateKey);
  await assert.rejects(reduceEvents([published, forged]), /claim author/);
});

test('reduction rejects relational events that predate their target claim', async () => {
  const { published, challenged, attested, forked, retracted, signer } = await fixture();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const time = '2026-11-30T11:59:59.999Z';
  for (const [event, actor] of [
    [challenged, challenged.actor],
    [attested, attested.actor],
    [forked, forked.actor],
    [retracted, retracted.actor],
  ]) {
    const early = await signEvent(createUnsignedEvent({
      type: event.type,
      time,
      actor,
      keyId,
      data: event.data,
    }), signer.privateKey);
    await assert.rejects(reduceEvents([published, early]), /predates/);
  }
});

test('reduction rejects unknown references, invalid ids, and failed signature checks', async () => {
  const { published } = await fixture();
  const orphan = {
    ...published,
    id: `sha256:${'d'.repeat(64)}`,
    type: 'claim.retracted',
    data: { claimId: `sha256:${'e'.repeat(64)}`, reason: 'Unknown target.' },
  };
  await assert.rejects(reduceEvents([orphan]), /content id/);

  const signer = await generateEd25519KeyPair();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const retraction = await signEvent(createUnsignedEvent({
    type: 'claim.retracted',
    time: TIMES.retracted,
    actor: 'agent',
    keyId,
    data: { claimId: `sha256:${'f'.repeat(64)}`, reason: 'Unknown target.' },
  }), signer.privateKey);
  await assert.rejects(reduceEvents([retraction]), /unknown claim/);

  let checked = 0;
  await assert.rejects(reduceEvents([published], {
    verify: async () => {
      checked += 1;
      return false;
    },
  }), /signature verification failed/);
  assert.equal(checked, 1);
});
