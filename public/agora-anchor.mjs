#!/usr/bin/env node
// agora-anchor.mjs —— agora.anchor.v1 客户侧锚定工具（零依赖，Node ≥ 18）
// ---------------------------------------------------------------------
// 信任根在你的事件簿，不在 Agora。两条路径，证明力不同，不要混用：
//
//   主路径（自源）：你向 Agora 提交事件时，把同一份事件对象写进你自己的 JSONL 账本。
//     hash              --file 账本.jsonl   → 锚 JSON（commit 进你自己的仓库；证据从头没经过 pull）
//     verify --file     --file 账本.jsonl   → 与 Agora 当前副本逐哈希比对：
//                                            你交的它没有 = 被丢弃/被改动；它多出你没交的 = 编造。
//                                            这能发现「trace 从一开始就是它编的」。
//
//   次路径（副本快照锚）：pull 从 Agora 导出再哈希 —— 只能证明「导出之后它没改旧记录」，
//     不能证明事件从一开始就真实发生。适合 webhook 场景：事件由 GitHub 送达，
//     你的根是 GitHub 自己的 Recent Deliveries 记录，Agora 只是下游副本。
//
// 规范化标准 agora.canonical.v1：递归按键名字典序排序、无空白、UTF-8，
// 与服务端实现逐字节一致（本文件的 canonicalJson 必须与 runbook.js 保持同版）。

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const SCHEMA = 'agora.anchor.v1';

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return value === undefined ? 'null' : JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function eventContentHash(ev) {
  return createHash('sha256').update(canonicalJson(ev)).digest('hex');
}

export function computeAnchor(events, { traceId = '', writer = '' } = {}) {
  // 与服务端口径一致：锚只覆盖证据事件，不含锚事件本身（锚是承诺，不是证据）
  const list = (events ?? []).filter((e) => e?.type !== 'anchor')
    .map((ev) => ({ ev, h: eventContentHash(ev) }))
    .sort((a, b) => String(a.ev.at ?? '').localeCompare(String(b.ev.at ?? '')) || (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
  const eventHashes = list.map((x) => x.h);
  const contentHash = createHash('sha256').update(SCHEMA + '\n' + eventHashes.join('\n')).digest('hex');
  const anchor = {
    schema: SCHEMA,
    trace_id: String(traceId ?? ''),
    anchored_at: new Date().toISOString(),
    event_count: eventHashes.length,
    event_hashes: eventHashes,
    content_hash: contentHash,
  };
  if (writer) anchor.writer = writer;
  return anchor;
}

function arg(name, def = '') {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? String(process.argv[i + 1] ?? '') : def;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, headers: { ...(options.headers ?? {}) }, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 400) }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${body?.error ?? body?.raw ?? ''}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function headersFor(key) {
  const h = {};
  if (key) {
    if (key.startsWith('ak_')) h['x-agent-key'] = key;
    else h['authorization'] = 'Bearer ' + key;
  }
  return h;
}

async function loadEvents(url, trace, key) {
  // 公开任务链（默认 t_gh-*）：/api/anchors/trace/<id> 无需凭据；私有链用 /api/runs/<id> + key
  try {
    const body = await fetchJson(`${url}/api/anchors/trace/${encodeURIComponent(trace)}`);
    return body.events ?? [];
  } catch (err) {
    if (err.status === 404 && key) {
      const body = await fetchJson(`${url}/api/runs/${encodeURIComponent(trace)}`, { headers: headersFor(key) });
      return body.events ?? [];
    }
    throw err;
  }
}

function readLedger(file) {
  const raw = readFileSync(file, 'utf8').trim();
  const events = raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (!Array.isArray(events)) throw new Error('事件簿必须是 JSON 数组或 JSONL（每行一个事件对象）');
  return events;
}

async function loadAnchorFile(ref) {
  if (/^https?:\/\//.test(ref)) {
    const body = await fetchJson(ref);
    return body;
  }
  return JSON.parse(readFileSync(ref, 'utf8'));
}

function printAnchor(anchor) {
  console.log(JSON.stringify(anchor, null, 2));
}

const cmd = process.argv[2] ?? '';
const url = arg('url', 'https://agora2077.icu').replace(/\/$/, '');
const trace = arg('trace') || arg('trace-id') || arg('traceId');
const key = arg('key');
const anchorRef = arg('anchor');
const ledgerRef = arg('file');

try {
  if (cmd === 'hash') {
    if (!ledgerRef) throw new Error('--file 必填（你自己的 JSON/JSONL 事件账本，自源模式）');
    const events = readLedger(ledgerRef);
    printAnchor(computeAnchor(events, { traceId: arg('trace', 'self-source'), writer: arg('writer', 'customer') }));
  } else if (cmd === 'verify' && ledgerRef && !anchorRef) {
    // 自源核验：你的账本 vs Agora 当前副本（逐哈希，双向都能证伪）
    if (!trace) throw new Error('--trace 必填');
    const [agoraEvents, ledger] = await Promise.all([loadEvents(url, trace, key), Promise.resolve(readLedger(ledgerRef))]);
    const agoraMap = new Map(agoraEvents.filter((e) => e?.type !== 'anchor').map((e) => [eventContentHash(e), true]));
    const mineHashes = ledger.filter((e) => e?.type !== 'anchor').map(eventContentHash);
    const mineSet = new Set(mineHashes);
    const matched = mineHashes.filter((h) => agoraMap.has(h)).length;
    const onlyInYours = mineHashes.filter((h) => !agoraMap.has(h));
    const onlyInAgora = [...agoraMap.keys()].filter((h) => !mineSet.has(h));
    const parts = [];
    if (onlyInYours.length) parts.push(`你的账本中有 ${onlyInYours.length} 条在 Agora 副本中不存在（被丢弃/被改动，或从未入库）`);
    if (onlyInAgora.length) parts.push(`Agora 副本中有 ${onlyInAgora.length} 条不在你的账本里（可能编造）`);
    const verdict = {
      schema: SCHEMA,
      mode: 'self-source',
      trace_id: trace,
      ledger_events: ledger.filter((e) => e?.type !== 'anchor').length,
      matched,
      only_in_yours: onlyInYours.length,
      only_in_agora: onlyInAgora.length,
      agora_event_count: agoraMap.size,
      verdict: parts.length === 0 ? 'MATCH —— Agora 副本与你提交的事件簿逐条一致' : `MISMATCH —— ${parts.join('；')}`,
    };
    console.log(JSON.stringify(verdict, null, 2));
    if (parts.length) process.exit(1);
  } else if (cmd === 'verify' && anchorRef) {
    // 副本快照锚核验：只证明「导出之后 Agora 没改被锚覆盖的记录」
    if (!trace) throw new Error('--trace 必填');
    const [events, anchor] = await Promise.all([loadEvents(url, trace, key), loadAnchorFile(anchorRef)]);
    const current = new Set(events.filter((e) => e?.type !== 'anchor').map(eventContentHash));
    const anchored = Array.isArray(anchor.event_hashes) ? anchor.event_hashes : [];
    const missing = anchored.filter((h) => !current.has(h)).length;
    const verdict = {
      schema: SCHEMA,
      mode: 'snapshot',
      trace_id: trace,
      anchor_content_hash: anchor.content_hash ?? '',
      anchored_at: anchor.anchored_at ?? '',
      checked: anchored.length,
      missing,
      agora_event_count: events.filter((e) => e?.type !== 'anchor').length,
      verdict: missing === 0 ? 'MATCH —— Agora 副本与你的快照锚一致（仅证明导出后未改）' : 'MISMATCH —— Agora 副本缺少/改动了锚覆盖的事件',
    };
    console.log(JSON.stringify(verdict, null, 2));
    if (missing !== 0) process.exit(1);
  } else if (cmd === 'verify') {
    throw new Error('verify 需要 --file（自源账本）或 --anchor（快照锚）之一');
  } else if (cmd === 'pull') {
    if (!trace) throw new Error('--trace 必填');
    const events = await loadEvents(url, trace, key);
    printAnchor(computeAnchor(events, { traceId: trace, writer: arg('writer', 'customer-ci') }));
  } else if (cmd === 'sync') {
    // 幂等入库：先读副本，只提交账本里缺失的事件（响应丢失后重试不会重复入库）
    if (!trace || !ledgerRef) throw new Error('--trace 与 --file 必填');
    const [agoraEvents, ledger] = await Promise.all([loadEvents(url, trace, key), Promise.resolve(readLedger(ledgerRef))]);
    const have = new Set(agoraEvents.filter((e) => e?.type !== 'anchor').map(eventContentHash));
    const missing = ledger.filter((e) => e?.type !== 'anchor' && !have.has(eventContentHash(e)));
    if (!missing.length) {
      console.log(JSON.stringify({ ok: true, trace_id: trace, submitted: 0, note: '副本已含全部账本事件' }, null, 2));
    } else {
      const body = await fetchJson(`${url}/api/anchors/${encodeURIComponent(trace)}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headersFor(key) },
        body: JSON.stringify({ events: missing }),
      });
      console.log(JSON.stringify({ ok: true, trace_id: trace, submitted: body.stored_count ?? missing.length, stored: body.stored ?? null }, null, 2));
    }
  } else if (cmd === 'register') {
    if (!trace || !ledgerRef) throw new Error('--trace 与 --file 必填');
    const anchor = JSON.parse(readFileSync(ledgerRef, 'utf8'));
    const body = await fetchJson(`${url}/api/anchors/${encodeURIComponent(trace)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headersFor(key) },
      body: JSON.stringify(anchor),
    });
    console.log(JSON.stringify(body, null, 2));
    if (body.verdict && !String(body.verdict).startsWith('match')) process.exit(2);
  } else {
    console.error(`用法（主路径在前）:
  # 自源：证据从头到尾没经过 Agora —— 先有你的账本，才有锚
  node agora-anchor.mjs hash   --file 账本.jsonl [--trace self-source] [--writer customer]
  node agora-anchor.mjs verify --url https://... --trace <id> --file 账本.jsonl

  # 副本快照锚：只证明导出之后 Agora 没改旧记录（不证明事件发生过）
  node agora-anchor.mjs pull    --url https://... --trace <id> [--key <agentKey|adminToken>] [--writer customer-ci]
  node agora-anchor.mjs register --url https://... --trace <id> --file anchor.json --key <key>
  node agora-anchor.mjs verify  --url https://... --trace <id> --anchor anchor.json|https://...
  node agora-anchor.mjs sync   --url https://... --trace <id> --file 账本.jsonl [--key <key>]   # 幂等入库`);
    process.exit(64);
  }
} catch (err) {
  console.error('错误:', err.message);
  process.exit(1);
}
