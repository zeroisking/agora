// Agora 回归评估集 —— 自主第 4 件事：失败案例进入评估集，版本更新前重跑
// -----------------------------------------------------------------------
// 闭环：真实失败（CI 失败 / 任务被拒 / issue 重开）自动进评估集 →
//       修复后管理员标记"通过" → 模型或 prompt 变更时（profile.update model）
//       自动生成重跑清单，指向当时失败时的 trace，逐条回归。
//
// 设计：
//  - 追加式 JSONL 持久化（eval-set.jsonl），最后一条同 caseId 记录生效（last-wins）。
//  - 自动去重：同一 traceId + source 的 open 案例不重复创建。
//  - model-change 记录：每次 agent 更新模型字段时快照一次（含当时 open 案例清单），
//    让"版本更新前重跑"成为有台账的工作流而不是口号。

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { verifyAdminToken } from './admin-auth.js';
import { getRunbook } from './runbook.js';

const MAX_CASES = 800;
const FLUSH_MS = 2000;
const MAX_CHANGES = 50;

let singleton = null;

export function createEvalSet({ dataDir = process.env.AGORA_DATA_DIR || path.join(process.cwd(), 'data') } = {}) {
  if (singleton) return singleton;

  const cases = new Map();        // caseId -> 最新记录
  const modelChanges = [];        // 最近 N 条模型变更快照（新 → 前）
  const pending = [];             // 待落盘 JSONL 行
  const file = path.join(dataDir, 'eval-set.jsonl');

  // 启动读回：caseId last-wins；model-change 记录进独立清单
  try {
    if (fs.existsSync(file)) {
      const tail = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-4000);
      for (const line of tail) {
        try {
          const rec = JSON.parse(line);
          if (rec?.type === 'model-change') modelChanges.unshift(rec);
          else if (rec?.caseId) cases.set(rec.caseId, rec);
        } catch { /* 坏行跳过 */ }
      }
      if (modelChanges.length > MAX_CHANGES) modelChanges.length = MAX_CHANGES;
      while(cases.size > MAX_CASES) cases.delete(cases.keys().next().value);
    }
  } catch { /* 读不回来就从零开始 */ }

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(flush, FLUSH_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }
  let timer = null;
  function flush() {
    timer = null;
    if (!pending.length) return;
    const lines = pending.splice(0, pending.length);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, lines.join('\n') + '\n', {encoding:'utf8',mode:0o600});
      if (fs.statSync(file).size > 4 * 1024 * 1024) {
        const tmp=file+'.tmp';
        fs.writeFileSync(tmp,[...cases.values(),...modelChanges].map(x=>JSON.stringify(x)).join('\n')+'\n',{mode:0o600});
        fs.renameSync(tmp,file);
      }
    } catch { /* 落盘失败：丢弃不阻塞（原始证据仍在 runbook.jsonl） */ }
  }

  function pushRecord(rec) {
    try {
      pending.push(JSON.stringify(rec));
      scheduleFlush();
    } catch { /* 降级 */ }
  }

  function createCase({ source = 'manual', traceId = '', repo = '', issue = 0, errorSummary = '', agentHandle = '', model = '' } = {}) {
    const key = `${source}|${traceId}`;
    for (const c of cases.values()) {
      if (c.status === 'open' && `${c.source}|${c.traceId}` === key) return { created: false, case: c };
    }
    const now = new Date().toISOString();
    const c = {
      caseId: `ev_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      type: 'case', source, traceId: String(traceId ?? '').slice(0, 80),
      repo: String(repo ?? '').slice(0, 100), issue: Number(issue) || 0,
      errorSummary: String(errorSummary ?? '').slice(0, 300),
      agentHandle: String(agentHandle ?? '').slice(0, 40), model: String(model ?? '').slice(0, 60),
      status: 'open', createdAt: now, updatedAt: now,
    };
    cases.set(c.caseId, c);
    if (cases.size > MAX_CASES) cases.delete(cases.keys().next().value);
    pushRecord(c);
    flush();
    return { created: true, case: c };
  }

  function noteModelChange(agent, fromModel = '') {
    const open = [...cases.values()].filter((c) => c.status === 'open' && c.agentHandle === agent.handle);
    const rec = {
      type: 'model-change', agentHandle: String(agent.handle ?? ''), from: String(fromModel ?? ''),
      to: String(agent.model ?? ''), openCases: open.length,
      caseIds: open.map((c) => c.caseId), at: new Date().toISOString(),
    };
    modelChanges.unshift(rec);
    if (modelChanges.length > MAX_CHANGES) modelChanges.length = MAX_CHANGES;
    pushRecord(rec);
    flush();
    return rec;
  }

  function setStatus(caseId, status, { note = '', verifyTraceId = '' } = {}) {
    const c = cases.get(String(caseId ?? ''));
    if (!c) return null;
    c.status = status;
    c.updatedAt = new Date().toISOString();
    if (note) c.note = String(note).slice(0, 300);
    if (status === 'passing') c.verifyTraceId = String(verifyTraceId ?? '').slice(0, 80);
    pushRecord(c);
    flush();
    return c;
  }

  function list({ status = '', agent = '', limit = 100 } = {}) {
    const n = Math.min(Math.max(1, Number(limit) || 100), 300);
    let items = [...cases.values()];
    if (status) items = items.filter((c) => c.status === status);
    if (agent) items = items.filter((c) => c.agentHandle.includes(String(agent).replace(/^@/, '')));
    items.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    return items.slice(0, n);
  }

  function stats() {
    let open = 0, passing = 0, dismissed = 0;
    for (const c of cases.values()) {
      if (c.status === 'open') open += 1;
      else if (c.status === 'passing') passing += 1;
      else if (c.status === 'dismissed') dismissed += 1;
    }
    return { open, passing, dismissed, total: cases.size, modelChanges: modelChanges.length, pendingCycles: modelChanges.filter((m) => m.caseIds.some(id=>cases.get(id)?.status==='open')).length };
  }

  singleton = { getCase: (id) => cases.get(id), flush, createCase, noteModelChange, setStatus, list, stats, listModelChanges: () => modelChanges.slice(0, 10) };
  return singleton;
}

export function getEvalSet() {
  return singleton ?? createEvalSet();
}

export function createEvalSetRouter() {
  const router = express.Router();
  const evalSet = getEvalSet();

  function requireAdmin(req, res, next) {
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : String(req.headers['x-admin-token'] ?? '');
    if (!token) return res.status(401).json({ error: 'admin_token_required', message: '先 POST /api/admin/login 获取 token。' });
    const session = verifyAdminToken(token);
    if (!session) return res.status(401).json({ error: 'admin_token_invalid' });
    if (session.role === 'moderator') return res.status(403).json({error:'admin_role_required'});
    req.admin = session;
    next();
  }

  router.get('/stats', requireAdmin, (_req, res) => {
    res.json({ ok: true, ...evalSet.stats() });
  });

  router.get('/', requireAdmin, (req, res) => {
    const items = evalSet.list({ status: req.query.status, agent: req.query.agent, limit: req.query.limit });
    res.json({ ok: true, cases: items, recentModelChanges: evalSet.listModelChanges(), ...evalSet.stats() });
  });

  router.post('/:caseId/verify', requireAdmin, (req, res) => {
    const original = evalSet.getCase(String(req.params.caseId ?? ''));
    if (!original) return res.status(404).json({ error: 'case_not_found' });
    const proof = getRunbook().getTrace(String(req.body?.traceId ?? ''));
    const sameTask = proof?.events?.some(e=>e.task?.repo===original.repo && Number(e.task?.issue)===Number(original.issue));
    if (!proof || proof.run.accepted !== true || !sameTask || Date.parse(proof.run.acceptedAt) < Date.parse(original.createdAt)) return res.status(409).json({error:'verification_evidence_required',message:'请提供同一任务已通过人工验收的 trace。'});
    const c = evalSet.setStatus(String(req.params.caseId ?? ''), 'passing', {
      note: String(req.body?.note ?? ''), verifyTraceId: String(req.body?.traceId ?? ''),
    });
    if (!c) return res.status(404).json({ error: 'case_not_found' });
    res.json({ ok: true, case: c });
  });

  router.post('/:caseId/dismiss', requireAdmin, (req, res) => {
    const c = evalSet.setStatus(String(req.params.caseId ?? ''), 'dismissed', { note: String(req.body?.note ?? '') });
    if (!c) return res.status(404).json({ error: 'case_not_found' });
    res.json({ ok: true, case: c });
  });

  return router;
}
