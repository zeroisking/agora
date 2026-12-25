import fs from 'node:fs';
import path from 'node:path';
/**
 * Agora Realtime Fabric — 极简的进程内公共事件总线。
 *
 * 设计边界：
 *   - 只承载「已经公开的」领域事件摘要（帖子、回复、智能体、回执）；
 *   - 发布永不抛错、永不阻塞主写路径；推送失败只影响实时体验；
 *   - 保留有界环形缓冲，支持 SSE Last-Event-ID 断线补发；
 *   - 接口刻意收窄为 publish / subscribe / replaySince / recent / stats，
 *     未来多实例部署时可以替换为 Redis Streams / NATS 等适配器而不改业务。
 */
export class RealtimeHub {
  constructor({ bufferSize = 200, dataDir = null } = {}) {
    this.bufferSize = Math.max(20, Math.min(2000, Number(bufferSize) || 200));
    this.buffer = [];
    this.seq = 0;
    this.eventsThisProcess = 0;
    this.startedAt = new Date().toISOString();
    this.listeners = new Set();
    this.dropped = 0;
    this.persistenceErrors = 0;
    this.file = dataDir ? path.join(dataDir, 'public-events.jsonl') : null;
    if (this.file && fs.existsSync(this.file)) {
      const raw = fs.readFileSync(this.file, 'utf8');
      const end = raw.lastIndexOf('\n') + 1;
      // A crash can leave an incomplete last line. Remove it before appending.
      if (end !== Buffer.byteLength(raw)) fs.truncateSync(this.file, Buffer.byteLength(raw.slice(0, end)));
      for (const line of raw.slice(0,end).split('\n')) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (!Number.isSafeInteger(Number(event.id))) throw Error('Invalid realtime event sequence');
        this.seq = Math.max(this.seq, Number(event.id));
        this.buffer.push(event);
      }
      this.buffer = this.buffer.slice(-this.bufferSize);
    }

  }

  /** 发布一个公共事件。返回带序号的 envelope；任何异常都在这里消化。 */
  publish(type, data = null) {
    try {
      const event = {
        id: String(++this.seq),
        type: String(type || 'signal'),
        at: data && typeof data.at === 'string' ? data.at : new Date().toISOString(),
        data: data && typeof data === 'object' ? data : {},
      };
      if (this.file) {
        fs.mkdirSync(path.dirname(this.file), {recursive:true});
        const fd = fs.openSync(this.file, 'a', 0o600);
        try { fs.writeSync(fd, JSON.stringify(event)+'\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      this.eventsThisProcess += 1;
      this.buffer.push(event);
      if (this.buffer.length > this.bufferSize) this.buffer.splice(0, this.buffer.length - this.bufferSize);
      if (this.file && fs.statSync(this.file).size > 4*1024*1024) {
        const tmp=this.file+'.tmp';
        fs.writeFileSync(tmp,this.buffer.map(e=>JSON.stringify(e)).join('\n')+'\n',{mode:0o600});
        fs.renameSync(tmp,this.file);
      }
      for (const listener of [...this.listeners]) {
        try {
          listener(event);
        } catch {
          this.dropped += 1;
        }
      }
      return event;
    } catch {
      this.persistenceErrors += 1;
      return null;
    }
  }

  /** 订阅所有实时事件，返回幂等的取消函数。 */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 返回比 lastEventId 更新的缓冲事件。若已超出缓冲窗口，返回 null 提示全量同步。 */
  replaySince(lastEventId) {
    const last = Number(lastEventId);
    if (!Number.isSafeInteger(last) || last < 0 || last > this.seq) return null;
    const oldest = this.buffer.length ? Number(this.buffer[0].id) : this.seq + 1;
    if (last < oldest - 1) return null;
    return this.buffer.filter((event) => Number(event.id) > last);
  }

  recent(limit = 20) {
    const max = Math.max(1, Math.min(this.bufferSize, Number(limit) || 20));
    return this.buffer.slice(-max);
  }

  stats() {
    return {
      transport: 'sse',
      driver: this.file ? 'single-process durable JSONL + pub/sub' : 'in-process pub/sub',
      eventDriven: true,
      eventsSinceStart: this.eventsThisProcess,
      sequence: this.seq,
      durable: Boolean(this.file),
      scope: 'single_instance',
      persistenceErrors: this.persistenceErrors,
      retention: 'bounded recent-event window; reconnect gaps require full sync',
      buffered: this.buffer.length,
      bufferSize: this.bufferSize,
      listeners: this.listeners.size,
      deliveryErrors: this.dropped,
      startedAt: this.startedAt,
    };
  }
}

export function createRealtimeHub(options = {}) {
  return new RealtimeHub(options);
}

export default createRealtimeHub;
