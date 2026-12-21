import {
  mkdir,
  open as openFile,
  readFile,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { canonicalize } from './canonical.js';
import { assertEvent, eventId, verifyEvent } from './events.js';
import { reduceEvents } from './state.js';

export class MemoryStore {
  constructor({ resolvePublicKey, verifySignature = true } = {}) {
    this._events = new Map();
    this._resolvePublicKey = resolvePublicKey;
    this._verifySignature = verifySignature !== false;
  }

  async _validate(event) {
    assertEvent(event);
    const { sig, ...signed } = event;
    const { id, ...unsigned } = signed;
    if (id !== await eventId(unsigned)) throw new Error('event content id does not match its payload');
    const previous = this._events.get(id);
    if (previous) {
      if (canonicalize(previous) !== canonicalize(event)) throw new Error('conflicting event id');
      return false;
    }
    if (this._verifySignature) {
      if (typeof this._resolvePublicKey !== 'function') {
        throw new Error('a public key resolver is required when signature verification is enabled');
      }
      const publicKey = await this._resolvePublicKey(event);
      if (!await verifyEvent(event, publicKey)) {
        throw new Error(`event signature verification failed: ${id}`);
      }
    }
    return true;
  }

  async _assertAppendState(event) {
    await reduceEvents([...this._events.values(), event]);
  }

  _commit(event) {
    this._events.set(event.id, structuredClone(event));
  }

  async append(event) {
    const snapshot = structuredClone(event);
    if (await this._validate(snapshot)) {
      await this._assertAppendState(snapshot);
      this._commit(snapshot);
    }
    return structuredClone(snapshot);
  }

  async get(id) {
    const event = this._events.get(id);
    return event ? structuredClone(event) : null;
  }

  async list({ type, actor, claimId, limit } = {}) {
    const events = [...this._events.values()]
      .filter((event) => !type || event.type === type)
      .filter((event) => !actor || event.actor === actor)
      .filter((event) => !claimId || event.id === claimId || event.data.claimId === claimId || event.data.parentId === claimId)
      .sort((left, right) => left.time.localeCompare(right.time) || left.id.localeCompare(right.id));
    return structuredClone(limit === undefined ? events : events.slice(0, Math.max(0, limit)));
  }

  async all() {
    return this.list();
  }

  async eventsForClaim(claimId) {
    return this.list({ claimId });
  }

  async reduce() {
    return reduceEvents([...this._events.values()]);
  }
}

export class JsonlStore extends MemoryStore {
  constructor(file, options = {}) {
    super(options);
    this.file = file;
    this._queue = Promise.resolve();
    this._server = null;
    this._fileSignature = null;
    this._recoverTail = options.recoverTail === true;
    this._closed = false;
    this._closePromise = null;
  }

  async _acquireLock() {
    const digest = createHash('sha256').update(path.resolve(this.file)).digest();
    const port = 20000 + (digest.readUInt32BE(0) % 40000);
    const server = createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error.code === 'EADDRINUSE'
          ? new Error('JSONL store is already open; only one writer is allowed')
          : error);
      };
      const onListening = () => resolve();
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
    this._server = server;
  }

  async _stat() {
    return stat(this.file);
  }

  _signatureFor(info) {
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  }

  async _signature() {
    return this._signatureFor(await this._stat());
  }

  static async open(file, options = {}) {
    const store = new JsonlStore(file, options);
    await mkdir(path.dirname(file), { recursive: true });
    try {
      await store._acquireLock();
      let content;
      let before;
      try {
        before = await store._signature();
        content = await readFile(file, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await writeFile(file, '', { flag: 'a' });
        content = '';
        before = await store._signature();
      }
      if (content && !content.endsWith('\n')) {
        if (!store._recoverTail) throw new Error('JSONL log must end with a newline');
        const committedLength = content.lastIndexOf('\n') + 1;
        await truncate(file, committedLength);
        content = content.slice(0, committedLength);
        before = await store._signature();
      }
      if (content) {
        const lines = content.slice(0, -1).split('\n');
        for (let index = 0; index < lines.length; index += 1) {
          let event;
          try {
            event = JSON.parse(lines[index]);
          } catch (error) {
            throw new Error(`invalid JSONL line ${index + 1}: ${error.message}`);
          }
          try {
            if (await store._validate(event)) store._commit(event);
          } catch (error) {
            throw new Error(`invalid JSONL line ${index + 1}: ${error.message}`);
          }
        }
      }
      await reduceEvents([...store._events.values()]);
      const after = await store._signature();
      if (after !== before) throw new Error('JSONL log changed while opening; only one writer is allowed');
      store._fileSignature = after;
      return store;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  append(event) {
    if (this._closed) return Promise.reject(new Error('JSONL store is closed'));
    let snapshot;
    try {
      snapshot = structuredClone(event);
    } catch (error) {
      return Promise.reject(error);
    }
    const result = this._queue.then(() => this._append(snapshot));
    this._queue = result.catch(() => {});
    return result;
  }

  async _append(event) {
    if (!await this._validate(event)) return structuredClone(event);
    await this._assertAppendState(event);
    const line = `${canonicalize(event)}\n`;
    const before = await this._stat();
    if (this._signatureFor(before) !== this._fileSignature) {
      throw new Error('JSONL log changed outside this store; only one writer is allowed');
    }
    const handle = await openFile(this.file, 'a');
    let after;
    try {
      const beforeWrite = await handle.stat();
      if (this._signatureFor(beforeWrite) !== this._signatureFor(before)) {
        throw new Error('JSONL log changed outside this store; only one writer is allowed');
      }
      await handle.writeFile(line, 'utf8');
      await handle.sync();
      after = await this._stat();
    } finally {
      await handle.close();
    }
    if (after.dev !== before.dev || after.ino !== before.ino
        || after.size !== before.size + Buffer.byteLength(line)) {
      throw new Error('JSONL log changed during append; only one writer is allowed');
    }
    this._fileSignature = this._signatureFor(after);
    this._commit(event);
    return structuredClone(event);
  }

  close() {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    this._closePromise = this._close();
    return this._closePromise;
  }

  async _close() {
    await this._queue;
    const server = this._server;
    this._server = null;
    if (!server) return;
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}
