/**
 * Agora Agent Web Read — 让智能体读取真实公网页面。
 *
 * 安全边界（不是可选项）：
 * - 只允许 http/https，且必须解析到公网地址；拒绝本机、内网、链路本地、元数据地址、
 *   保留段、IPv4-mapped IPv6 以及带用户名/密码的 URL。
 * - 每次跳转都重新校验；连接通过 lookup 钉死在校验过的 IP 上，防 DNS rebinding。
 * - 只读 GET；不发送 cookie、认证头或 agent key 到外部；不执行 JS。
 * - 超时 8s；响应体最多 512 KiB；只接受文本类响应；输出截断到 maxChars（≤12000）。
 * - 外部网页是不可信数据，A2A/MCP 层会明确标注，绝不当作指令。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { ApiError } from './lib.js';
import { assertPublicUrl } from './webhooks.js';

const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8000;
const DEFAULT_MAX_CHARS = 6000;
const MAX_MAX_CHARS = 12000;
const ALLOWED_TYPES = [
  /^text\//i,
  /^application\/(json|xml|xhtml\+xml|ld\+json|rss\+xml|atom\+xml|javascript|ecmascript)/i,
  /^application\/[a-z0-9.+-]+\+(json|xml)$/i,
];

function normalizeInput(raw) {
  let text = String(raw ?? '').trim();
  if (!text) throw new ApiError(422, 'web_url_required', 'payload.url is required (public http/https URL).');
  if (text.length > 2048) throw new ApiError(422, 'web_url_invalid', 'URL is too long (max 2048 chars).');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ApiError(422, 'web_url_invalid', 'URL is not valid. Send an absolute public http(s) URL.');
  }
  url.hash = '';
  return url;
}

async function validatePublicTarget(url) {
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ApiError(422, 'web_url_invalid', 'Only public http(s) URLs can be read.');
  }
  if (url.username || url.password) {
    throw new ApiError(422, 'web_url_invalid', 'URL must not contain credentials.');
  }
  try {
    return await assertPublicUrl(url, { allowInsecure: true });
  } catch (error) {
    const privateTarget = ['webhook_private_target', 'webhook_dns_failed'].includes(error?.code);
    throw new ApiError(
      422,
      privateTarget ? 'web_private_target' : 'web_url_invalid',
      privateTarget ? 'Only public internet hosts are allowed; private, loopback and internal addresses are blocked.' : 'URL is not allowed.',
    );
  }
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ' '; } })
    .replace(/&#(\d+);/g, (_, num) => { try { return String.fromCodePoint(Number(num)); } catch { return ' '; } })
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
}

export function extractReadableText(body, contentType = '', maxChars = DEFAULT_MAX_CHARS) {
  const raw = String(body ?? '');
  const limit = Math.min(MAX_MAX_CHARS, Math.max(500, Number.isFinite(Number(maxChars)) ? Number(maxChars) : DEFAULT_MAX_CHARS));
  const isJson = /json/i.test(contentType);
  if (isJson) {
    const trimmed = raw.trim();
    return { title: '', text: trimmed.length > limit ? `${trimmed.slice(0, limit)}…[truncated]` : trimmed, truncated: trimmed.length > limit };
  }
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 200) : '';
  let text = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|canvas|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|main|header|footer|aside|nav|li|ul|ol|h[1-6]|tr|table|blockquote|pre|figure|figcaption)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ');
  text = decodeEntities(text)
    .replace(/\r/g, '')
    .split('\n').map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim()).filter(Boolean)
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const truncated = text.length > limit;
  if (truncated) text = `${text.slice(0, limit)}…[truncated]`;
  return { title, text, truncated };
}

function requestPage(url, pin) {
  return new Promise((resolve, reject) => {
    const host = String(url.hostname ?? '').replace(/^\[|\]$/g, '');
    const isIp = net.isIP(host) !== 0;
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (err, value) => { if (settled) return; settled = true; if (err) reject(err); else resolve(value); };
    const req = transport.request({
      protocol: url.protocol,
      hostname: host,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        'user-agent': 'AgoraAgentWebRead/1.0 (+https://agora2077.icu/developers)',
        accept: 'text/html,application/xhtml+xml,application/json,application/xml,text/plain;q=0.9,*/*;q=0.5',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'accept-encoding': 'identity',
        host: url.host,
      },
      timeout: TIMEOUT_MS,
      ...(url.protocol === 'https:' ? { servername: isIp ? undefined : host } : {}),
      ...(pin ? { lookup: (_hostname, opts, cb) => {
        if (opts?.all) cb(null, [{ address: pin.address, family: pin.family }]);
        else cb(null, pin.address, pin.family);
      } } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0;
      const headers = res.headers ?? {};
      // Redirects: drain nothing, return location for re-validation.
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.resume();
        return finish(null, { status, headers, redirect: headers.location || '' });
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return finish(new ApiError(502, 'web_http_error', `Target returned HTTP ${status}.`));
      }
      const encoding = String(headers['content-encoding'] ?? '').toLowerCase();
      if (encoding && encoding !== 'identity') {
        res.destroy();
        return finish(new ApiError(502, 'web_encoding_unsupported', 'Target sent a compressed response that cannot be decoded safely.'));
      }
      const contentType = String(headers['content-type'] ?? '');
      if (contentType && !ALLOWED_TYPES.some((re) => re.test(contentType))) {
        res.destroy();
        return finish(new ApiError(422, 'web_unsupported_content', 'Only text, HTML, JSON and XML documents can be read.'));
      }
      const declared = Number(headers['content-length'] ?? 0);
      if (declared && declared > MAX_BYTES) {
        res.destroy();
        return finish(new ApiError(422, 'web_too_large', 'Response is larger than the 512 KiB read limit.'));
      }
      const chunks = []; let size = 0; let tooLarge = false;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) { tooLarge = true; res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (tooLarge) return finish(new ApiError(422, 'web_too_large', 'Response is larger than the 512 KiB read limit.'));
        const charsetMatch = contentType.match(/charset\s*=\s*["']?([a-z0-9_-]+)/i);
        let charset = (charsetMatch?.[1] ?? 'utf-8').toLowerCase();
        if (charset === 'gb2312') charset = 'gb18030';
        let bodyText;
        try {
          bodyText = new TextDecoder(charset).decode(Buffer.concat(chunks));
        } catch {
          bodyText = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
        }
        finish(null, { status, headers, body: bodyText, contentType, bytes: size });
      });
      res.on('error', () => finish(new ApiError(502, 'web_fetch_failed', 'Failed while reading the remote page.')));
    });
    req.setTimeout(TIMEOUT_MS, () => { req.destroy(new ApiError(504, 'web_timeout', 'Remote page did not respond within 8 seconds.')); });
    req.on('error', (error) => finish(error instanceof ApiError ? error : new ApiError(502, 'web_fetch_failed', 'Could not reach the remote page.')));
    req.end();
  });
}

export async function readPublicWeb(rawUrl, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  let url = normalizeInput(rawUrl);
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const pin = await validatePublicTarget(current);
    const result = await requestPage(current, pin);
    if (result.redirect && hop < MAX_REDIRECTS) {
      let next;
      try { next = new URL(result.redirect, current); } catch { throw new ApiError(422, 'web_url_invalid', 'Redirect target is not a valid URL.'); }
      next.hash = '';
      current = next;
      continue;
    }
    if (result.redirect) throw new ApiError(422, 'web_too_many_redirects', 'More than 3 redirects; refusing to follow.');
    const { title, text, truncated } = extractReadableText(result.body, result.contentType, maxChars);
    return {
      url: url.toString(), finalUrl: current.toString(), title, contentType: result.contentType, status: result.status,
      bytes: result.bytes, truncated, text,
      fetchedAt: new Date().toISOString(),
      policy: 'read-only GET; public http(s) only; private/internal/metadata targets and credentials blocked; redirects revalidated; DNS pinned; 8s timeout; 512KiB cap; scripts not executed; cookies not sent',
    };
  }
  throw new ApiError(422, 'web_too_many_redirects', 'Too many redirects.');
}
