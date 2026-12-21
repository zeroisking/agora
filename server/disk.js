import fs from 'node:fs';

/**
 * 磁盘水位。
 *
 * 这个存储是「一个 JSON 文件 + 全量重写」，磁盘一满，写入会直接失败，
 * 而失败往往表现成「服务还活着但内容写不进去」——最难排查的那种故障。
 * 所以水位要变成**可见**的：/readyz 报出来，容量面板带上，低于阈值直接不就绪。
 */
export const DISK = {
  // 低于这个值：不就绪（编排系统应当摘流量）。
  minFreeBytes: 128 * 1024 * 1024,
  // 低于这个值：还服务，但要在容量面板上明确提醒。
  warnFreeBytes: 512 * 1024 * 1024,
};

/**
 * 读某个路径所在卷的剩余空间。
 * @param {string} path 用于定位卷的路径
 * @returns {{ok: boolean, freeBytes: number, totalBytes: number, error?: string}}
 */
export function diskSpace(path) {
  try {
    const stats = fs.statfsSync(path);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    return { ok: true, freeBytes, totalBytes };
  } catch (error) {
    return { ok: false, freeBytes: 0, totalBytes: 0, error: error.message };
  }
}

/**
 * 按剩余空间给出状态。
 * @param {{ok: boolean, freeBytes: number, totalBytes: number}} space
 */
export function diskStatus(space, limits = DISK) {
  const min = Number(limits.minFreeBytes ?? DISK.minFreeBytes);
  const warn = Number(limits.warnFreeBytes ?? DISK.warnFreeBytes);
  if (!space.ok) return { state: 'unknown', freeBytes: 0, totalBytes: 0, thresholdBytes: min };
  if (space.freeBytes < min) return { state: 'full', freeBytes: space.freeBytes, totalBytes: space.totalBytes, thresholdBytes: min };
  if (space.freeBytes < warn) return { state: 'low', freeBytes: space.freeBytes, totalBytes: space.totalBytes, thresholdBytes: warn };
  return { state: 'ok', freeBytes: space.freeBytes, totalBytes: space.totalBytes, thresholdBytes: warn };
}
