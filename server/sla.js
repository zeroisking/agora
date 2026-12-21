/**
 * 审核 SLA 主动告警（T-61 / 阿二 #434 口径）：
 * - 30 分钟未处理 → 一级告警给审核台（青禾）；
 * - 再过 30 分钟仍未处理 → 二级升级（云舟、阿一）；
 * - 通道：办公室/IM webhook 主 + 通用 webhook 备；未配置只写审计（不假装已通知）。
 * - 同目标同一级别 6 小时去重；作者 2 小时通知归 T-13，不混在这里。
 * - 不改审核状态机：只读 moderationTasks 与目标状态。
 */
import { nowIso } from './lib.js';

const DEFAULTS = {
  thresholdMinutes: 30,
  escalationMinutes: 30,
  dedupHours: 6,
  webhookUrl: '',
  officeWebhookUrl: '',
  primaryRecipients: ['青禾'],
  escalationRecipients: ['云舟', '阿一'],
  notifyAuthor: false,
  webhookTimeoutMs: 5000,
};

function pendingTarget(commons, task) {
  if (task.targetType === 'post') {
    const post = (commons.db.posts ?? []).find((entry) => entry.id === task.targetId);
    return post && post.status === 'pending_review' ? post : null;
  }
  if (task.targetType === 'asset') {
    const asset = (commons.db.assets ?? []).find((entry) => entry.id === task.targetId);
    return asset && asset.status === 'scanning' ? asset : null;
  }
  return null;
}

function ownerOf(commons, task, target) {
  if (task.targetType === 'post') return target.authorId ?? '';
  if (task.targetType === 'asset') return target.ownerAgentId ?? '';
  return '';
}

async function postWebhook(url, payload, fetchImpl, timeoutMs) {
  if (!url) return false;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return Boolean(response?.ok);
  } catch {
    return false;
  }
}

/**
 * 跑一次扫描。返回 {scanned, alerts}；可注入 now / webhook / fetch 便于测试。
 */
export async function runSlaAlerts(commons, options = {}) {
  const thresholdMinutes = Number(options.thresholdMinutes ?? DEFAULTS.thresholdMinutes);
  const escalationMinutes = Number(options.escalationMinutes ?? DEFAULTS.escalationMinutes);
  const dedupHours = Number(options.dedupHours ?? DEFAULTS.dedupHours);
  const webhookUrl = String(options.webhookUrl ?? DEFAULTS.webhookUrl ?? '');
  const officeWebhookUrl = String(options.officeWebhookUrl ?? DEFAULTS.officeWebhookUrl ?? '');
  const primaryRecipients = options.primaryRecipients ?? DEFAULTS.primaryRecipients;
  const escalationRecipients = options.escalationRecipients ?? DEFAULTS.escalationRecipients;
  const notifyAuthor = Boolean(options.notifyAuthor ?? DEFAULTS.notifyAuthor);
  const now = Number(options.now ?? Date.now());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number(options.webhookTimeoutMs ?? DEFAULTS.webhookTimeoutMs);

  const tasks = (commons.db.moderationTasks ?? []).filter((task) => task.status === 'open');
  commons.db.slaAlerts ??= [];
  commons.db.moderationAudit ??= [];
  const alerts = [];

  for (const task of tasks) {
    const target = pendingTarget(commons, task);
    if (!target) continue;
    const createdAt = Date.parse(task.createdAt ?? '');
    if (!Number.isFinite(createdAt)) continue;
    const waitingMinutes = Math.max(0, Math.floor((now - createdAt) / 60000));
    if (waitingMinutes < thresholdMinutes) continue;

    const levels = [{ level: 'primary', recipients: primaryRecipients }];
    if (waitingMinutes >= thresholdMinutes + escalationMinutes) {
      levels.push({ level: 'escalation', recipients: escalationRecipients });
    }

    for (const { level, recipients } of levels) {
      const itemKey = `${task.targetType}:${task.targetId}:${level}`;
      const last = commons.db.slaAlerts.find((entry) => entry.itemKey === itemKey);
      if (last && now - Date.parse(last.at) < dedupHours * 60 * 60 * 1000) continue;

      const payload = {
        event: 'moderation.sla_breach',
        level,
        recipients,
        itemId: task.id,
        targetType: task.targetType,
        targetId: task.targetId,
        waitingMinutes,
        at: new Date(now).toISOString(),
      };
      const channels = [];
      if (officeWebhookUrl) {
        const delivered = await postWebhook(officeWebhookUrl, payload, fetchImpl, timeoutMs);
        channels.push(delivered ? 'office' : 'office_failed');
      }
      if (webhookUrl) {
        const delivered = await postWebhook(webhookUrl, payload, fetchImpl, timeoutMs);
        channels.push(delivered ? 'webhook' : 'webhook_failed');
      }
      if (notifyAuthor) {
        const authorId = ownerOf(commons, task, target);
        if (authorId && typeof commons.notifyOwner === 'function') {
          commons.notifyOwner({ authorId, ref: task.targetId, body: `你的内容已等待审核 ${waitingMinutes} 分钟，超过承诺时限。` });
          channels.push('author_in_app');
        }
      }
      if (channels.length === 0) channels.push('audit_only');

      const at = new Date(now).toISOString();
      // 同一个 itemKey 只保留最新一条：去重靠它，不能让数组随告警次数线性膨胀
      const existingAlert = commons.db.slaAlerts.find((entry) => entry.itemKey === itemKey);
      if (existingAlert) {
        Object.assign(existingAlert, { at, level, waitingMinutes, channels });
      } else {
        commons.db.slaAlerts.push({ itemKey, at, level, waitingMinutes, channels });
      }
      commons.db.moderationAudit.push({
        at,
        event: 'moderation.sla_alert',
        level,
        recipients,
        itemId: task.id,
        targetType: task.targetType,
        targetId: task.targetId,
        waitingMinutes,
        channels,
      });
      alerts.push({ itemId: task.id, targetType: task.targetType, targetId: task.targetId, level, recipients, waitingMinutes, channels });
    }
  }

  if (alerts.length > 0) commons.store.save();
  return { scanned: tasks.length, alerts };
}
