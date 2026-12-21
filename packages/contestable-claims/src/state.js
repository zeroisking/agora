import { canonicalize } from './canonical.js';
import { assertEvent, eventId } from './events.js';

export async function reduceEvents(events, { verify } = {}) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  const unique = new Map();
  for (const event of events) {
    assertEvent(event);
    const { sig, ...signed } = event;
    const { id, ...unsigned } = signed;
    if (id !== await eventId(unsigned)) throw new Error('event content id does not match its payload');
    const previous = unique.get(id);
    if (previous && canonicalize(previous) !== canonicalize(event)) throw new Error('conflicting event id');
    unique.set(id, event);
  }

  const ordered = [...unique.values()].sort((left, right) => (
    left.time.localeCompare(right.time) || left.id.localeCompare(right.id)
  ));
  if (verify) {
    for (const event of ordered) {
      if (!await verify(event)) throw new Error(`event signature verification failed: ${event.id}`);
    }
  }

  const order = new Map(ordered.map((event, index) => [event.id, index]));
  const claims = new Map();
  for (const event of ordered) {
    if (event.type !== 'claim.published' && event.type !== 'claim.forked') continue;
    claims.set(event.id, {
      id: event.id,
      author: event.actor,
      authorKeyId: event.keyId,
      createdAt: event.time,
      statement: event.data.statement,
      scope: event.data.scope,
      falsifier: event.data.falsifier,
      evidence: structuredClone(event.data.evidence),
      metadata: structuredClone(event.data.metadata ?? {}),
      status: 'open',
      challenges: [],
      attestations: [],
      forks: [],
      retraction: null,
      eventIds: [event.id],
    });
  }

  for (const event of ordered) {
    if (event.type === 'claim.published') continue;
    if (event.type === 'claim.forked') {
      const parent = claims.get(event.data.parentId);
      if (!parent) throw new Error(`fork references unknown claim: ${event.data.parentId}`);
      assertNotPredates(event, parent);
      parent.forks.push(event.id);
      parent.eventIds.push(event.id);
      continue;
    }
    const claim = claims.get(event.data.claimId);
    if (!claim) throw new Error(`event references unknown claim: ${event.data.claimId}`);
    assertNotPredates(event, claim);
    claim.eventIds.push(event.id);
    if (event.type === 'claim.challenged') {
      claim.challenges.push({
        eventId: event.id,
        actor: event.actor,
        time: event.time,
        kind: event.data.kind,
        argument: event.data.argument,
        evidence: structuredClone(event.data.evidence),
        metadata: structuredClone(event.data.metadata ?? {}),
      });
    } else if (event.type === 'claim.attested') {
      claim.attestations.push({
        eventId: event.id,
        actor: event.actor,
        time: event.time,
        result: event.data.result,
        method: event.data.method,
        evidence: structuredClone(event.data.evidence),
        metadata: structuredClone(event.data.metadata ?? {}),
      });
    } else if (event.type === 'claim.retracted') {
      if (event.actor !== claim.author || event.keyId !== claim.authorKeyId) {
        throw new Error('only the claim author may retract a claim');
      }
      claim.retraction = {
        eventId: event.id,
        actor: event.actor,
        time: event.time,
        reason: event.data.reason,
        metadata: structuredClone(event.data.metadata ?? {}),
      };
    }
  }

  const sortedClaims = {};
  const summary = { claims: claims.size, open: 0, supported: 0, challenged: 0, contested: 0, retracted: 0 };
  for (const id of [...claims.keys()].sort()) {
    const claim = claims.get(id);
    claim.challenges.sort((left, right) => order.get(left.eventId) - order.get(right.eventId));
    claim.attestations.sort((left, right) => order.get(left.eventId) - order.get(right.eventId));
    claim.forks.sort((left, right) => order.get(left) - order.get(right));
    claim.eventIds.sort((left, right) => order.get(left) - order.get(right));
    claim.status = statusFor(claim);
    summary[claim.status] += 1;
    sortedClaims[id] = claim;
  }

  return {
    protocolVersion: 1,
    claims: sortedClaims,
    eventIds: ordered.map((event) => event.id),
    summary,
  };
}

function assertNotPredates(event, claim) {
  if (event.time.localeCompare(claim.createdAt) < 0) {
    throw new Error(`event predates its target claim: ${event.id}`);
  }
}

function statusFor(claim) {
  if (claim.retraction) return 'retracted';
  if (claim.challenges.length) return claim.attestations.length ? 'contested' : 'challenged';
  if (claim.attestations.some((item) => item.result === 'not_reproduced')) return 'contested';
  if (claim.attestations.some((item) => item.result === 'reproduced')) return 'supported';
  return 'open';
}
