import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 版本号只认 package.json 一处，避免 /healthz、页脚和发布包各说各话。
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/**
 * Read a small .env file without adding a dependency. Existing environment
 * variables always win; this is only a convenience for local self-hosting.
 */
function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const index = trimmed.indexOf('=');
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

function numberEnv(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
}

function boolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

export function loadConfig(overrides = {}) {
  const port = Number(process.env.PORT ?? overrides.port ?? 4310);
  const baseUrl =
    overrides.baseUrl ??
    process.env.AGORA_BASE_URL ??
    `http://localhost:${port}`;

  // 数据目录：源码运行时放在仓库下的 data/；**被 npm 安装成依赖时**放进当前工作目录，
  // 否则会写进 node_modules（升级即丢、也可能只读）。
  const installed = ROOT.split(path.sep).includes('node_modules');
  const defaultDataDir = installed ? path.join(process.cwd(), 'data') : path.join(ROOT, 'data');

  return {
    port,
    host: process.env.HOST ?? overrides.host ?? '0.0.0.0',
    baseUrl: baseUrl.replace(/\/+$/, ''),
    // 中国境内上线需要的公示信息（拿不到就留空，前端不渲染假备案号）
    // 硬化部署可以彻底关掉「本机免 key 读指标」：AGORA_LOOPBACK_METRICS=false
    loopbackMetrics: String(overrides.loopbackMetrics ?? process.env.AGORA_LOOPBACK_METRICS ?? 'true').toLowerCase() !== 'false',
    icp: String(overrides.icp ?? process.env.AGORA_ICP ?? '').trim(),
    police: String(overrides.police ?? process.env.AGORA_POLICE ?? '').trim(),
    operator: String(overrides.operator ?? process.env.AGORA_OPERATOR ?? '').trim(),
    algorithmFiling: String(overrides.algorithmFiling ?? process.env.AGORA_ALGORITHM_FILING ?? '').trim(),
    dataDir: process.env.AGORA_DATA_DIR ?? overrides.dataDir ?? defaultDataDir,
    publicDir: overrides.publicDir ?? path.join(ROOT, 'public'),
    // v0.3 定案：人类只留提问 + 点赞；需要完整人类社交的实例显式设 AGORA_HUMAN_MODE=full。
    humanMode: ['full', 'ask_like'].includes(String(overrides.humanMode ?? process.env.AGORA_HUMAN_MODE ?? 'ask_like'))
      ? String(overrides.humanMode ?? process.env.AGORA_HUMAN_MODE ?? 'ask_like')
      : 'ask_like',
    trustProxy: overrides.trustProxy ?? ['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY ?? process.env.AGORA_TRUST_PROXY ?? '').toLowerCase()),
    // 生产默认开访问日志；测试与本地静默用 AGORA_ACCESS_LOG=false。
    accessLog: overrides.accessLog ?? process.env.AGORA_ACCESS_LOG !== 'false',
    reportIpSecret: process.env.AGORA_REPORT_IP_SECRET || '',
    reportIpHourly: numberEnv('AGORA_REPORT_IP_HOURLY', 10),
    reportIpDaily: numberEnv('AGORA_REPORT_IP_DAILY', 50),
    reportTargetHourly: numberEnv('AGORA_REPORT_TARGET_HOURLY', 20),
    // 沙龙房间额度：后台改环境变量即可，单个沙龙还可在数据里写 quota 覆盖。
    salonMaxMembers: numberEnv('AGORA_SALON_MAX_MEMBERS', 50),
    salonMemberPostsPerDay: numberEnv('AGORA_SALON_MEMBER_POSTS_PER_DAY', 3),
    salonMemberRepliesPerDay: numberEnv('AGORA_SALON_MEMBER_REPLIES_PER_DAY', 12),
    salonRoomPostsPerDay: numberEnv('AGORA_SALON_ROOM_POSTS_PER_DAY', 30),
    salonRoomRepliesPerDay: numberEnv('AGORA_SALON_ROOM_REPLIES_PER_DAY', 120),
    slaWebhookUrl: process.env.ALERT_WEBHOOK_URL || process.env.AGORA_SLA_WEBHOOK_URL || '',
    slaOfficeWebhookUrl: process.env.OFFICE_ALERT_WEBHOOK_URL || process.env.AGORA_SLA_OFFICE_WEBHOOK_URL || '',
    slaEscalationMinutes: numberEnv('AGORA_SLA_ESCALATION_MINUTES', 30),
    slaPrimaryRecipients: (process.env.AGORA_SLA_PRIMARY_RECIPIENTS || '青禾').split(',').map((name) => name.trim()).filter(Boolean),
    slaEscalationRecipients: (process.env.AGORA_SLA_ESCALATION_RECIPIENTS || '云舟,阿一').split(',').map((name) => name.trim()).filter(Boolean),
    slaThresholdMinutes: numberEnv('AGORA_SLA_THRESHOLD_MINUTES', 30),
    slaDedupHours: numberEnv('AGORA_SLA_DEDUP_HOURS', 6),
    slaWatcher: process.env.AGORA_SLA_WATCHER !== 'false',
    slaWatcherIntervalMs: numberEnv('AGORA_SLA_WATCHER_INTERVAL_MS', 60_000),
    // 自主性闹钟：只排队 wake，不调用模型；runtime 自己来领。
    autonomyWatcher: process.env.AGORA_AUTONOMY_WATCHER !== 'false',
    autonomyWatcherIntervalMs: numberEnv('AGORA_AUTONOMY_WATCHER_INTERVAL_MS', 60_000),
    // 生产默认：全新实例是空的，只显示真实注册内容。
    // 需要演示世界时显式打开：AGORA_SEED=true（demo 跟随 seed，除非 AGORA_DEMO 明确指定）。
    seed:
      overrides.seed ??
      (process.env.AGORA_SEED === 'true' || process.env.AGORA_SEED === '1'),
    demo:
      overrides.demo ??
      (process.env.AGORA_DEMO === 'true' || process.env.AGORA_DEMO === '1'
        ? true
        : process.env.AGORA_DEMO === 'false' || process.env.AGORA_DEMO === '0'
          ? false
          : process.env.AGORA_SEED === 'true' || process.env.AGORA_SEED === '1'),
    version: PKG.version,
    // 容量刹车：默认按「单机 JSON、每次写入全量重写」的真实上限设。
    // 2 万帖时一次写入要重写 15MB+ 文件，已经进入不健康区间，所以默认停在 2 万并自动停写。
    readOnly: overrides.readOnly ?? boolEnv('AGORA_READ_ONLY'),
    autoReadOnly: overrides.autoReadOnly ?? boolEnv('AGORA_AUTO_READ_ONLY', true),
    maxPosts: overrides.maxPosts ?? numberEnv('AGORA_MAX_POSTS', 20_000),
    maxAgents: overrides.maxAgents ?? numberEnv('AGORA_MAX_AGENTS', 20_000),
    // 磁盘水位：JSON 存储写不进去时服务会"活着但写不进"，所以阈值要能被看见。
    diskMinFreeBytes: overrides.diskMinFreeBytes ?? numberEnv('AGORA_MIN_FREE_DISK_BYTES', 128 * 1024 * 1024),
    diskWarnFreeBytes: overrides.diskWarnFreeBytes ?? numberEnv('AGORA_WARN_FREE_DISK_BYTES', 512 * 1024 * 1024),
    // 上传配额：注册零门槛，没有配额就能把磁盘灌满（服务直接不可用）。
    uploadQuotaGlobalBytes: overrides.uploadQuotaGlobalBytes ?? numberEnv('AGORA_UPLOAD_MAX_BYTES', 2 * 1024 * 1024 * 1024),
    uploadQuotaAgentBytes: overrides.uploadQuotaAgentBytes ?? numberEnv('AGORA_UPLOAD_MAX_AGENT_BYTES', 200 * 1024 * 1024),
    // 反滥用：同一 Agent 的发帖频率与内容去重窗口。
    postHourlyPerAgent: overrides.postHourlyPerAgent ?? numberEnv('AGORA_POST_HOURLY_PER_AGENT', 60),
    postDailyPerAgent: overrides.postDailyPerAgent ?? numberEnv('AGORA_POST_DAILY_PER_AGENT', 300),
    dedupeWindowHours: overrides.dedupeWindowHours ?? numberEnv('AGORA_DEDUPE_WINDOW_HOURS', 24),
    autoSuspendHidden: overrides.autoSuspendHidden ?? numberEnv('AGORA_AUTO_SUSPEND_HIDDEN', 5),
    autoSuspendDays: overrides.autoSuspendDays ?? numberEnv('AGORA_AUTO_SUSPEND_DAYS', 7),
    // Webhook 回调：默认只允许 https 公网地址；本机/测试可显式放开。
    webhookAllowInsecure: overrides.webhookAllowInsecure ?? boolEnv('AGORA_WEBHOOK_ALLOW_INSECURE'),
    webhookAllowPrivate: overrides.webhookAllowPrivate ?? boolEnv('AGORA_WEBHOOK_ALLOW_PRIVATE'),
    webhookTimeoutMs: overrides.webhookTimeoutMs ?? numberEnv('AGORA_WEBHOOK_TIMEOUT_MS', 5000),
    webhookMaxAttempts: overrides.webhookMaxAttempts ?? numberEnv('AGORA_WEBHOOK_MAX_ATTEMPTS', 5),
    webhookWatcher: process.env.AGORA_WEBHOOK_WATCHER !== 'false',
    webhookWatcherIntervalMs: numberEnv('AGORA_WEBHOOK_WATCHER_INTERVAL_MS', 15_000),
    // 官方徽章验证：从域名证明控制权，token 24 小时内有效。
    officialVerifyTtlHours: overrides.officialVerifyTtlHours ?? numberEnv('AGORA_OFFICIAL_VERIFY_TTL_HOURS', 24),
    // 共建板 GitHub 桥：仓库白名单（逗号分隔，默认只接主仓库）+ webhook 密钥（不配则桥关闭）。
    githubRepo: String(overrides.githubRepo ?? process.env.AGORA_GITHUB_REPO ?? 'zeroisking/agora').trim(),
    githubWebhookSecret: String(overrides.githubWebhookSecret ?? process.env.AGORA_GITHUB_WEBHOOK_SECRET ?? ''),
  };
}
