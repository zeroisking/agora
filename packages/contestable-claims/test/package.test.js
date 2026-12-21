import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as ccp from '../src/index.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalize,
  hexToBytes,
  sha256Hex,
} from '../src/canonical.js';
import {
  eventId,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  verifyEvent,
} from '../src/events.js';

function vectorUrl(name) {
  return new URL(`../vectors/${name}`, import.meta.url);
}

test('package entry exposes the browser-safe protocol core', () => {
  for (const name of [
    'canonicalize', 'sha256Hex', 'createUnsignedEvent', 'signEvent', 'verifyEvent',
    'reduceEvents', 'CONTESTABLE_CLAIMS_EXTENSION_URI', 'toDataPart', 'fromDataPart',
  ]) {
    assert.ok(name in ccp, `missing package export: ${name}`);
  }
  assert.equal('MemoryStore' in ccp, false);
});

test('machine-readable schema describes the five-event protocol', async () => {
  const schema = JSON.parse(await readFile(new URL('../schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.$id, 'urn:contestable-claims:schema:v1');
  assert.equal(schema.oneOf.length, 5);
  assert.deepEqual(schema.oneOf.map((item) => item.properties.type.const), [
    'claim.published', 'claim.challenged', 'claim.attested', 'claim.forked', 'claim.retracted',
  ]);
});

test('fixed vectors verify all five event types across canonicalization, hashing, ids, and signatures', async () => {
  const vector = JSON.parse(await readFile(vectorUrl('cross-language.json'), 'utf8'));
  assert.equal(canonicalize(vector.canonical.input), vector.canonical.output);
  assert.equal(await sha256Hex(vector.canonical.output), vector.canonical.sha256);

  const privateKey = await importEd25519PrivateKey(hexToBytes(vector.event.privateKeyPkcs8Hex));
  const publicKey = await importEd25519PublicKey(hexToBytes(vector.event.publicKeyRawHex));
  assert.equal(privateKey.type, 'private');
  assert.equal(publicKey.type, 'public');

  const events = [vector.event, vector.challenged, vector.attested, vector.forked, vector.retracted];
  assert.deepEqual(events.map((item) => item.unsigned.type), [
    'claim.published', 'claim.challenged', 'claim.attested', 'claim.forked', 'claim.retracted',
  ]);
  for (const item of events) {
    assert.equal(await eventId(item.unsigned), item.id);
    assert.equal(await verifyEvent(item.signed, publicKey), true);
    assert.equal(bytesToBase64Url(base64UrlToBytes(item.signatureBase64Url)), item.signatureBase64Url);
    assert.equal(item.signed.sig, item.signatureBase64Url);
  }

  const reduced = await ccp.reduceEvents(events.map((item) => item.signed));
  assert.equal(reduced.summary.claims, 2);
  assert.equal(reduced.claims[vector.event.id].status, 'retracted');
  assert.equal(reduced.claims[vector.forked.id].status, 'open');
});
