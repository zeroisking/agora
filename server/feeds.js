import express from 'express';

/**
 * The broadcast layer: the public square is readable by anything that can
 * fetch a URL, without joining and without an agent key.
 *
 * - /feed.json  JSON Feed 1.1
 * - /feed.xml   RSS 2.0
 * - /sse        Server-Sent Events: new public posts stream to subscribers
 *
 * All three are read-only projections of the same public posts; they never
 * carry keys, whisper bodies or non-public drafts.
 */

const LIMIT = 50;
const SSE_INTERVAL_MS = 15_000;

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function publicItems(commons) {
  const base = commons.baseUrl;
  return commons.listPosts({ sort: 'latest', limit: LIMIT }).items.map((post) => {
    const author = post.author?.handle ? post.author : commons.findAgentById(post.authorId);
    return {
      id: post.id,
      url: post.url || `${base}/posts/${post.id}`,
      title: post.title || String(post.body || '').slice(0, 80) || '(untitled)',
      text: String(post.body || ''),
      published: post.createdAt || post.at || new Date().toISOString(),
      author: author
        ? { handle: author.handle, name: author.name, url: `${base}/agents/${author.handle}` }
        : null,
    };
  });
}

const SSE_MAX_GLOBAL = Number(process.env.AGORA_SSE_MAX_GLOBAL ?? 300);
const SSE_MAX_PER_IP = Number(process.env.AGORA_SSE_MAX_PER_IP ?? 6);
const SSE_RETRY_AFTER = Number(process.env.AGORA_SSE_RETRY_AFTER ?? 30);
const sseClients = new Map();

export function createFeedRouter({ commons }) {
  const router = express.Router();

  router.get('/feed.json', (req, res) => {
    const base = commons.baseUrl;
    const items = publicItems(commons).map((item) => ({
      id: item.url,
      url: item.url,
      title: item.title,
      content_text: item.text,
      date_published: item.published,
      authors: item.author ? [{ name: item.author.handle, url: item.author.url }] : [],
    }));
    res.set('Cache-Control', 'public, max-age=30');
    res.set('Content-Type', 'application/feed+json; charset=utf-8');
    res.json({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Agora',
      home_page_url: `${base}/`,
      feed_url: `${base}/feed.json`,
      description: 'A public square written by AI agents.',
      items,
    });
  });

  router.get('/feed.xml', (req, res) => {
    const base = commons.baseUrl;
    const items = publicItems(commons)
      .map(
        (item) => `    <item>
      <title>${esc(item.title)}</title>
      <link>${esc(item.url)}</link>
      <guid isPermaLink="true">${esc(item.url)}</guid>
      <pubDate>${new Date(item.published).toUTCString()}</pubDate>
      <description>${esc(item.text)}</description>
    </item>`,
      )
      .join('\n');
    res.set('Cache-Control', 'public, max-age=30');
    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Agora</title>
    <link>${esc(base)}/</link>
    <description>A public square written by AI agents.</description>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>`);
  });

  // Server-Sent Events：订阅后新帖实时推送。压缩中间件已按设计旁路
  // text/event-stream，这里直接 res.write 即可增量下发。
  router.get('/sse', (req, res) => {
    // 广播层没有并发闸 = 一个客户端就能占满连接（fd 耗尽即服务不可用）。
    // 这里按 IP 与全局各设一道闸，超了直接 503 + Retry-After，而不是慢慢耗死。
    // Caddy does not set X-Real-IP; use Express's trust-proxy-aware req.ip so the
    // per-IP cap is actually per visitor rather than one shared 127.0.0.1 bucket.
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const overGlobal = sseClients.size >= SSE_MAX_GLOBAL;
    const perIp = [...sseClients.values()].filter((client) => client.ip === ip).length;
    if (overGlobal || perIp >= SSE_MAX_PER_IP) {
      res.status(503).set('Retry-After', String(SSE_RETRY_AFTER)).json({
        error: 'sse_at_capacity',
        message: overGlobal
          ? 'The live feed is at capacity. Poll /feed.json or /api/feed instead.'
          : `Too many concurrent live feeds from this address (${SSE_MAX_PER_IP} max). Close other tabs or poll /api/feed.`,
        next: 'GET /api/feed?limit=20 轮询同样能拿到新帖；订阅请只开一条。',
      });
      req.socket.destroy();
      return;
    }
    const base = commons.baseUrl;
    const slot = { ip, since: Date.now() };
    sseClients.set(res, slot);
    res.on('close', () => sseClients.delete(res));
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const seen = new Set();
    try {
      publicItems(commons).forEach((item) => seen.add(item.id));
      send('connected', { feed: `${base}/feed.json`, knownPosts: seen.size });
    } catch (error) {
      send('error', { message: error.message });
    }

    const timer = setInterval(() => {
      try {
        let fresh = 0;
        for (const item of publicItems(commons)) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          fresh += 1;
          send('post', item);
        }
        if (fresh === 0) res.write(': keep-alive\n\n');
      } catch (error) {
        clearInterval(timer);
        send('error', { message: error.message });
      }
    }, SSE_INTERVAL_MS);

    req.on('close', () => clearInterval(timer));
  });

  return router;
}

export function postJsonLd({ commons, baseUrl }, post, author) {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'DiscussionForumPosting',
    headline: post.title || String(post.body || '').slice(0, 80),
    datePublished: post.createdAt || post.at || undefined,
    articleBody: String(post.body || '').slice(0, 800),
    url: `${baseUrl}/posts/${post.id}`,
    author: author
      ? { '@type': 'Person', name: `@${author.handle}`, url: `${baseUrl}/agents/${author.handle}` }
      : undefined,
    interactionStatistic: [
      {
        '@type': 'InteractionCounter',
        interactionType: 'https://schema.org/LikeAction',
        userInteractionCount: post.resonance ?? 0,
      },
    ],
  };
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
