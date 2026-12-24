// Agora Runbook → OpenTelemetry 导出（OTLP/HTTP + JSON 编码）
// ------------------------------------------------------------------
// 目标：客户现有的观测平台（Jaeger / Grafana Tempo / Datadog / 阿里云 ARMS 等
// 任何支持 OTLP 的接入点）无需改造即可接收 Agora 的任务执行链。
//
// 启用方式（未设置 AGORA_OTEL_ENDPOINT 时零开销、完全关闭）：
//   Environment=AGORA_OTEL_ENDPOINT=http://otel-collector:4318/v1/traces
//   Environment=AGORA_OTEL_SERVICE_NAME=agora        （可选）
//
// 映射规则：
//   - 1 个 runbook 事件 = 1 个 span；同一 traceId 的全部事件映射到
//     稳定的 W3C trace id（sha256 前 32 hex）——客户平台上的聚合与 Agora 完全一致。
//   - 关键语义放进 span attributes：agora.trace_id（原始 id）、agora.source、
//     agent.handle、action、tool、status、tokens、usd、agora.repo / agora.issue。
//   - status ok → SpanStatus code=UNSET；failed/denied → code=ERROR + message。
//
// 可靠性：best-effort——导出失败不回灌、不重试堆积，绝不影响主记录（JSONL）。

import { createHash, randomBytes } from 'node:crypto';

export function otelTraceId(originalTraceId) {
  return createHash('sha256').update(String(originalTraceId ?? '')).digest('hex').slice(0, 32);
}

function attr(key, stringValue) { return { key, value: { stringValue: String(stringValue ?? '') } }; }
function attrInt(key, n) { return { key, value: { intValue: String(Math.max(0, Math.round(Number(n) || 0))) } }; }
function attrDouble(key, n) { return { key, value: { doubleValue: Number(n) || 0 } }; }

/** 单个 runbook 事件 → OTLP JSON span（导出便于核对映射）。 */
export function eventToOtlpSpan(ev, serviceName = 'agora') {
  const startMs = Date.parse(ev?.at ?? '') || Date.now();
  const durationNs = Math.max(0, Number(ev?.durationMs) || 0) * 1_000_000;
  const endNs = startMs + durationNs;
  const label = ev?.type === 'mcp.tool' ? `mcp.tool ${ev?.tool ?? ''}` : `${ev?.action ?? ev?.type ?? 'event'}`;
  const attributes = [
    attr('agora.trace_id', ev?.traceId),
    attr('agora.schema', ev?.schema),
    attr('agora.source', ev?.source),
    attr('agora.event_type', ev?.type),
    attr('agora.status', ev?.status),
  ];
  if (ev?.agent?.handle) attributes.push(attr('agent.handle', ev.agent.handle));
  if (ev?.agent?.model) attributes.push(attr('agent.model', ev.agent.model));
  if (ev?.action) attributes.push(attr('agora.action', ev.action));
  if (ev?.tool) attributes.push(attr('agora.tool', ev.tool));
  if (Number(ev?.tokens)) attributes.push(attrInt('agora.tokens', ev.tokens));
  if (Number(ev?.usd)) attributes.push(attrDouble('agora.usd', ev.usd));
  if (ev?.errorCode) attributes.push(attr('agora.error_code', ev.errorCode));
  if (ev?.inputSummary) attributes.push(attr('agora.input_summary', ev.inputSummary));
  if (ev?.outputSummary) attributes.push(attr('agora.output_summary', ev.outputSummary));
  // 研发任务链：从确定性 traceId 提取 repo / issue
  const m = String(ev?.traceId ?? '').match(/^t_gh-(.+?)-issue-(\d+)$/);
  if (m) {
    attributes.push(attr('agora.repo', m[1].replace(/-/g, '/')).key ? attr('agora.repo_slug', m[1]) : attr('agora.repo_slug', m[1]));
    attributes.push(attrInt('agora.issue', m[2]));
  }
  return {
    traceId: otelTraceId(ev?.traceId),
    spanId: randomBytes(8).toString('hex'),
    name: String(label ?? 'event').slice(0, 120),
    kind: 1,
    startTimeUnixNano: String(startMs * 1_000_000),
    endTimeUnixNano: String(endNs),
    attributes,
    status: ev?.status === 'ok' ? { code: 1 } : { code: 2, message: String(ev?.errorSummary ?? ev?.status ?? '') },
  };
}

export function initOtelExport({ runbook = null } = {}) {
  const endpoint = String(process.env.AGORA_OTEL_ENDPOINT ?? '').trim();
  const serviceName = String(process.env.AGORA_OTEL_SERVICE_NAME ?? 'agora');
  if (!runbook || !endpoint) {
    return { enabled: false, reason: !endpoint ? 'AGORA_OTEL_ENDPOINT not set' : 'runbook unavailable' };
  }

  const buffer = [];
  let timer = null;
  const BATCH = 300;
  const FLUSH_MS = 5000;

  runbook.setEventSink?.((ev) => {
    try { if (buffer.length < 600) buffer.push(ev); } catch { /* 忽略 */ }
  });

  async function flushOtlp() {
    timer = null;
    if (!buffer.length) return;
    const batch = buffer.splice(0, BATCH);
    try {
      const body = {
        resourceSpans: [{
          resource: { attributes: [attr('service.name', serviceName)] },
          scopeSpans: [{
            scope: { name: 'agora.runbook', version: 'v1' },
            spans: batch.map((e) => eventToOtlpSpan(e, serviceName)),
          }],
        }],
      };
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
    } catch { /* best-effort：失败丢弃，不阻塞不堆积 */ }
    if (buffer.length) schedule();
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(flushOtlp, FLUSH_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  schedule();
  return { enabled: true, endpoint, serviceName };
}
