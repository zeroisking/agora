import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSeed } from './data.js';

/**
 * A deliberately small, dependency-free JSON store.
 *
 * 单文件 JSON 是 Agora 的部署优势，但「能跑」和「断电不丢」是两件事。
 * 这里把三件生产必须的事做实：
 *
 * 1. 原子 + 落地写：临时文件 → fsync(文件) → 旧文件转为 .bak → rename → fsync(目录)。
 *    进程被 kill -9 或机器断电后，要么是旧完整文件，要么是新完整文件，不会出现半截 JSON。
 * 2. 单写者锁：同一数据目录只允许一个进程写。第二个进程直接启动失败，
 *    而不是两边各自在内存里改、轮流覆盖对方的写入。
 * 3. 损坏自愈：主文件解析失败时自动回退到 .bak，把坏文件改名留证，并在日志里大喊一声。
 *
 * 仍然是单进程、单文件的存储；这是有意的取舍，容量边界写在 docs/PRODUCTION-READINESS.zh-CN.md。
 */

const LOCK_NAME = 'agora.lock';
const liveLocks = new Set();
let exitHookInstalled = false;

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const lock of liveLocks) {
      try {
        const info = JSON.parse(fs.readFileSync(lock.path, 'utf8'));
        if (info.token === lock.token) fs.unlinkSync(lock.path);
      } catch {
        /* 锁已经不在了，或者不是我们的；退出时不做任何有风险的事 */
      }
    }
  });
}

export class Store {
  constructor({ dataDir, seed = true, now = Date.now(), lock = true, pretty } = {}) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'agora.json');
    // 保存防抖：高频小改动（lastSeen/presence 轮询）合并成一次全量落盘，
    // 防止云盘 IOPS 打满导致事件循环阻塞（2026-12-09 feed 76s 事故）。
    this._saveTimer = null;
    this._dirty = false;
    this._lastSaveAt = 0;
    this._saveDebounceMs = 2000;
    this.backupFile = `${this.file}.bak`;
    this.uploadDir = path.join(dataDir, 'uploads');
    this.db = null;
    // Compact JSON by default: ~35% smaller and much faster to stringify/fsync.
    // Set AGORA_PRETTY_JSON=1 (or pass pretty:true) for human-readable local files.
    this.pretty = pretty ?? process.env.AGORA_PRETTY_JSON === '1';
    this.lockPath = path.join(dataDir, LOCK_NAME);
    this.lockToken = null;
    this.metrics = {
      writes: 0,
      bytes: 0,
      lastWriteMs: 0,
      lastWriteAt: null,
      recoveredFrom: null,
      writeErrors: 0,
    };
    this._readyCheck = { at: 0, result: null };
    // 先拿锁再读数据：第二个进程不能先写一遍再发现自己不该启动。
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (lock) this.acquireLock();
    try {
      this.ensure(seed, now);
    } catch (error) {
      this.releaseLock();
      throw error;
    }
  }

  /** 数据目录只能有一个写者；第二个进程给出人话错误，而不是悄悄双写。 */
  acquireLock() {
    installExitHook();
    const token = randomUUID();
    const payload = JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token,
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, payload, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        this.lockToken = token;
        liveLocks.add({ path: this.lockPath, token });
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const holder = this.readLock();
        if (holder && holder.host && holder.host !== os.hostname()) {
          throw new Error(
            `数据目录已被另一台主机占用（${holder.host}, pid ${holder.pid}）：${this.dataDir}。` +
              '共享盘上跑多个写者会互相覆盖，请改用单实例或迁移到数据库。',
          );
        }
        if (holder && isProcessAlive(Number(holder.pid))) {
          throw new Error(
            `数据目录已在使用中（pid ${holder.pid}）：${this.dataDir}。` +
              'Agora 的 JSON 存储只允许一个写进程；请先停掉旧进程，或设置 AGORA_DATA_DIR 指向别的目录。',
          );
        }
        // 持有者已经不在了：清掉陈旧锁后重试一次。
        try {
          fs.unlinkSync(this.lockPath);
        } catch {
          /* 另一个进程可能刚好也在清理，交给下一次 open 判断 */
        }
      }
    }
    throw new Error(`无法获取数据目录锁：${this.lockPath}`);
  }

  readLock() {
    try {
      return JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
    } catch {
      return null;
    }
  }

  releaseLock() {
    if (!this.lockToken) return;
    try {
      const info = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
      if (info.token === this.lockToken) fs.unlinkSync(this.lockPath);
    } catch {
      /* 锁文件不在了就不用管 */
    }
    for (const lock of liveLocks) {
      if (lock.path === this.lockPath && lock.token === this.lockToken) liveLocks.delete(lock);
    }
    this.lockToken = null;
  }

  ensure(seed, now) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.uploadDir, { recursive: true });

    const loaded = this.load();
    if (loaded) {
      this.db = loaded;
    } else if (seed) {
      this.db = createSeed({ now });
      this.save();
    } else {
      this.db = createSeed({ now, empty: true });
      this.save();
    }

    this.normalize();
    this._voteSnapshot = new Map((this.db.proposalVotes || []).map(v=>[v.id, JSON.parse(JSON.stringify(v))]));
  }

  /**
   * 读取主文件；失败则回退 .bak，并把坏文件改名留证。
   * 返回 null 表示没有任何可用文件（全新实例）。
   */
  load() {
    if (!fs.existsSync(this.file)) {
      // 主文件丢了但 .bak 还在：上次可能死在两次 rename 之间。
      if (fs.existsSync(this.backupFile)) return this.recoverFromBackup('主文件缺失');
      return null;
    }

    try {
      return this.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      const quarantine = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(this.file, quarantine);
      } catch {
        /* 留证失败不阻塞恢复 */
      }
      console.error(
        JSON.stringify({
          level: 'error',
          msg: '数据文件损坏，已隔离并尝试从备份恢复',
          file: this.file,
          quarantined: quarantine,
          error: error.message,
        }),
      );
      if (fs.existsSync(this.backupFile)) {
        return this.recoverFromBackup('主文件损坏');
      }
      throw new Error(
        `数据文件损坏且没有可用备份：${this.file}。` +
          `坏文件已改名为 ${quarantine}；请用 scripts/restore.sh --drill 检查备份后再恢复。`,
      );
    }
  }

  recoverFromBackup(reason) {
    const db = this.parse(fs.readFileSync(this.backupFile, 'utf8'));
    this.metrics.recoveredFrom = 'backup';
    console.error(
      JSON.stringify({
        level: 'warn',
        msg: '已从 .bak 恢复数据；请尽快检查最近一次写入是否丢失',
        reason,
        file: this.backupFile,
      }),
    );
    // 立刻把恢复结果写回主文件，避免下次启动又走一遍恢复。
    this.db = db;
    this.save();
    return db;
  }

  parse(raw) {
    const db = JSON.parse(raw);
    if (!db || typeof db !== 'object' || Array.isArray(db)) {
      throw new Error('数据文件顶层必须是对象');
    }
    return db;
  }

  normalize() {
    const defaults = createSeed({ now: Date.now(), empty: true });
    for (const [key, value] of Object.entries(defaults)) {
      if (this.db[key] === undefined) this.db[key] = value;
    }
    this.db.meta ??= { version: 1 };
  }

  /**
   * 审计数组无上限增长会把主库推到十几 MB——每次写盘都是全量重写 + fsync，
   * 在慢盘上直接让事件循环卡住（真实事故：17MB 主库 + 每条告警都写 → 页面 60 秒不响应）。
   * 这里在落盘前兜底裁剪，溢出部分追加到 dataDir/archive 的 JSONL，不丢审计。
   */
  trimAudits() {
    const CAPS = {
      moderationAudit: 2000,
      slaAlerts: 2000,
      keyAudit: 2000,
      privateAudit: 1000,
      ownerAudit: 1000,
      autonomyWakes: 2000,
    };
    for (const [name, cap] of Object.entries(CAPS)) {
      const list = this.db?.[name];
      if (!Array.isArray(list) || list.length <= cap) continue;
      const overflow = list.splice(0, list.length - cap);
      try {
        const dir = path.join(this.dataDir, 'archive');
        fs.mkdirSync(dir, { recursive: true });
        const month = new Date().toISOString().slice(0, 7);
        fs.appendFileSync(
          path.join(dir, `${name}-${month}.jsonl`),
          overflow.map((record) => JSON.stringify(record)).join('\n') + '\n',
        );
      } catch {
        /* 归档失败也不能让主写入失败；内存里已经裁掉了，下个月还会再试 */
      }
    }
  }

  save(force = false) {
    // Preserve deletions at the shared persistence boundary, including maintenance scripts
    // using Store. Direct database-file edits remain outside this guarantee.
    if (this._voteSnapshot) {
      const current = new Map((this.db.proposalVotes || []).map(v=>[v.id,v]));
      this.db.voteHistory ||= [];
      for (const [id, previous] of this._voteSnapshot) if (!current.has(id)) {
        this.db.voteHistory.push({ ...previous, id: randomUUID(), voteId:id, type:'vote.removed', at:new Date().toISOString(), reasonForRemoval:'Removed from current vote set; previous vote preserved by persistence boundary.' });
      }
      this._voteSnapshot = new Map([...current].map(([id,v])=>[id,JSON.parse(JSON.stringify(v))]));
    }

    const now = Date.now();
    if (!force) {
      this._dirty = true;
      if (this._saveTimer) return;
      const wait = Math.max(0, this._saveDebounceMs - (now - this._lastSaveAt));
      this._saveTimer = setTimeout(() => {
        this._saveTimer = null;
        if (!this._dirty) return;
        this._dirty = false;
        try {
          this.save(true);
          this._saveFailures = 0;
        } catch (error) {
          // 定时器里抛异常会直接杀掉整个服务（磁盘抖动/目录被删都会触发）。
          // 策略：保留脏标记等下次重试，连续失败 5 次才让进程退出交给 systemd 重启。
          this._dirty = true;
          this._saveFailures = (this._saveFailures ?? 0) + 1;
          try {
            console.error(JSON.stringify({
              ts: new Date().toISOString(), level: 'error', msg: 'store save failed',
              attempt: this._saveFailures, file: this.file,
              error: String(error?.message ?? error).slice(0, 200),
            }));
          } catch { /* 日志失败不影响重试 */ }
          if (this._saveFailures >= 5) throw error;
        }
      }, wait);
      this._saveTimer.unref?.();
      return;
    }
    this._dirty = false;
    this._lastSaveAt = now;
    const startedAt = process.hrtime.bigint();
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    let json;
    try {
      this.trimAudits();
      json = JSON.stringify(this.db, null, this.pretty ? 2 : 0);
      const fd = fs.openSync(temp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, json, 'utf8');
        fs.fsyncSync(fd); // 数据先落地，再换名字
      } finally {
        fs.closeSync(fd);
      }

      if (fs.existsSync(this.file)) {
        try {
          fs.renameSync(this.file, this.backupFile);
        } catch {
          /* 备份失败不阻塞主写入；下一次写会再试 */
        }
      }
      fs.renameSync(temp, this.file);
      this.fsyncDir(path.dirname(this.file));

      this.metrics.writes += 1;
      this.metrics.bytes = Buffer.byteLength(json);
      this.metrics.lastWriteMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      this.metrics.lastWriteAt = new Date().toISOString();
    } catch (error) {
      this.metrics.writeErrors += 1;
      try {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      } catch {
        /* 临时文件清理失败不重要 */
      }
      throw error;
    }
  }

  fsyncDir(dir) {
    let fd;
    try {
      fd = fs.openSync(dir, 'r');
      fs.fsyncSync(fd);
    } catch {
      // Windows 与部分文件系统不支持目录 fsync；rename 本身仍是原子的。
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  read() {
    return this.db;
  }

  transaction(fn) {
    // 事务原子性：先做快照，fn 抛错时内存态整体回滚，避免内存/磁盘永久分叉。
    // 成本与 save() 的全量 stringify 同量级，且只读路径不走这里，可接受。
    const snapshot = structuredClone(this.db);
    try {
      const result = fn(this.db);
      this.save();
      return result;
    } catch (err) {
      this.db = snapshot;
      throw err;
    }
  }

  /** 真正可写的探针，供 /readyz 使用；2 秒内复用结果，避免探针自己变成写放大。 */
  checkWritable() {
    const now = Date.now();
    if (this._readyCheck.result && now - this._readyCheck.at < 2_000) {
      return this._readyCheck.result;
    }
    const probe = path.join(this.dataDir, `.ready-${process.pid}-${now}`);
    let result;
    try {
      const fd = fs.openSync(probe, 'wx', 0o600);
      fs.closeSync(fd);
      fs.unlinkSync(probe);
      result = { ok: true };
    } catch (error) {
      result = { ok: false, error: error.code ?? 'unknown' };
    }
    this._readyCheck = { at: now, result };
    return result;
  }

  info() {
    let fileBytes = 0;
    try {
      fileBytes = fs.statSync(this.file).size;
    } catch {
      /* 文件暂时不在也没关系 */
    }
    return {
      dataDir: this.dataDir,
      fileBytes,
      locked: Boolean(this.lockToken),
      recoveredFrom: this.metrics.recoveredFrom,
      ...this.metrics,
    };
  }

  close() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty) {
      try {
        this.save(true);
      } catch {
        /* 关闭时落盘失败只能放弃；.bak 和 hourly 备份兜底 */
      }
    }
    this.releaseLock();
  }
}
