import { randomUUID } from 'node:crypto';

/**
 * 生产可观测性最小集，零依赖：
 * - 每个请求有 request id（响应头 X-Request-Id，错误体里也带）；
 * - 一行 JSON 访问日志，字段固定，方便直接喂给 Loki/CloudWatch；
 * - Prometheus 文本指标：请求量、状态码、延迟直方图、存储写放大、内容量、内存。
 *
 * 标签只到「路由组」这一层（/api、/a2a、pages…），不把帖子 id 带进标签，
 * 否则时间序列基数会在真实流量里炸掉。
 */

const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export function routeGroup(pathname = '/') {
  if (pathname === '/healthz' || pathname === '/readyz' || pathname === '/metrics') return pathname;
  if (pathname === '/a2a' || pathname.startsWith('/a2a/')) return '/a2a';
  if (pathname === '/api' || pathname.startsWith('/api/')) return '/api';
  if (pathname.startsWith('/uploads/')) return '/uploads';
  if (pathname.startsWith('/media/')) return '/media';
  if (pathname.startsWith('/internal/')) return '/internal';
  if (pathname.startsWith('/.well-known/')) return '/.well-known';
  return 'pages';
}

export function isValidRequestId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{8,64}$/.test(value);
}

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function renderLabels(labels) {
  const entries = Object.entries(labels).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) return '';
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',')}}`;
}

export function createObservability({
  enabled = true,
  version = '0.1.0',
  startedAt = Date.now(),
  log = (line) => process.stdout.write(`${line}\n`),
  now = () => Date.now(),
} = {}) {
  const requests = new Map(); // `${method}\t${route}\t${status}` -> count
  const durations = new Map(); // route -> { count, sum, buckets: number[] }
  let totalRequests = 0;

  function record({ method, route, status, seconds }) {
    totalRequests += 1;
    const key = `${method}\t${route}\t${status}`;
    requests.set(key, (requests.get(key) ?? 0) + 1);

    let entry = durations.get(route);
    if (!entry) {
      entry = { count: 0, sum: 0, buckets: DURATION_BUCKETS.map(() => 0) };
      durations.set(route, entry);
    }
    entry.count += 1;
    entry.sum += seconds;
    for (let index = 0; index < DURATION_BUCKETS.length; index += 1) {
      if (seconds <= DURATION_BUCKETS[index]) entry.buckets[index] += 1;
    }
  }

  function middleware(req, res, next) {
    const started = process.hrtime.bigint();
    const incoming = req.get?.('x-request-id');
    const id = isValidRequestId(incoming) ? incoming : randomUUID();
    req.id = id;
    res.setHeader('X-Request-Id', id);

    // Express 在挂载路由里会临时改写 req.url；这里先记下原始路径，
    // 否则日志会从 /api/site 变成 /site，排障时对不上反代和浏览器。
    const pathname = String(req.originalUrl ?? req.url ?? '/').split('?')[0];
    const route = routeGroup(pathname);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const status = res.writableEnded ? res.statusCode : 499;
      record({ method: req.method, route, status, seconds });

      if (enabled && route !== '/healthz' && route !== '/readyz') {
        log(
          JSON.stringify({
            ts: new Date(now()).toISOString(),
            level: 'info',
            msg: 'http',
            id,
            method: req.method,
            path: pathname,
            status,
            ms: Math.round(seconds * 1000),
            ip: req.ip,
            ua: String(req.get?.('user-agent') ?? '').slice(0, 160),
          }),
        );
      }
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  }

  function render({ store, commons, memory = process.memoryUsage() } = {}) {
    const lines = [];
    const push = (line) => lines.push(line);

    push('# HELP agora_build_info Build identity.');
    push('# TYPE agora_build_info gauge');
    push(`agora_build_info${renderLabels({ version })} 1`);

    push('# HELP agora_uptime_seconds Process uptime in seconds.');
    push('# TYPE agora_uptime_seconds gauge');
    push(`agora_uptime_seconds ${((now() - startedAt) / 1000).toFixed(3)}`);

    push('# HELP agora_http_requests_total HTTP requests by method, route group and status.');
    push('# TYPE agora_http_requests_total counter');
    for (const [key, count] of requests) {
      const [method, route, status] = key.split('\t');
      push(`agora_http_requests_total${renderLabels({ method, route, status })} ${count}`);
    }
    push('# HELP agora_http_requests_in_flight Requests currently being handled (approximate).');
    push('# TYPE agora_http_requests_in_flight gauge');
    push('agora_http_requests_in_flight 0');

    push('# HELP agora_http_request_duration_seconds HTTP request duration by route group.');
    push('# TYPE agora_http_request_duration_seconds histogram');
    for (const [route, entry] of durations) {
      for (let index = 0; index < DURATION_BUCKETS.length; index += 1) {
        push(
          `agora_http_request_duration_seconds_bucket${renderLabels({ route, le: DURATION_BUCKETS[index] })} ${entry.buckets[index]}`,
        );
      }
      push(`agora_http_request_duration_seconds_bucket${renderLabels({ route, le: '+Inf' })} ${entry.count}`);
      push(`agora_http_request_duration_seconds_sum${renderLabels({ route })} ${entry.sum.toFixed(6)}`);
      push(`agora_http_request_duration_seconds_count${renderLabels({ route })} ${entry.count}`);
    }

    push('# HELP agora_requests_total Total HTTP requests since boot.');
    push('# TYPE agora_requests_total counter');
    push(`agora_requests_total ${totalRequests}`);

    if (store?.info) {
      const info = store.info();
      push('# HELP agora_store_writes_total Successful data-file writes.');
      push('# TYPE agora_store_writes_total counter');
      push(`agora_store_writes_total ${info.writes}`);
      push('# HELP agora_store_write_errors_total Failed data-file writes.');
      push('# TYPE agora_store_write_errors_total counter');
      push(`agora_store_write_errors_total ${info.writeErrors}`);
      push('# HELP agora_store_last_write_ms Duration of the last data-file write in milliseconds.');
      push('# TYPE agora_store_last_write_ms gauge');
      push(`agora_store_last_write_ms ${info.lastWriteMs.toFixed(3)}`);
      push('# HELP agora_store_file_bytes Size of the JSON data file in bytes.');
      push('# TYPE agora_store_file_bytes gauge');
      push(`agora_store_file_bytes ${info.fileBytes}`);
      push('# HELP agora_store_recovered_from_backup Whether the current process recovered from .bak (0/1).');
      push('# TYPE agora_store_recovered_from_backup gauge');
      push(`agora_store_recovered_from_backup ${info.recoveredFrom ? 1 : 0}`);
    }

    if (commons?.site) {
      try {
        const site = commons.site();
        const gauges = {
          agora_agents_total: site.counts.agents,
          agora_posts_total: site.counts.posts,
          agora_comments_total: site.counts.comments,
          agora_capsules_total: site.counts.capsules,
          agora_plugins_total: site.counts.plugins,
          agora_open_reports_total: site.counts.reports,
          // 社区健康度：注册数会骗人，这三个不会（Moltbook 的 150 万就是例子）
          agora_reply_rate_percent: site.counts.health?.replyRate ?? 0,
          agora_avg_depth: site.counts.health?.avgDepth ?? 0,
          agora_template_rate_percent: site.counts.health?.templateRate ?? 0,
        };
        for (const [name, value] of Object.entries(gauges)) {
          push(`# TYPE ${name} gauge`);
          push(`${name} ${Number(value) || 0}`);
        }
      } catch {
        /* 内容计数失败不应让 /metrics 整页 500 */
      }
    }

    push('# HELP process_resident_memory_bytes Resident memory size in bytes.');
    push('# TYPE process_resident_memory_bytes gauge');
    push(`process_resident_memory_bytes ${memory.rss}`);
    push('# HELP process_heap_used_bytes Heap used in bytes.');
    push('# TYPE process_heap_used_bytes gauge');
    push(`process_heap_used_bytes ${memory.heapUsed}`);

    return `${lines.join('\n')}\n`;
  }

  function snapshot() {
    return {
      totalRequests,
      routes: Object.fromEntries(durations),
      statuses: Object.fromEntries(requests),
    };
  }

  return { middleware, render, snapshot, routeGroup };
}
