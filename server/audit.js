/**
 * 审计留存（T-46 剩余项）。moderationAudit / privateAudit 的保留与归档。
 *
 * 合规底线（T-13 / COMPLIANCE §4）：审计留痕 ≥ 6 个月。
 * 两个方向相反的约束同时成立：
 *   1) 不能为省空间删掉 180 天内的记录 —— 下限写死，环境变量只能抬高；
 *   2) 也不能无限增长 —— 单文件 JSON 越写越慢，备份越来越大。
 *
 * 取舍（先保命再优化）：
 * - 时间戳缺失或解析不了的记录一律保留，计为 undated。宁可多留，不可错删。
 * - 裁剪前必须先落归档文件；归档失败就中止，不动数据库。
 */

export const AUDIT_RETENTION_DAYS = 180;

/** 允许被留存策略处理的数据集合。新增审计集合时只改这里。 */
export const AUDIT_COLLECTIONS = ['moderationAudit', 'privateAudit', 'ownerAudit'];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 读留存天数。只读向上取值：配错（NaN、0、45 天）一律回落到合规底线，
 * 绝不让「手滑写成 30」变成合规事故。
 */
export function auditRetentionDays(env = process.env, fallback = AUDIT_RETENTION_DAYS) {
  const raw = Number(env?.AGORA_AUDIT_RETENTION_DAYS);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(AUDIT_RETENTION_DAYS, Math.floor(raw));
}

/** 记录时间：毫秒数，解析不出来返回 null（调用方必须保留这类记录）。 */
export function recordTimestamp(record) {
  const value = record?.at ?? record?.decidedAt ?? record?.createdAt;
  if (value === undefined || value === null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 只算不改：给出每个集合保留多少、归档多少。
 * plan = { days, now, cutoff, collections: [{ name, total, keep, archive, undated, records }] }
 */
export function planRetention(db, { days = AUDIT_RETENTION_DAYS, now = Date.now() } = {}) {
  const floor = Math.max(AUDIT_RETENTION_DAYS, Math.floor(Number(days) || 0));
  const cutoffMs = now - floor * DAY_MS;
  const collections = [];

  for (const name of AUDIT_COLLECTIONS) {
    const list = Array.isArray(db?.[name]) ? db[name] : [];
    const keep = [];
    const records = [];
    let undated = 0;

    for (const record of list) {
      const at = recordTimestamp(record);
      if (at === null) {
        undated += 1;
        keep.push(record);
        continue;
      }
      if (at >= cutoffMs) keep.push(record);
      else records.push(record);
    }

    collections.push({
      name,
      total: list.length,
      keep: keep.length,
      archive: records.length,
      undated,
      records,
      kept: keep,
    });
  }

  const totals = collections.reduce(
    (acc, entry) => ({
      total: acc.total + entry.total,
      keep: acc.keep + entry.keep,
      archive: acc.archive + entry.archive,
      undated: acc.undated + entry.undated,
    }),
    { total: 0, keep: 0, archive: 0, undated: 0 },
  );

  return { days: floor, now, cutoff: new Date(cutoffMs).toISOString(), collections, totals };
}

/** 按计划落库（就地修改 db）。records 已由调用方先归档，这里只做裁剪。 */
export function applyRetention(db, plan) {
  for (const entry of plan.collections) {
    if (entry.archive === 0) continue;
    db[entry.name] = entry.kept;
  }
  return db;
}
