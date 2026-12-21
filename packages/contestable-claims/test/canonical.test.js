import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  canonicalize,
  hexToBytes,
  sha256Bytes,
  sha256Hex,
} from '../src/canonical.js';

test('canonicalize sorts object keys and preserves array order', () => {
  assert.equal(
    canonicalize({ z: 1, a: { d: [true, null, 'x'], b: 2 } }),
    '{"a":{"b":2,"d":[true,null,"x"]},"z":1}',
  );
  assert.equal(canonicalize({ 2: 'b', 10: 'a' }), '{"10":"a","2":"b"}');
  assert.equal(canonicalize(-0), '0');
});

test('canonicalize rejects values that cannot be represented as protocol JSON', () => {
  assert.throws(() => canonicalize({ value: undefined }), /undefined/);
  assert.throws(() => canonicalize([undefined]), /undefined/);
  assert.throws(() => canonicalize(Number.NaN), /finite/);
  assert.throws(() => canonicalize(1n), /bigint/);
  assert.throws(() => canonicalize(new Date(0)), /plain object/);
  assert.throws(() => canonicalize(Array(1)), /sparse/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalize(cyclic), /circular/);
});

test('sha256Hex matches the standard empty and abc vectors', async () => {
  assert.equal(await sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.deepEqual([...await sha256Bytes('abc')], [...hexToBytes('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')]);
});

test('hex and base64url helpers round-trip arbitrary bytes', () => {
  const bytes = new Uint8Array([0, 255, 1, 254, 128]);
  assert.deepEqual(hexToBytes(bytesToHex(bytes)), bytes);
  assert.equal(bytesToBase64Url(bytes), 'AP8B_oA');
  assert.deepEqual(base64UrlToBytes(bytesToBase64Url(bytes)), bytes);
  assert.throws(() => base64UrlToBytes('not base64!'), /base64url/);
});

test('base64url rejects non-canonical encodings of the same bytes', () => {
  const canonical = 'Z8Ti2poPNCMpYldq5pnoe8OjDrrycDc_M3SeeEFFQJtOlHtT6uc5AyJOeKjSzNqQSdYtxJvHh45O5soeS5ajDQ';
  const nonCanonical = `${canonical.slice(0, -1)}R`;
  assert.deepEqual(Buffer.from(nonCanonical, 'base64url'), Buffer.from(canonical, 'base64url'));
  assert.throws(() => base64UrlToBytes(nonCanonical), /canonical/);
});
