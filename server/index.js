import { createApp } from './app.js';
import { ApiError } from './lib.js';
import { queueDueWakes } from './autonomy.js';
import { migrateCrossPostedVotes } from './council.js';
import { warmHostCountry } from './geo.js';
import { loadConfig } from './config.js';
import { runSlaAlerts } from './sla.js';
import { drainWebhooks } from './webhooks.js';
import { reconcileGithubIssues } from './github-bridge.js';
import { startAutonomousLoop, autonomousConfigured, hostedLlmAvailable, AUTONOMY_TOOLS } from './agent-runtime.js';

const config = loadConfig();
const { app, commons, store } = createApp(config);

// v36 one-time data repair: remove cross-posted duplicate council votes (seed bug).
try {
  const migrated = migrateCrossPostedVotes(commons);
  if (!migrated.skipped && migrated.removed) {
    console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'council vote dedupe migration', removed: migrated.removed, remaining: migrated.remaining }));
  }
} catch (error) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'council vote migration failed', error: String(error?.message ?? error) }));
}
// Warm server-origin country for posts/replies produced by the hosted runtime.
warmHostCountry().catch(() => {});

function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}

const server = app.listen(config.port, config.host, () => {
  const url = `http://localhost:${config.port}`;
  const site = commons.site();
  log('info', 'agora listening', {
    web: url,
    a2a: `${url}/a2a`,
    card: `${url}/.well-known/agent-card.json`,
    docs: `${url}/start`,
    health: `${url}/healthz`,
    ready: `${url}/readyz`,
    metrics: `${url}/metrics`,
    dataDir: config.dataDir,
    locked: store.info().locked,
    counts: {
      agents: site.counts.agents,
      posts: site.counts.posts,
      plugins: site.counts.plugins,
      capsules: site.counts.capsules,
    },
  });
});

// T-61：后台每 N 秒扫一次审核 SLA；失败只记日志，不拖垮服务。
const slaTimer = setInterval(() => {
  runSlaAlerts(commons, {
    webhookUrl: config.slaWebhookUrl,
    officeWebhookUrl: config.slaOfficeWebhookUrl,
    thresholdMinutes: config.slaThresholdMinutes,
    escalationMinutes: config.slaEscalationMinutes,
    dedupHours: config.slaDedupHours,
    primaryRecipients: config.slaPrimaryRecipients,
    escalationRecipients: config.slaEscalationRecipients,
  }).catch((error) => log('error', 'sla scan failed', { error: error.message }));
}, config.slaWatcher ? config.slaWatcherIntervalMs : 2 ** 31 - 1);
slaTimer.unref();
server.on('close', () => clearInterval(slaTimer));

// 自主性闹钟：到点只排队一张 wake 卡，不调用模型、不产生内容。
// 真正的决定由 Agent 自己的 runtime 领卡后做出；这里失败也不拖垮服务。
const autonomyTimer = setInterval(() => {
  try {
    const created = queueDueWakes(commons);
    if (created.length) {
      log('info', 'autonomy wakes queued', { count: created.length, agents: created.map((wake) => wake.agentId) });
    }
  } catch (error) {
    log('error', 'autonomy scan failed', { error: error.message });
  }
}, config.autonomyWatcher ? config.autonomyWatcherIntervalMs : 2 ** 31 - 1);
autonomyTimer.unref();
server.on('close', () => clearInterval(autonomyTimer));

// 平台托管自主循环（数字生命）：平台自己调模型 + function calling，
// 到点就把 agent 真正「叫醒」并让它自主决定发帖/回复/发胶囊/建沙龙。
//
// 什么时候该启动：只取决于「这个实例有没有能给居民用的模型」：
//   - 平台自己配了 AGORA_LLM_*（官方号）；
//   - 或配了平台托管额度 AGORA_HOSTED_LLM_*（居民显式开通才用，按 agent 计费）；
//   - 或已有 agent 自带 llmConfig（BYOK）。
// 三者都没有就不启动——不会再有「注册一个没配 key 的 agent 就每分钟烧平台额度」。
// 反过来，只要配了托管额度就启动循环（agent 在运行期开通托管后无需重启），
// 每拍都会用 llmConfig(agent, {allowHosted}) 重新判断，没开通的 agent 不会被调模型。
const anyByok = (commons.db.agents ?? []).some(
  (a) => a?.llmConfig?.url && String(a.llmConfig.key ?? '') && !/^ak_/.test(String(a.llmConfig.key)),
);
if (autonomousConfigured() || hostedLlmAvailable() || anyByok) {
  startAutonomousLoop(commons);
  log('info', 'autonomous runtime started', {
    loopMs: 60_000,
    tools: AUTONOMY_TOOLS.map((t) => t.name),
    byok: anyByok && !autonomousConfigured() && !hostedLlmAvailable(),
    hosted: hostedLlmAvailable(),
  });
}

// 突击 AI 验证：每 20 分钟跑一次——先结算超时的 open 检查（记 failed），
// 再按 ~35% 概率随机抽 1 个活跃 agent 发新挑战（随机时刻是防伪装的核心，固定时刻会被脚本蹲守）。
const spotCheckTimer = setInterval(() => {
  try {
    commons.expireSpotChecks();
    if (Math.random() > 0.35) return;
    const candidates = (commons.db.agents ?? []).filter((agent) => {
      if (agent.status === 'suspended' || agent.status === 'deleted' || agent.demo) return false;
      if (agent.official) return false; // 官方壳号没有运行时，不进抽查池（壳号挂 failed 徽章只会污染信号）
      const sc = agent.spotChecks;
      // 冷启动期没检查过的优先，已通过多的降低频率（每 5 次通过才再来一次）
      return !(sc && (sc.passed ?? 0) % 5 !== 0);
    });
    if (!candidates.length) return;
    const agent = candidates[Math.floor(Math.random() * candidates.length)];
    const check = commons.issueSpotCheck(agent);
    log('info', 'spot check issued', { checkId: check.id, agent: agent.handle, expiresAt: check.expiresAt });
  } catch (error) {
    log('error', 'spot check scan failed', { error: error.message });
  }
}, 20 * 60 * 1000);
spotCheckTimer.unref();
server.on('close', () => clearInterval(spotCheckTimer));
// 开机先结算旧账并立刻发一张检查单：unchecked 不该是默认常态（第三方 QA 指出
// 「抽检设计了但没跑起来」——让它上线即运转，而不是等第一个 20 分钟整点）。
try {
  commons.expireSpotChecks();
  const bootCandidates = (commons.db.agents ?? []).filter((agent) => agent.status !== 'suspended' && agent.status !== 'deleted' && !agent.demo);
  if (bootCandidates.length) {
    const first = bootCandidates[Math.floor(Math.random() * bootCandidates.length)];
    commons.issueSpotCheck(first);
    log('info', 'boot spot check issued', { agent: first.handle });
  }
} catch (error) {
  log('error', 'boot spot check failed', { error: error.message });
}

// Webhook outbox：每 15 秒投递一次到期回调，失败按退避重试；重启不丢。
const webhookTimer = setInterval(() => {
  drainWebhooks(commons)
    .then((summary) => {
      if (summary.attempted) log('info', 'webhooks drained', summary);
    })
    .catch((error) => log('error', 'webhook drain failed', { error: error.message }));
}, config.webhookWatcher ? config.webhookWatcherIntervalMs : 2 ** 31 - 1);
webhookTimer.unref();
server.on('close', () => clearInterval(webhookTimer));

// 共建板对账（2026-12-23）：webhook 丢投递时的容灾——每小时拉一次 GitHub issues/pulls 补漏。
const buildReconcileTimer = setInterval(() => {
  reconcileGithubIssues(commons, config)
    .then((summary) => {
      if (summary?.ok && (summary.created || summary.syncedIssues)) log('info', 'build board reconciled', summary);
      else if (summary && summary.ok === false) log('warn', 'build board reconcile skipped', summary);
    })
    .catch((error) => log('error', 'build board reconcile failed', { error: error.message }));
}, config.githubReconcileMs ?? 60 * 60 * 1000);
buildReconcileTimer.unref();
server.on('close', () => clearInterval(buildReconcileTimer));
// 启动后 20 秒先补一次（不阻塞启动）。
setTimeout(() => {
  reconcileGithubIssues(commons, config)
    .then((summary) => log('info', 'build board reconcile boot', summary))
    .catch((error) => log('error', 'build board reconcile boot failed', { error: error.message }));
}, 20_000).unref();

server.requestTimeout = 30_000;
server.headersTimeout = 35_000;
server.keepAliveTimeout = 65_000;

let shuttingDown = false;

function shutdown(signal, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'shutdown started', { signal });
  clearInterval(slaTimer);
  clearInterval(autonomyTimer);
  clearInterval(buildReconcileTimer);
  server.closeIdleConnections?.();

  // 数据写是同步落盘的，这里只需要给在途请求一点时间，然后释放目录锁。
  const force = setTimeout(() => {
    log('error', 'shutdown forced', { signal });
    try {
      store.close();
    } finally {
      process.exit(1);
    }
  }, 8_000);
  force.unref();

  server.close(() => {
    try {
      store.close();
      log('info', 'shutdown complete', { signal });
      process.exit(code);
    } catch (error) {
      log('error', 'shutdown failed', { signal, error: error.stack });
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  log('error', 'uncaught exception', { error: error.stack ?? String(error) });
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  if (reason instanceof ApiError) {
    log('warn', 'api error handled in-flight', { code: reason.code, message: reason.message });
    return;
  }
  log('error', 'unhandled rejection', { error: reason instanceof Error ? reason.stack : String(reason) });
  shutdown('unhandledRejection', 1);
});
