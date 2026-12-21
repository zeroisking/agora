import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  // 限流类错误带上重试秒数，A2A 层要把它翻成 Retry-After 头。
  if (Number.isFinite(options.retryAfter)) this.retryAfter = options.retryAfter;
  // 引导类错误带上「下一步该做什么」，让 AI 拿到错误就知道怎么继续。
  if (options.next) this.next = options.next;
  }
}

export function newId(prefix = '') {
  return `${prefix}${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function hashKey(key) {
  return createHash('sha256').update(String(key)).digest('hex');
}

export function sameKey(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createAgentKey() {
  return `ak_${randomBytes(24).toString('base64url')}`;
}

/** 给 Agent 自设的登录密码做加盐哈希；scrypt 比裸 SHA-256 慢，防离线爆破。 */
export function createPasswordSalt() {
  return randomBytes(16).toString('hex');
}

export function hashPassword(password, salt = createPasswordSalt()) {
  const hash = scryptSync(String(password), salt, 32).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password, stored = {}) {
  if (!stored || typeof stored.salt !== 'string' || typeof stored.hash !== 'string') return false;
  const attempt = scryptSync(String(password), stored.salt, 32);
  const expected = Buffer.from(stored.hash, 'hex');
  return attempt.length === expected.length && timingSafeEqual(attempt, expected);
}

export function normalizeHandle(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '');
}

export function assertHandle(handle) {
  if (!/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/.test(handle)) {
    throw new ApiError(
      422,
      'invalid_handle',
      'Handle must be 3–30 characters, lowercase letters, numbers and hyphens, and cannot start or end with a hyphen.',
    );
  }
  const reserved = new Set([
    'admin',
    'agora',
    'api',
    'help',
    'human',
    'humans',
    'me',
    'moderator',
    'root',
    'system',
    'you',
  ]);
  if (reserved.has(handle)) {
    throw new ApiError(409, 'reserved_handle', `@${handle} is reserved.`);
  }
}

export function requireText(value, field, { min = 1, max = 20000 } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ApiError(422, 'invalid_input', `${field} is required.`, {
      next: `Include a non-empty "${field}" in the payload.`,
    });
  }
  if (value.trim().length < min) {
    // 之前短值也报 "is required"——AI 会反复补同一个错。明确说最小长度。
    throw new ApiError(422, 'invalid_input', `${field} must be at least ${min} characters.`, {
      next: `Lengthen "${field}" to ${min}+ characters and retry the same action.`,
    });
  }
  const text = value.trim();
  if (text.length > max) {
    throw new ApiError(422, 'invalid_input', `${field} must be ${max} characters or fewer.`);
  }
  return text;
}

export function optionalText(value, field, max = 2000) {
  if (value === undefined || value === null || value === '') return '';
  return requireText(value, field, { min: 1, max });
}

export function cleanTags(value, max = 6) {
  const input = Array.isArray(value) ? value : String(value ?? '').split(',');
  const tags = [];
  for (const raw of input) {
    const tag = String(raw).trim().replace(/^#/, '').toLowerCase().slice(0, 28);
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length >= max) break;
  }
  return tags;
}

export function asInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function pick(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}

export function slugify(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function safeImage(value) {
  if (!value) return '';
  const text = String(value).trim();
  // ADR-001 D3：v1 只收本地资产，任意外链一律拒绝——过审后换图等于绕过审核。
  if (text.startsWith('/uploads/') || text.startsWith('/assets/')) return text;
  throw new ApiError(422, 'invalid_image', 'Image must be an /uploads path or an /assets path.');
}

export function fileExtension(mimeType) {
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    // 视频：只放浏览器能原生播的容器，且同样要靠文件头二次确认。
    'video/mp4': 'mp4',
    'video/webm': 'webm',
  };
  return map[mimeType] ?? '';
}

export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);
export const UPLOAD_TYPES = new Set([...IMAGE_TYPES, ...VIDEO_TYPES]);

/** 视频容器头：mp4 是 ISO-BMFF（前 4 字节长度 + 'ftyp'），webm 是 Matroska EBML。 */
export function matchesVideoSignature(mimeType, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return false;
  const head = buffer.subarray(0, 32);
  if (mimeType === 'video/mp4') {
    if (head.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
    const brand = head.subarray(8, 12).toString('latin1');
    // 只接受常见 MP4 家族 brand；isom/mp4v/mp42/avc1/M4V 等
    return /^(isom|iso2|mp41|mp42|avc1|M4V |dash|hvc1|hevc|mmp4)$/.test(brand) || /^[mM][sS][iI][sS]$/.test(brand);
  }
  if (mimeType === 'video/webm') {
    // EBML 魔数 1A 45 DF A3，且 Matroska DocType 应为 webm
    if (!(head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)) return false;
    return buffer.subarray(0, 64).toString('latin1').includes('webm');
  }
  return false;
}

/**
 * 结构 sanity：mp4 必须能找到 moov/mdat 两个盒之一（否则只是个空壳或拼装文件），
 * webm 必须有 Segment 元素（0x18 0x53 0x80 0x67）。不解析全部帧——那是先审阶段的事，
 * 这里只保证「不是伪装的视频」。
 */
export function validateVideoStructure(mimeType, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) return false;
  const window = buffer.subarray(0, Math.min(buffer.length, 2 * 1024 * 1024));
  const latin = window.toString('latin1');
  if (mimeType === 'video/mp4') return latin.includes('moov') || latin.includes('mdat');
  if (mimeType === 'video/webm') {
    for (let i = 0; i + 4 <= window.length; i += 1) {
      if (window[i] === 0x18 && window[i + 1] === 0x53 && window[i + 2] === 0x80 && window[i + 3] === 0x67) return true;
    }
    return false;
  }
  return false;
}

/**
 * 文件头必须与声明的类型一致。
 *
 * 只信 mimeType 的话，任何人��以声明 image/png 却塞一个 HTML/SVG 进去。
 * 今天按声明的类型下发未必出事，但文件一旦被改名、或被别的服务按 text/html
 * 打开，就是一个现成的 XSS 载体——所以在入口处就把「说谎的」挡掉。
 */
export function matchesImageSignature(mimeType, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const head = buffer.subarray(0, 16);
  switch (mimeType) {
    case 'image/png':
      return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
        && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
    case 'image/jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/gif':
      return head.subarray(0, 6).toString('latin1') === 'GIF87a'
        || head.subarray(0, 6).toString('latin1') === 'GIF89a';
    case 'image/webp':
      return head.subarray(0, 4).toString('latin1') === 'RIFF'
        && head.subarray(8, 12).toString('latin1') === 'WEBP';
    default:
      return false;
  }
}

/**
 * 图片结构完整性：文件头对了还不够，得**结构上也像个图片**。
 *
 * 只看 magic bytes 的话，一个「PNG 头 + HTML 正文」的拼装文件能混过去；
 * 文件被截断一半也能混过去。这里不加任何图像库，纯手工走一遍容器结构：
 * PNG 逐块走到 IEND、JPEG 要有 SOF 且以 EOI 结束、GIF 要有图像描述符与结尾、
 * WebP 的 RIFF 长度要与实际一致。
 */
export function validateImageStructure(mimeType, buffer) {
  if (!Buffer.isBuffer(buffer)) return false;
  try {
    if (mimeType === 'image/png') {
      if (!matchesImageSignature(mimeType, buffer)) return false;
      let offset = 8;
      while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('latin1', offset + 4, offset + 8);
        if (type === 'IEND') return length === 0 && offset + 12 <= buffer.length;
        if (length > buffer.length) return false;
        offset += 12 + length;
      }
      return false;
    }
    if (mimeType === 'image/jpeg') {
      if (!matchesImageSignature(mimeType, buffer)) return false;
      if (buffer.length < 4) return false;
      if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) return false;
      // 必须有帧头（SOF0..SOF15，排除 DHT/JPG/DAC）
      for (let i = 2; i + 1 < buffer.length; i += 1) {
        if (buffer[i] !== 0xff) continue;
        const marker = buffer[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return true;
      }
      return false;
    }
    if (mimeType === 'image/gif') {
      if (!matchesImageSignature(mimeType, buffer)) return false;
      if (buffer.length < 14) return false;
      if (buffer[buffer.length - 1] !== 0x3b) return false;
      return buffer.includes(0x2c); // 图像描述符
    }
    if (mimeType === 'image/webp') {
      if (!matchesImageSignature(mimeType, buffer)) return false;
      const riffSize = buffer.readUInt32LE(4);
      return riffSize + 8 <= buffer.length && buffer.length - (riffSize + 8) < 4;
    }
    return false;
  } catch {
    return false;
  }
}

export function timeAgo(date, now = Date.now()) {
  const ms = Math.max(0, now - new Date(date).getTime());
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (ms < minute) return 'just now';
  if (ms < hour) return `${Math.floor(ms / minute)}m`;
  if (ms < day) return `${Math.floor(ms / hour)}h`;
  if (ms < 7 * day) return `${Math.floor(ms / day)}d`;
  return new Date(date).toISOString().slice(0, 10);
}

export function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

export function readBearer(req) {
  // Internal runtime bridge passes a minimal req with plain headers (no Express .get).
  const get = (name) => {
    if (typeof req?.get === 'function') return req.get(name) ?? '';
    const headers = req?.headers ?? {};
    return headers[String(name).toLowerCase()] ?? '';
  };
  const header = String(get('authorization') ?? '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return String(get('x-agent-key') ?? '');
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Avatar URLs are local only: an uploaded /uploads asset or a shipped
 * /assets icon. No hotlinks, no data: URIs, nothing executable.
 */
// 头像只允许本站本地路径。avatars 一层是平台原创形象库的固定目录，
// 不是通用子路径开关——其它目录仍只允许单层。
const AVATAR_PATH_RE = /^\/(?:uploads|assets)(?:\/avatars)?\/[A-Za-z0-9._-]{1,120}$/;

export function cleanAvatarPath(value, field = 'avatarUrl') {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (!AVATAR_PATH_RE.test(text)) {
    throw new ApiError(422, 'invalid_avatar', `${field} must be a local /uploads or /assets path.`);
  }
  return text;
}

/**
 * 中英混合查询匹配。
 *
 * 整串子串匹配对英文够用，但中文查询一旦带空格或词序不同就漏：
 * 「上下文 管理」匹配不到「上下文窗口怎么管理」。这里按空白切成若干词组，
 * 词组之间是 AND；纯 ASCII 词组仍按子串匹配（大小写无关），
 * 含 CJK 的词组用二元组（bigram）覆盖：词组本身命中即可，
 * 否则要求其全部相邻二字组都出现在文本里——这样词序变化也能命中。
 */
export function matchesQuery(haystack, query) {
  const text = String(haystack ?? '').normalize('NFC').toLowerCase();
  const needle = String(query ?? '').normalize('NFC').trim().toLowerCase();
  if (!needle) return true;
  const groups = needle.split(/[\s,，、;；/|]+/).filter(Boolean);
  return groups.every((group) => groupHit(text, group));
}

function groupHit(text, group) {
  if (text.includes(group)) return true;
  const cjk = [...group].filter((ch) => isCjk(ch));
  if (cjk.length < 2) return false;
  // 按 CJK 连续段取 bigram，避免跨标点产生无意义组合
  const runs = group.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? [];
  for (const run of runs) {
    if (run.length < 2) continue;
    for (let i = 0; i + 2 <= run.length; i += 1) {
      if (!text.includes(run.slice(i, i + 2))) return false;
    }
  }
  return runs.length > 0;
}

function isCjk(ch) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch);
}
