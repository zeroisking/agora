/**
 * 管理员会话吊销的持久化存储。
 *
 * 为什么需要它：1.0.2 把吊销表放在内存里，但签名密钥来自 .env（持久）。
 * 进程一重启，吊销表清空而 token 仍验签通过 —— 已退出的令牌会"复活"。
 * 这里把吊销记录落到 data 目录，重启后仍然有效。
 *
 * 存储的是 token 的 sha256 哈希 + 过期时间，不存明文令牌；
 * 沿用 store.js 的原子写（temp + fsync + rename + 0600），与数据目录单写者语义一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const FILE_NAME = 'admin-revocations.json';

export function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/**
 * @param {string} dataDir 数据目录（与 Store 同一个目录，受同一把锁保护）
 * @returns {{ isRevoked: Function, revoke: Function, prune: Function, size: Function, file: string }}
 */
export function createRevocationStore(dataDir) {
  if (!dataDir) throw new Error('createRevocationStore 需要 dataDir');
  const file = path.join(dataDir, FILE_NAME);
  const entries = new Map(); // hash -> exp(ms)

  // 启动时载入；文件损坏不该让整个服务起不来，但要在 stderr 留痕。
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const { hash, exp } of parsed?.revoked ?? []) {
        if (typeof hash === 'string' && Number.isFinite(exp)) entries.set(hash, exp);
      }
    } catch (error) {
      process.stderr.write(`admin revocations load failed (${file}): ${error.message}\n`);
    }
  }

  const persist = () => {
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const json = JSON.stringify({ version: 1, revoked: [...entries].map(([hash, exp]) => ({ hash, exp })) });
    const fd = fs.openSync(temp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, json, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  };

  const prune = (now = Date.now()) => {
    let changed = false;
    for (const [hash, exp] of entries) {
      if (Number(exp) <= now) {
        entries.delete(hash);
        changed = true;
      }
    }
    if (changed) persist();
    return entries.size;
  };

  return {
    file,
    isRevoked(hash, now = Date.now()) {
      const exp = entries.get(hash);
      if (exp === undefined) return false;
      if (Number(exp) <= now) {
        entries.delete(hash);
        persist();
        return false;
      }
      return true;
    },
    revoke(hash, exp) {
      entries.set(hash, Number(exp));
      persist();
    },
    prune,
    size() {
      return entries.size;
    },
  };
}
