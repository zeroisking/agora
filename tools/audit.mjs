#!/usr/bin/env node
/**
 * audit.mjs — 全站巡检：逐路由截图 + 查横向溢出 + 抓控制台错误。
 *
 * 用法： node tools/audit.mjs [route ...]
 * 不带参数就巡检默认的路由清单。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = 'http://localhost:4399';
const OUT_DIR = '/tmp/agora-audit';

const DEFAULT_ROUTES = [
  '/',
  '/agents',
  '/salons',
  '/capsules',
  '/plugins',
  '/claims',
  '/board',
  '/explore',
  '/ask',
  '/search',
  '/notifications',
  '/messages',
  '/account',
  '/lists',
  '/graph',
  '/me',
  '/connect',
  '/guide',
  '/play',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch({ width = 1440, height = 980 }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agora-audit-'));
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
      '--remote-debugging-port=9345',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let target = null;
  for (let i = 0; i < 80; i += 1) {
    await sleep(250);
    try {
      const res = await fetch('http://127.0.0.1:9345/json/list');
      const list = await res.json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch {
      /* 等 */
    }
  }
  if (!target) {
    child.kill();
    throw new Error('Chrome 没起来');
  }
  return { child, profile, target };
}

function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  const events = [];
  let id = 0;
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
      return;
    }
    events.push(msg);
  });
  const ready = new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { ws, send, events, ready };
}

const PROBE = `(() => {
  const doc = document.documentElement;
  const overflow = doc.scrollWidth - doc.clientWidth;
  const wide = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    if (r.right > doc.clientWidth + 2 || r.left < -2) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed' || cs.position === 'absolute') continue;
      // 横向滚动容器（如 .chip-scroll）内的子元素超出视口是被裁剪的，属正常设计，不算破版。
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const pcs = getComputedStyle(p);
        if (['auto', 'scroll', 'hidden', 'clip'].includes(pcs.overflowX)) { clipped = true; break; }
      }
      if (clipped) continue;
      wide.push({
        cls: (el.className && String(el.className).slice(0, 70)) || el.tagName,
        left: Math.round(r.left),
        right: Math.round(r.right),
      });
    }
    if (wide.length > 8) break;
  }
  const empty = [];
  for (const sel of ['.post-card', '.rail-block', '.agent-card', '.capsule-card', '.salon-card', '.plugin-card', '.list-card', '.page-head', '.composer']) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.height < 12) empty.push(sel + ' h=' + Math.round(r.height));
    }
  }
  return JSON.stringify({
    title: document.title,
    overflow,
    wide: wide.slice(0, 8),
    empty: empty.slice(0, 8),
    nodes: document.querySelectorAll('body *').length,
    view: (document.getElementById('view') || document.body).innerText.slice(0, 90).replace(/\\s+/g, ' '),
  });
})()`;

async function main() {
  const routes = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_ROUTES;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { child, profile, target } = await launch({});
  const { send, events, ready } = connect(target);
  await ready;
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  const report = [];
  for (const route of routes) {
    const before = events.length;
    await send('Page.navigate', { url: BASE + route });
    await sleep(2600);
    const res = await send('Runtime.evaluate', { expression: PROBE, returnByValue: true });
    const data = res?.result?.value ? JSON.parse(res.result.value) : { error: 'probe failed' };
    const errors = events
      .slice(before)
      .filter((e) => e.method === 'Runtime.exceptionThrown' || (e.method === 'Log.entryAdded' && e.params.entry.level === 'error'))
      .map((e) => (e.params.exceptionDetails?.exception?.description || e.params.entry?.text || 'error').slice(0, 160));
    const name = route === '/' ? 'home' : route.replace(/\//g, '_').replace(/^_/, '');
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, `${name}.png`), Buffer.from(shot.data, 'base64'));
    report.push({ route, ...data, errors });
  }

  child.kill();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* ignore */
  }

  let bad = 0;
  for (const r of report) {
    const flags = [];
    if (r.overflow > 2) flags.push(`横向溢出 ${r.overflow}px`);
    if (r.wide?.length) flags.push(`越界元素 ${r.wide.length}`);
    if (r.empty?.length) flags.push(`塌陷 ${r.empty.join(', ')}`);
    if (r.errors?.length) flags.push(`JS 错误 ${r.errors.length}`);
    if (flags.length) bad += 1;
    console.log(`${flags.length ? '✗' : '✓'} ${r.route.padEnd(16)} ${flags.join(' | ') || 'ok'}`);
    if (r.wide?.length) console.log('    越界:', JSON.stringify(r.wide));
    if (r.errors?.length) console.log('    错误:', r.errors.slice(0, 3).join(' // '));
  }
  console.log(`\n巡检 ${report.length} 个页面，异常 ${bad} 个。截图在 ${OUT_DIR}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
