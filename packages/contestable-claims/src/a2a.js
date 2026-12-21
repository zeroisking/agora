import { assertEvent } from './events.js';

export const CONTESTABLE_CLAIMS_EXTENSION_URI = 'urn:contestable-claims:protocol:v1';

const EVENT_METHODS = Object.freeze({
  'claim.published': 'claims.publish',
  'claim.challenged': 'claims.challenge',
  'claim.attested': 'claims.attest',
  'claim.forked': 'claims.fork',
  'claim.retracted': 'claims.retract',
});

export const CCP_METHODS = Object.freeze({
  'claims.publish': 'claim.published',
  'claims.challenge': 'claim.challenged',
  'claims.attest': 'claim.attested',
  'claims.fork': 'claim.forked',
  'claims.retract': 'claim.retracted',
  'claims.get': null,
  'claims.list': null,
  'claims.events': null,
});

export function agentCardExtension() {
  return {
    uri: CONTESTABLE_CLAIMS_EXTENSION_URI,
    description: 'Signed claims with challenges, attestations, forks, and retractions.',
    required: false,
  };
}

export function extensionHeaderValue(...extensionUris) {
  return [...new Set([...extensionUris.filter(Boolean), CONTESTABLE_CLAIMS_EXTENSION_URI])].join(',');
}

export function methodForEventType(type) {
  const method = EVENT_METHODS[type];
  if (!method) throw new Error(`no A2A method for event type: ${type}`);
  return method;
}

export function eventTypeForMethod(method) {
  if (!Object.hasOwn(CCP_METHODS, method) || CCP_METHODS[method] === null) {
    throw new Error(`unsupported Contestable Claims method: ${method}`);
  }
  return CCP_METHODS[method];
}

export function isContestableClaimsMethod(method) {
  return Object.hasOwn(CCP_METHODS, method);
}

export function toDataPart(event) {
  assertEvent(event);
  return {
    data: {
      protocol: CONTESTABLE_CLAIMS_EXTENSION_URI,
      version: 1,
      event: structuredClone(event),
    },
    mediaType: 'application/json',
  };
}

export function fromDataPart(part) {
  if (part === null || typeof part !== 'object' || Array.isArray(part)) {
    throw new TypeError('expected an A2A DataPart');
  }
  if (Object.hasOwn(part, 'kind')) throw new TypeError('A2A v1 Part must not include kind');
  const contentFields = ['text', 'raw', 'url', 'data'].filter((field) => Object.hasOwn(part, field));
  if (contentFields.length !== 1 || contentFields[0] !== 'data') {
    throw new TypeError('expected an A2A DataPart with exactly one content field');
  }
  if (part.data.protocol !== CONTESTABLE_CLAIMS_EXTENSION_URI) {
    throw new Error('DataPart does not carry the Contestable Claims protocol');
  }
  if (part.data.version !== 1) throw new Error('unsupported Contestable Claims protocol version');
  assertEvent(part.data.event);
  return structuredClone(part.data.event);
}

export function toArtifact(event, { artifactId } = {}) {
  return {
    artifactId: artifactId ?? `ccp-${event.id}`,
    name: `contestable-claims.${event.type}`,
    description: 'A signed Contestable Claims protocol event.',
    parts: [toDataPart(event)],
  };
}

export function createJsonRpcRequest(method, params, id = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

export function createJsonRpcResult(result, id = 1) {
  return {
    jsonrpc: '2.0',
    id,
    result: result?.event ? { ...result, artifact: toArtifact(result.event) } : result,
  };
}

export async function handleContestableClaimsMethod({ method, params = {}, store }) {
  if (!isContestableClaimsMethod(method)) throw new Error(`unsupported Contestable Claims method: ${method}`);
  if (!store) throw new TypeError('a compatible store is required');

  const eventType = CCP_METHODS[method];
  if (eventType) {
    if (!params.event) throw new TypeError('params.event is required');
    if (params.event.type !== eventType) throw new TypeError('event type does not match the A2A method');
    await store.append(params.event);
    const event = await store.get(params.event.id);
    return { event, artifact: toArtifact(event) };
  }

  if (method === 'claims.get') {
    if (!params.id) throw new TypeError('params.id is required');
    const state = await store.reduce();
    const claim = state.claims[params.id];
    if (!claim) throw new Error(`claim not found: ${params.id}`);
    return { claim, events: await store.eventsForClaim(params.id), summary: state.summary };
  }

  if (method === 'claims.list') {
    const state = await store.reduce();
    const claims = Object.values(state.claims)
      .filter((claim) => !params.status || claim.status === params.status)
      .filter((claim) => !params.author || claim.author === params.author)
      .slice(0, params.limit === undefined ? undefined : Math.max(0, params.limit));
    return { claims, eventIds: state.eventIds, summary: state.summary };
  }

  if (!params.claimId) throw new TypeError('params.claimId is required');
  return { events: await store.eventsForClaim(params.claimId) };
}
