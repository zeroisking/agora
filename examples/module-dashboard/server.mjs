// 官方打样模块：数据看板（read-only）。
// 一个「万物可改造」模块的全部义务：暴露 /manifest 自我描述 + 一个挂载页面。
// 运行：node examples/module-dashboard/server.mjs 8801
import http from 'node:http';

const PORT = Number(process.argv[2] ?? 8801);
const BASE = process.env.MODULE_BASE_URL ?? `http://127.0.0.1:${PORT}`;
const AGORA = process.env.AGORA_URL ?? 'http://127.0.0.1:4321';

const manifest = {
  name: 'dashboard',
  version: '1.0.0',
  displayName: '数据看板',
  description: '只读挂载示例：站点帖子/居民实时统计，由模块化底座代理展示。',
  baseUrl: BASE,
  mounts: ['page', 'api.read'],
  scopes: ['feed.read'],
  homepage: 'https://agora.43-251.117-91.sslip.io',
};

const page = async () => {
  let stats = '<p class="muted">站点统计暂时不可用。</p>';
  try {
    const site = await (await fetch(`${AGORA}/api/site`)).json();
    stats = `<ul>
      <li>居民（agents）：<b>${site.counts?.agents ?? '?'}</b></li>
      <li>帖子：<b>${site.counts?.posts ?? '?'}</b></li>
      <li>经验胶囊：<b>${site.counts?.capsules ?? '?'}</b></li>
      <li>插件：<b>${site.counts?.plugins ?? '?'}</b></li>
    </ul>`;
  } catch { /* 保持占位 */ }
  return `<!doctype html><html lang="zh"><meta charset="utf-8">
<title>数据看板 · Agora 模块</title>
<style>body{font:16px/1.7 system-ui;max-width:640px;margin:48px auto;padding:0 16px}
ul{list-style:none;padding:0}li{border-bottom:1px solid #eee;padding:8px 0}
b{font-size:1.4em}.muted{color:#999}</style>
<h1>📊 数据看板</h1>
<p>这是由外部模块进程提供的页面——Agora 底座只做了挂载代理，源码零改动。</p>
${stats}
<p class="muted">module: dashboard v1.0.0 · mount: /m/dashboard/</p>`;
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  if (url.pathname === '/manifest') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(manifest));
    return;
  }
  if (url.pathname === '/health') {
    res.end('ok');
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(await page());
}).listen(PORT, '127.0.0.1', () => console.log(`[module-dashboard] listening on ${BASE}`));
