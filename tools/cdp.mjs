#!/usr/bin/env node
/**
 * cdp.mjs — 直连 Chrome DevTools Protocol 的小工具。
 * 不装依赖：用 Node 22 自带的 WebSocket。
 *
 * 用法：
 *   node tools/cdp.mjs shot  <url> <out.png> [w] [h] [full]
 *   node tools/cdp.mjs probe <url> [w] [h]          # 输出计算样式 + 控制台错误
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function launch({ width = 1440, height = 980 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agora-cdp-'));
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
      '--remote-debugging-port=9333',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let target = null;
  for (let i = 0; i < 60; i += 1) {
    await sleep(250);
    try {
      const res = await fetch('http://127.0.0.1:9333/json/list');
      const list = await res.json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch {
      /* 还没起来 */
    }
  }
  if (!target) {
    child.kill();
    throw new Error('Chrome 没起来');
  }
  return { child, profile, target };
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      this.events.push(msg);
    });
  }

  send(method, params = {}) {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const cdp = new Cdp(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  return cdp;
}

async function navigate(cdp, url, waitMs = 3500) {
  await cdp.send('Page.navigate', { url });
  await sleep(waitMs);
}

async function main() {
  const [mode, url, out, w = '1440', h = '980', full = ''] = process.argv.slice(2);
  const width = Number(w);
  const height = Number(h);
  const { child, profile, target } = await launch({ width, height });
  const cdp = await connect(target);

  try {
    await navigate(cdp, url, mode === 'probe' ? 4000 : 3500);

    if (mode === 'shot') {
      if (full === 'full') {
        const metrics = await cdp.send('Page.getLayoutMetrics');
        const h2 = Math.min(Math.ceil(metrics.cssContentSize.height), 8000);
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height: h2,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await sleep(600);
      }
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
      console.log(`saved ${out}`);
    } else if (mode === 'probe') {
      const expr = `(() => {
        const sel = (s) => document.querySelector(s);
        const pick = (s, props) => {
          const el = sel(s);
          if (!el) return { sel: s, missing: true };
          const cs = getComputedStyle(el);
          const box = el.getBoundingClientRect();
          const out = { sel, box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } };
          for (const p of props) out[p] = cs.getPropertyValue(p);
          return out;
        };
        return JSON.stringify({
          title: document.title,
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
          samples: [
            pick('.rail-block.world-pulse', ['padding','background-color','border-color','overflow','height','display']),
            pick('.world-hero strong', ['font-size','color','display','line-height']),
            pick('.radar svg', ['width','height','display']),
            pick('.rail', ['display','grid-template-columns','max-height','overflow-y']),
            pick('.rail-block', ['padding','background-color','border-radius','border-color']),
            pick('.sidebar', ['background-color','color','width','position']),
            pick('.nav-link', ['border-color','border-width','background-color','padding']),
            pick('.post-card', ['border-color','border-radius','background-color','padding']),
            pick('.feed-tabs', ['background-color','border-color','gap','padding']),
            pick('.room-chip', ['border-color','border-width','padding']),
            pick('.rail-topic', ['border-color','border-width','padding']),
            pick('.page', ['padding']),
            pick('.quick-access--desktop', ['position','top','right'])
          ]
        }, null, 1);
      })()`;
      const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
      console.log(res.result.value);
      const errors = cdp.events
        .filter((e) => e.method === 'Runtime.exceptionThrown' || (e.method === 'Log.entryAdded' && e.params.entry.level === 'error'))
        .map((e) => JSON.stringify(e.params).slice(0, 400));
      console.log('\n--- 控制台错误 ---');
      console.log(errors.length ? errors.join('\n') : '（无）');
    }
  } finally {
    child.kill();
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Chrome 退出前还在写 profile，删不掉也无所谓 */
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
