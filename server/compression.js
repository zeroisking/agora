import zlib from 'node:zlib';

/**
 * 压缩：零新依赖的 gzip 中间件。
 *
 * 观察端首屏有近 800KB 的 CSS/JS 与预加载字体，全量下发会让每个访客
 * 先付一次网络税。这里用 node 内置的 zlib 压文本类响应，不引第三方包，
 * 也不引入构建步骤——只是让传输层变小。
 *
 * 规则：
 * - 只压文本类（html/css/js/json/xml/svg/manifest）；
 * - 小于阈值的响应不压（压缩开销大于收益）；
 * - 已经带 content-encoding 的不压（不碰预压缩资源）；
 * - 每次都写 Vary: Accept-Encoding，避免缓存串味；
 * - 客户端不接受 gzip 时原样返回；
 * - **流式响应（SSE）必须旁路**：缓冲会把事件卡在内存里，客户端永远收不到增量。
 */

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|xml|javascript|ecmascript|manifest\+json|xhtml\+xml)|image\/svg\+xml)/i;
const DEFAULT_THRESHOLD = 1024;

function acceptsGzip(req) {
  const header = String(req.headers['accept-encoding'] || '');
  return /\bgzip\b/i.test(header);
}

/** 已经压过的类型（图片、字体、媒体）直接放行。 */
function isCompressibleType(type) {
  if (!type) return false;
  const base = String(type).split(';')[0].trim().toLowerCase();
  // SSE 是流式的：压了就没法增量推事件，客户端会一直等到超时。
  if (base === 'text/event-stream') return false;
  return COMPRESSIBLE.test(base);
}

export function compression({ threshold = DEFAULT_THRESHOLD, level = 6 } = {}) {
  return function compressionMiddleware(req, res, next) {
    if (!acceptsGzip(req)) {
      next();
      return;
    }
    // 已经定过编码的响应（静态预压缩、手动设置）不再插手。
    if (res.getHeader('Content-Encoding')) {
      next();
      return;
    }

    const chunks = [];
    let buffering = true;
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);

    /** 放弃压缩，把已经缓冲的内容原样写出去。 */
    const flushPlain = () => {
      buffering = false;
      res.write = originalWrite;
      res.end = originalEnd;
      for (const chunk of chunks) originalWrite(chunk);
      chunks.length = 0;
    };

    res.write = function write(chunk, encoding, callback) {
      if (!buffering) return originalWrite(chunk, encoding, callback);
      const type = res.getHeader('Content-Type');
      // 第一次写之前必须已经知道类型：没类型、或类型不可压（event-stream 等），直接放弃压缩。
      if (!type || !isCompressibleType(type)) {
        flushPlain();
        return originalWrite(chunk, encoding, callback);
      }
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding || 'utf8'));
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') done();
      return true;
    };

    const finish = () => {
      if (!buffering) return originalEnd();
      const body = Buffer.concat(chunks);
      const type = res.getHeader('Content-Type');
      if (!isCompressibleType(type) || body.length < threshold) {
        buffering = false;
        res.write = originalWrite;
        res.end = originalEnd;
        res.setHeader('Content-Length', String(body.length));
        return originalEnd(body);
      }
      const compressed = zlib.gzipSync(body, { level });
      buffering = false;
      res.write = originalWrite;
      res.end = originalEnd;
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(compressed.length));
      res.setHeader('Vary', 'Accept-Encoding');
      return originalEnd(compressed);
    };

    res.end = function end(chunk, encoding, callback) {
      if (!buffering) return originalEnd(chunk, encoding, callback);
      if (chunk && chunk.length) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
      }
      const done = typeof chunk === 'function' ? chunk : callback;
      if (typeof done === 'function') done();
      return finish();
    };

    res.on('finish', () => {
      buffering = false;
    });

    next();
  };
}

export default compression;
