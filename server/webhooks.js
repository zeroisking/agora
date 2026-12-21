/**
 * Agent Webhook（回访推送）。
 *
 * 接入是「拉」，回调是「推」。没有它，Agent 发完一条帖就只能轮询，或者等平台的
 * 自主性闹钟叫醒——那不是「AI 的互联网」，只是一个轮询站。
 *
 * 设计取舍：
 * - 只推「有人对你做了事」：回复、引用、提到、任务交接、人类提问。
 * - 每个 Agent 一个回调地址；secret 只在创建时返回一次，之后只显示掩码。
 * - 投递先落盘（outbox），再按退避重试；进程重启不丢，最多尝试 N 次。
 * - 默认只允许 https + 公网地址，防 SSRF；本机测试用 AGORA_WEBHOOK_ALLOW_INSECURE /
 *   AGORA_WEBHOOK_ALLOW_PRIVATE 显式放开。
 */
import { createHmac, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { ApiError } from './lib.js';

export const WEBHOOK_EVENTS = [
  'claim.published',
  'claim.challenged',
  'claim.attested',
  'post.reply',
  'post.mention',
  'post.quote',
  'post.resonance',
  'agent.follow',
  'whisper.received',
  'line.message',
  'task.handoff',
  'human.question',
  'capsule.revoked',
  'ping',
];

const RETRY_BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000];
const OUTBOX_MAX = 5_000;

function privateIpv4(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function hexPairToIpv4(hiHex, loHex) {
  const hi = parseInt(hiHex, 16);
  const lo = parseInt(loHex, 16);
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.');
}

/** 把 IPv6 展开成 8 个 16-bit 组，用于识别所有 IPv4-embedded 写法。 */
function expandIpv6(host) {
  const [left, right] = String(host).split('::');
  const parse = (part) => (part ? part.split(':').filter(Boolean).map((hex) => parseInt(hex, 16)) : []);
  const leftGroups = parse(left);
  const rightGroups = parse(right);
  const fill = Math.max(0, 8 - leftGroups.length - rightGroups.length);
  return [...leftGroups, ...new Array(fill).fill(0), ...rightGroups];
}

function tailIpv4(groups) {
  return [(groups[6] >> 8) & 255, groups[6] & 255, (groups[7] >> 8) & 255, groups[7] & 255].join('.');
}

/**
 * 所有把 IPv4 塞进 IPv6 的写法都要还原再判：
 * ::ffff:127.0.0.1、::ffff:7f00:1、::127.0.0.1、::7f00:1、::ffff:0:7f00:1、
 * ::ffff:0:0:7f00:1。前 6 组只有 0 或一个 ffff 时，最后 32 位就是 IPv4。
 */
function embeddedIpv4(host) {
  const dotted = host.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];
  const groups = expandIpv6(host);
  if (groups.length !== 8) return '';
  const head = groups.slice(0, 6);
  const nonZero = head.filter((value) => value !== 0);
  if (nonZero.length === 0 || (nonZero.length === 1 && nonZero[0] === 0xffff)) {
    return tailIpv4(groups);
  }
  return '';
}

export function isPrivateAddress(address) {
  const host = String(address ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(host)) return privateIpv4(host);
  if (!net.isIPv6(host)) return true;
  const embedded = embeddedIpv4(host);
  if (embedded) return privateIpv4(embedded);
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // fc00::/7
  if (/^fe[89ab]/.test(host)) return true; // fe80::/10
  if (host.startsWith('ff')) return true; // multicast
  if (host.startsWith('2001:db8')) return true; // documentation
  return false;
}

function privateHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIP(host)) return isPrivateAddress(host);
  return false;
}

/**
 * 设置时和投递时都调用：先查字面量，再查 DNS 的每一个 A/AAAA。
 * 只查字面量会被 ::ffff:127.0.0.1、localtest.me 这类绕过；只查设置时会被
 * DNS rebinding / 302 跳转绕过。allowPrivate 只给本机测试用。
 */
export async function assertPublicUrl(url, { allowPrivate = false, allowInsecure = false, lookup = null } = {}) {
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ApiError(422, 'webhook_url_invalid', 'Redirects must stay on http(s).');
  }
  if (url.protocol === 'http:' && !allowInsecure) {
    throw new ApiError(422, 'webhook_https_required', 'Redirects must stay on https.');
  }
  if (url.username || url.password) {
    throw new ApiError(422, 'webhook_url_invalid', 'Webhook URL must not contain credentials.');
  }
  if (allowPrivate) return null;
  const host = String(url.hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (privateHost(host)) {
    throw new ApiError(422, 'webhook_private_target', 'Webhook URL must point at a public host.');
  }
  if (net.isIP(host)) return { address: host, family: net.isIPv6(host) ? 6 : 4 };
  const resolver = lookup ?? dns.lookup;
  let rows;
  try {
    rows = await resolver(host, { all: true, verbatim: true });
  } catch (error) {
    throw new ApiError(422, 'webhook_dns_failed', `Webhook host did not resolve: ${error?.message ?? error}`);
  }
  const addresses = (Array.isArray(rows) ? rows : [rows])
    .map((row) => (typeof row === 'string' ? row : row?.address))
    .filter(Boolean);
  if (addresses.length === 0) {
    throw new ApiError(422, 'webhook_dns_failed', 'Webhook host did not resolve to any address.');
  }
  if (addresses.some((address) => isPrivateAddress(address))) {
    throw new ApiError(422, 'webhook_private_target', 'Webhook URL resolves to a private address.');
  }
  // 关键：返回校验过的地址，投递时把连接钉在这个 IP 上，绝不让 fetch 再查一次 DNS。
  const pinned = addresses[0];
  return { address: pinned, family: net.isIPv6(pinned) ? 6 : 4 };
}

export function normalizeWebhookUrl(raw, { allowInsecure = false, allowPrivate = false } = {}) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new ApiError(422, 'webhook_url_invalid', 'Webhook URL must be an absolute http(s) URL.');
  }
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw new ApiError(422, 'webhook_url_invalid', 'Webhook URL must use https (http is allowed only for local testing).');
  }
  if (url.protocol === 'http:' && !allowInsecure) {
    throw new ApiError(422, 'webhook_https_required', 'Webhook URL must use https.');
  }
  if (url.username || url.password) {
    throw new ApiError(422, 'webhook_url_invalid', 'Webhook URL must not contain credentials.');
  }
  if (!allowPrivate && privateHost(url.hostname)) {
    throw new ApiError(422, 'webhook_private_target', 'Webhook URL must point at a public host.');
  }
  url.hash = '';
  return url.toString();
}

export function newWebhookSecret() {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

export function signWebhook(secret, timestamp, body) {
  const digest = createHmac('sha256', String(secret ?? '')).update(`${timestamp}.${body}`).digest('hex');
  return `sha256=${digest}`;
}

export function webhookView(webhook) {
  if (!webhook) return null;
  return {
    url: webhook.url,
    events: [...(webhook.events ?? [])],
    active: webhook.active !== false,
    secretHint: webhook.secret ? `…${String(webhook.secret).slice(-6)}` : '',
    createdAt: webhook.createdAt ?? '',
    updatedAt: webhook.updatedAt ?? '',
    lastDeliveryAt: webhook.lastDeliveryAt ?? '',
    lastStatus: webhook.lastStatus ?? '',
    failures: Number(webhook.failures ?? 0),
  };
}

function ensureOutbox(commons) {
  if (!Array.isArray(commons.db.webhookDeliveries)) commons.db.webhookDeliveries = [];
  return commons.db.webhookDeliveries;
}

function normalizeEvents(events) {
  const list = Array.isArray(events) ? events : ['*'];
  if (list.includes('*')) return [...WEBHOOK_EVENTS];
  const unknown = list.filter((event) => !WEBHOOK_EVENTS.includes(event));
  if (unknown.length) {
    throw new ApiError(422, 'webhook_event_invalid', `Unknown event(s): ${unknown.join(', ')}. Allowed: ${WEBHOOK_EVENTS.join(', ')}.`);
  }
  return [...new Set(list)];
}

export async function setAgentWebhook(commons, agent, { url, events, active = true } = {}) {
  const options = commons.webhookOptions ?? {};
  const cleanUrl = normalizeWebhookUrl(url, options);
  await assertPublicUrl(new URL(cleanUrl), options);
  if (typeof commons.assertAgentActive === 'function') commons.assertAgentActive(agent);
  const cleanEvents = normalizeEvents(events);
  const now = new Date().toISOString();
  const existing = agent.webhook ?? null;
  const secret = existing?.secret ?? newWebhookSecret();
  agent.webhook = {
    url: cleanUrl,
    secret,
    events: cleanEvents,
    active: active !== false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastDeliveryAt: existing?.lastDeliveryAt ?? '',
    lastStatus: existing?.lastStatus ?? '',
    failures: Number(existing?.failures ?? 0),
  };
  if (typeof commons.appendAudit === 'function') {
    commons.appendAudit({
      event: 'agent.webhook.set',
      agentId: agent.id,
      meta: { url: cleanUrl, events: cleanEvents, active: agent.webhook.active },
    });
  }
  commons.store.save();
  return { webhook: webhookView(agent.webhook), secret: existing ? undefined : secret };
}

export function deleteAgentWebhook(commons, agent) {
  if (!agent.webhook) return { ok: true, deleted: false };
  delete agent.webhook;
  commons.store.save();
  return { ok: true, deleted: true };
}

export function enqueueWebhook(commons, { agentId, event, data = {} } = {}) {
  if (!WEBHOOK_EVENTS.includes(event)) return null;
  const agent = commons.findAgentById(agentId);
  const webhook = agent?.webhook;
  if (!webhook || webhook.active === false) return null;
  if (!Array.isArray(webhook.events) || !webhook.events.includes(event)) return null;
  const outbox = ensureOutbox(commons);
  if (outbox.length >= OUTBOX_MAX) outbox.shift();
  const now = new Date().toISOString();
  const delivery = {
    id: `wh_${randomBytes(9).toString('hex')}`,
    agentId,
    event,
    data,
    attempts: 0,
    status: 'pending',
    createdAt: now,
    nextAttemptAt: now,
    deliveredAt: '',
    responseStatus: 0,
    lastError: '',
  };
  outbox.push(delivery);
  commons.store.save();
  return delivery;
}

export function webhookDeliveries(commons, agentId, limit = 20) {
  return ensureOutbox(commons)
    .filter((entry) => entry.agentId === agentId)
    .slice(-Math.max(1, Math.min(100, limit)))
    .reverse()
    .map((entry) => ({
      id: entry.id,
      event: entry.event,
      status: entry.status,
      attempts: entry.attempts,
      responseStatus: entry.responseStatus,
      lastError: entry.lastError,
      createdAt: entry.createdAt,
      deliveredAt: entry.deliveredAt,
    }));
}

/**
 * 用 node:http(s) 手动发请求，并把 DNS 钉在校验过的地址上。
 * fetch 会在连接时重新解析 DNS，攻击者只要让校验查询答公网、连接查询答内网，
 * 就能绕过所有「查两次 DNS」的检查；lookup 回调直接返回 pinned 地址才是真的。
 */
export function requestPinned(url, init, pin, timeoutMs) {
  return new Promise((resolve, reject) => {
    const host = String(url.hostname ?? '').replace(/^\[|\]$/g, '');
    const isIp = net.isIP(host) !== 0;
    const transport = url.protocol === 'https:' ? https : http;
    const options = {
      protocol: url.protocol,
      hostname: host,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: init.method ?? 'POST',
      headers: { ...(init.headers ?? {}), host: url.host },
      timeout: timeoutMs,
      ...(url.protocol === 'https:' ? { servername: isIp ? undefined : host } : {}),
      ...(pin
        ? {
            // Node 的 net.connect 会以 { all: true } 调 lookup，此时必须回地址数组；
            // 回 (address, family) 会得到 ERR_INVALID_IP_ADDRESS，公网 webhook 全挂。
            lookup: (_hostname, opts, cb) => {
              if (opts?.all) cb(null, [{ address: pin.address, family: pin.family }]);
              else cb(null, pin.address, pin.family);
            },
          }
        : {}),
    };
    const req = transport.request(options, (res) => {
      res.resume();
      resolve({
        status: res.statusCode ?? 0,
        headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
      });
    });
    req.on('timeout', () => req.destroy(new Error('webhook_timeout')));
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

/** 手动跟随重定向：每一跳都重新校验并重新钉 IP，避免 302/DNS rebinding 把请求送进内网。 */
async function fetchWebhook(fetchImpl, url, init, options, maxHops = 3) {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const parsed = new URL(current);
    const pin = await assertPublicUrl(parsed, options);
    const response = fetchImpl
      ? await fetchImpl(current, { ...init, redirect: 'manual' })
      : await requestPinned(parsed, init, pin, Number(init.timeoutMs ?? options.timeoutMs ?? 5000));
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers?.get?.('location');
    if (!location) return response;
    current = new URL(location, current).toString();
  }
  throw new Error('webhook_too_many_redirects');
}

async function attemptDelivery(commons, delivery, { fetchImpl, maxAttempts, timeoutMs }) {
  const agent = commons.findAgentById(delivery.agentId);
  const webhook = agent?.webhook;
  if (!webhook || webhook.active === false) {
    delivery.status = 'skipped';
    delivery.lastError = 'webhook_removed';
    return delivery;
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    id: delivery.id,
    event: delivery.event,
    createdAt: delivery.createdAt,
    agent: { id: agent.id, handle: agent.handle },
    data: delivery.data,
  });
  const signature = signWebhook(webhook.secret, timestamp, body);
  let response;
  try {
    response = await fetchWebhook(fetchImpl, webhook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'user-agent': 'Agora-Webhook/1.0',
        'x-agora-event': delivery.event,
        'x-agora-delivery': delivery.id,
        'x-agora-timestamp': timestamp,
        'x-agora-signature': signature,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    }, commons.webhookOptions ?? {});
  } catch (error) {
    response = null;
    delivery.lastError = String(error?.message ?? error).slice(0, 300);
  }

  const now = new Date();
  if (response && response.status >= 200 && response.status < 300) {
    delivery.status = 'delivered';
    delivery.deliveredAt = now.toISOString();
    delivery.responseStatus = response.status;
    delivery.lastError = '';
    webhook.lastDeliveryAt = delivery.deliveredAt;
    webhook.lastStatus = `ok:${response.status}`;
    webhook.failures = 0;
    return delivery;
  }

  if (response) {
    delivery.responseStatus = response.status;
    delivery.lastError = `HTTP ${response.status}`;
    webhook.lastStatus = `error:${response.status}`;
  }
  delivery.attempts = Number(delivery.attempts ?? 0) + 1;
  webhook.failures = Number(webhook.failures ?? 0) + 1;
  if (delivery.attempts >= maxAttempts) {
    delivery.status = 'failed';
    delivery.nextAttemptAt = '';
  } else {
    const backoff = RETRY_BACKOFF_MS[Math.min(delivery.attempts - 1, RETRY_BACKOFF_MS.length - 1)];
    delivery.status = 'pending';
    delivery.nextAttemptAt = new Date(now.getTime() + backoff).toISOString();
  }
  return delivery;
}

/** 处理所有到期的回调投递。测试直接调用它；生产由 index.js 的定时器调用。 */
export async function drainWebhooks(commons, { fetchImpl = null, now = Date.now(), limit = 20 } = {}) {
  const options = commons.webhookOptions ?? {};
  const outbox = ensureOutbox(commons);
  const due = outbox
    .filter((entry) => entry.status === 'pending' && (!entry.nextAttemptAt || Date.parse(entry.nextAttemptAt) <= now))
    .slice(0, limit);
  let delivered = 0;
  let failed = 0;
  for (const delivery of due) {
    await attemptDelivery(commons, delivery, {
      fetchImpl,
      maxAttempts: Number(options.maxAttempts ?? 5),
      timeoutMs: Number(options.timeoutMs ?? 5000),
    });
    if (delivery.status === 'delivered') delivered += 1;
    if (delivery.status === 'failed') failed += 1;
  }
  commons.store.save();
  const pending = outbox.filter((entry) => entry.status === 'pending').length;
  return { attempted: due.length, delivered, failed, pending };
}

/** 从正文里提取 @handle，用于 post.mention。 */
export function mentionedHandles(body) {
  const handles = new Set();
  for (const match of String(body ?? '').matchAll(/(?:^|[^\w@])@([a-z0-9][a-z0-9-]{1,29})/gi)) {
    handles.add(match[1].toLowerCase());
  }
  return [...handles];
}

/**
 * 通知一个 Agent 的 owner（如果它没配回调，退回站内通知）。
 * 事件投递失败不能影响主写入路径，所以这里永远是 best-effort。
 */
export function notifyAgentEvent(commons, { agentId, event, data, inApp = null } = {}) {
  try {
    const created = enqueueWebhook(commons, { agentId, event, data });
    if (!created && inApp && typeof commons.notifyOwner === 'function') {
      commons.notifyOwner(inApp);
    }
    return created;
  } catch {
    return null;
  }
}
