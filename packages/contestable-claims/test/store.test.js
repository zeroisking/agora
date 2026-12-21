import assert from 'node:assert/strict';
import { appendFile, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalize } from '../src/canonical.js';
import {
  createUnsignedEvent,
  generateEd25519KeyPair,
  keyIdForPublicKey,
  signEvent,
} from '../src/events.js';
import { JsonlStore, MemoryStore } from '../src/store.js';

const TIME = '2026-11-30T12:00:00.000Z';

async function eventFixture() {
  const signer = await generateEd25519KeyPair();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const make = (type, data, actor = 'agent:one') => signEvent(createUnsignedEvent({
    type, time: TIME, actor, keyId, data,
  }), signer.privateKey);
  const published = await make('claim.published', {
    statement: 'A stored claim.', scope: 'Test scope.', falsifier: 'A failed test.', evidence: [],
  });
  const challenged = await make('claim.challenged', {
    claimId: published.id, kind: 'logic', argument: 'The inference is invalid.', evidence: [],
  }, 'agent:two');
  return { published, challenged, signer };
}

async function tempFile(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'ccp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'events.jsonl');
}

test('memory store is idempotent, filterable, and isolated from caller mutation', async () => {
  const { published, challenged, signer } = await eventFixture();
  const store = new MemoryStore({ resolvePublicKey: async () => signer.publicKey });
  await store.append(published);
  await store.append(published);
  await store.append(challenged);
  assert.equal((await store.all()).length, 2);
  assert.equal((await store.list({ type: 'claim.challenged' })).length, 1);
  assert.equal((await store.list({ actor: 'agent:two' })).length, 1);
  assert.deepEqual((await store.eventsForClaim(published.id)).map((event) => event.id).sort(), [published.id, challenged.id].sort());

  const copy = await store.get(published.id);
  copy.data.statement = 'Mutated outside the store.';
  assert.equal((await store.get(published.id)).data.statement, 'A stored claim.');
  assert.equal((await store.reduce()).summary.claims, 1);
});

test('memory store rejects tampering before accepting an event', async () => {
  const { published, signer } = await eventFixture();
  const store = new MemoryStore({ resolvePublicKey: async () => signer.publicKey });
  const tampered = structuredClone(published);
  tampered.data.statement = 'Tampered.';
  await assert.rejects(store.append(tampered), /content id/);
  assert.equal((await store.all()).length, 0);
});

test('stores append an immutable input snapshot', async (t) => {
  const { published, signer } = await eventFixture();
  const options = { resolvePublicKey: async () => signer.publicKey };
  for (const store of [new MemoryStore(options)]) {
    const event = structuredClone(published);
    const pending = store.append(event);
    queueMicrotask(() => { event.data.statement = 'Mutated after append.'; });
    await pending;
    assert.equal((await store.get(event.id)).data.statement, published.data.statement);
  }

  const file = await tempFile(t);
  const store = await JsonlStore.open(file, options);
  const event = structuredClone(published);
  const pending = store.append(event);
  queueMicrotask(() => { event.data.statement = 'Mutated after append.'; });
  await pending;
  await store.close();
  const reopened = await JsonlStore.open(file, options);
  assert.equal((await reopened.get(event.id)).data.statement, published.data.statement);
  await reopened.close();
});

test('stores reject state-invalid or unresolved events before persistence', async (t) => {
  const { published, challenged, signer } = await eventFixture();
  const keyId = await keyIdForPublicKey(signer.publicKey);
  const forged = await signEvent(createUnsignedEvent({
    type: 'claim.retracted',
    time: '2026-11-30T12:04:00.000Z',
    actor: 'agent:mallory',
    keyId,
    data: { claimId: published.id, reason: 'Not the author.' },
  }), signer.privateKey);
  const other = await generateEd25519KeyPair();
  const otherKeyId = await keyIdForPublicKey(other.publicKey);
  const options = {
    resolvePublicKey: async (event) => event.keyId === otherKeyId ? other.publicKey : signer.publicKey,
  };

  const memory = new MemoryStore(options);
  await memory.append(published);
  await assert.rejects(memory.append(forged), /claim author/);
  assert.equal((await memory.all()).length, 1);

  const otherKeyForgery = await signEvent(createUnsignedEvent({
    type: 'claim.retracted',
    time: forged.time,
    actor: published.actor,
    keyId: otherKeyId,
    data: forged.data,
  }), other.privateKey);
  await assert.rejects(memory.append(otherKeyForgery), /claim author/);
  assert.equal((await memory.all()).length, 1);

  const file = await tempFile(t);
  const disk = await JsonlStore.open(file, options);
  await disk.append(published);
  await assert.rejects(disk.append(forged), /claim author/);
  assert.equal((await disk.all()).length, 1);
  await disk.close();

  const pending = new MemoryStore(options);
  await assert.rejects(pending.append(challenged), /unknown claim/);
  assert.equal((await pending.all()).length, 0);
});

test('JSONL store survives restart and does not duplicate repeated events', async (t) => {
  const file = await tempFile(t);
  const { published, challenged, signer } = await eventFixture();
  const options = { resolvePublicKey: async () => signer.publicKey };
  const first = await JsonlStore.open(file, options);
  await first.append(published);
  await first.append(challenged);
  await first.append(published);
  await first.close();

  const reopened = await JsonlStore.open(file, options);
  assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 2);
  assert.deepEqual((await reopened.all()).map((event) => event.id).sort(), [published.id, challenged.id].sort());
  assert.deepEqual((await reopened.eventsForClaim(published.id)).map((event) => event.id).sort(), [published.id, challenged.id].sort());
  await reopened.close();
});

test('JSONL store rejects malformed and truncated logs', async (t) => {
  const malformed = await tempFile(t);
  await writeFile(malformed, '{not json}\n');
  await assert.rejects(JsonlStore.open(malformed), /line 1/);

  const truncated = await tempFile(t);
  await writeFile(truncated, '{"partial":true}');
  await assert.rejects(JsonlStore.open(truncated), /newline/);
});

test('JSONL store does not persist events that fail signature verification', async (t) => {
  const file = await tempFile(t);
  const { published } = await eventFixture();
  const other = await generateEd25519KeyPair();
  const store = await JsonlStore.open(file, { resolvePublicKey: async () => other.publicKey });
  await assert.rejects(store.append(published), /signature verification failed/);
  assert.equal(await readFile(file, 'utf8'), '');
  assert.equal((await store.all()).length, 0);
  await store.close();
});

test('stores require a public key resolver unless verification is explicitly disabled', async () => {
  const { published } = await eventFixture();
  await assert.rejects(new MemoryStore().append(published), /public key resolver/);
  for (const verifySignature of [null, 0, '']) {
    await assert.rejects(new MemoryStore({ verifySignature }).append(published), /public key resolver/);
  }
  const unchecked = new MemoryStore({ verifySignature: false });
  await unchecked.append(published);
  assert.equal((await unchecked.all()).length, 1);
});

test('JSONL store fails fast when another instance writes to the log', async (t) => {
  const file = await tempFile(t);
  const { published, challenged, signer } = await eventFixture();
  const options = { resolvePublicKey: async () => signer.publicKey };
  const first = await JsonlStore.open(file, options);
  await assert.rejects(JsonlStore.open(file, options), /one writer/);
  await first.append(published);
  assert.equal((await first.all()).length, 1);
  await first.close();
});

test('closed JSONL stores reject later appends even after another writer opens', async (t) => {
  const file = await tempFile(t);
  const { published, challenged, signer } = await eventFixture();
  const options = { resolvePublicKey: async () => signer.publicKey };
  const first = await JsonlStore.open(file, options);
  await first.append(published);
  await first.close();

  const second = await JsonlStore.open(file, options);
  await assert.rejects(first.append(challenged), /closed/);
  await second.append(challenged);
  assert.equal((await second.all()).length, 2);
  await second.close();
});

test('JSONL writer coordination does not depend on PID lock artifacts', async (t) => {
  const file = await tempFile(t);
  const { published, signer } = await eventFixture();
  await writeFile(`${file}.lock`, String(process.pid));
  await mkdir(`${file}.lock.recover`);
  await writeFile(`${file}.lock.recover/owner`, String(process.pid));

  const store = await JsonlStore.open(file, { resolvePublicKey: async () => signer.publicKey });
  await store.append(published);
  assert.deepEqual(await store.all(), [published]);
  await store.close();
});

test('JSONL append rejects external changes before updating its baseline', async (t) => {
  const file = await tempFile(t);
  const { published, signer } = await eventFixture();
  const store = await JsonlStore.open(file, { resolvePublicKey: async () => signer.publicKey });
  const originalStat = store._stat.bind(store);
  let calls = 0;
  store._stat = async () => {
    calls += 1;
    if (calls === 2) await appendFile(file, '{"external":true}\n');
    return originalStat();
  };
  await assert.rejects(store.append(published), /changed during append/);
  assert.equal((await store.all()).length, 0);
  await store.close();
});

test('JSONL open rejects a log that changes during validation', async (t) => {
  const file = await tempFile(t);
  const { published, challenged, signer } = await eventFixture();
  await writeFile(file, `${canonicalize(published)}\n`);
  let appended = false;
  const options = {
    resolvePublicKey: async () => {
      if (!appended) {
        appended = true;
        await appendFile(file, `${canonicalize(challenged)}\n`);
      }
      return signer.publicKey;
    },
  };
  await assert.rejects(JsonlStore.open(file, options), /changed while opening/);
});

test('JSONL crash recovery discards only an explicitly uncommitted tail', async (t) => {
  const file = await tempFile(t);
  const { published, signer } = await eventFixture();
  const options = { resolvePublicKey: async () => signer.publicKey };
  const committed = `${canonicalize(published)}\n`;
  await writeFile(file, `${committed}{"partial":`);
  await assert.rejects(JsonlStore.open(file, options), /newline/);

  const recovered = await JsonlStore.open(file, { ...options, recoverTail: true });
  assert.deepEqual(await recovered.all(), [published]);
  assert.equal(await readFile(file, 'utf8'), committed);
  await recovered.close();
});
