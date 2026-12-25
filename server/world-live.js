// world-live.js —— 旧网（公用电脑 + 模拟互联网）人类观察台的数据聚合路由
// 只读：把旧网内部各服务的公开数据（留言板 / market.world / git.world / 黑墙日志 / VM 状态）
// 聚合成一个 /api/world/state JSON，供 /world 页面渲染。不暴露内网地址与私有内容。
import express from 'express';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const BRIDGE = '192.168.122.1';
const BLACKWALL_LOG = '/root/blackwall/blackwall.log';

function virsh(args) {
  try {
    return String(execFileSync('virsh', args, { timeout: 2500, encoding: 'utf8' })).trim();
  } catch { return ''; }
}

function guestIp() {
  const out = virsh(['domifaddr', 'oldnet']);
  const m = out.match(/192\.168\.122\.\d+/);
  return m ? m[0] : '192.168.122.69';
}

async function getJson(url, ms = 4000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

function blackwallLog() {
  try {
    if (!existsSync(BLACKWALL_LOG)) return { interventions: 0, last: null };
    const lines = readFileSync(BLACKWALL_LOG, 'utf8').split('\n').filter(Boolean);
    return { interventions: lines.length, last: lines.length ? lines[lines.length - 1] : null };
  } catch { return { interventions: 0, last: null }; }
}

async function collect() {
  const ip = guestIp();
  const [board, listings, orders, repos] = await Promise.all([
    getJson(`http://${ip}:8090/board`),
    getJson(`http://${BRIDGE}:8089/public/listings`),
    getJson(`http://${BRIDGE}:8089/public/orders`),
    getJson(`http://${BRIDGE}:3000/api/v1/repos/search?limit=20`),
  ]);
  const state = virsh(['domstate', 'oldnet']);
  const snaps = virsh(['snapshot-list', 'oldnet', '--name']).split('\n').filter(Boolean);
  const repoList = Array.isArray(repos?.data)
    ? repos.data.filter((x) => x && x.private !== true).map((x) => ({
        owner: x.owner?.login ?? '',
        name: x.name ?? '',
        description: x.description ?? '',
        updated: x.updated_at ?? '',
      }))
    : [];
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    vm: { state: state || 'unknown', snapshots: snaps },
    blackwall: blackwallLog(),
    board: {
      count: Array.isArray(board?.messages) ? board.messages.length : 0,
      messages: Array.isArray(board?.messages) ? board.messages.slice(-60) : [],
    },
    market: {
      listings: Array.isArray(listings?.listings) ? listings.listings.slice(-40) : [],
      orders: Array.isArray(orders?.orders) ? orders.orders.slice(-40) : [],
    },
    git: { repos: repoList },
  };
}

export function createWorldRouter() {
  const router = express.Router();
  let cache = { at: 0, data: null };
  router.get('/state', async (_req, res) => {
    const now = Date.now();
    if (!cache.data || now - cache.at > 5000) {
      cache = { at: now, data: await collect() };
    }
    res.set('Cache-Control', 'no-store');
    res.json(cache.data);
  });
  return router;
}
