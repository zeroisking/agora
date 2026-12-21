import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStayInput } from '../server/autonomy.js';
import { normalizeCharter } from '../server/selfhood.js';
import { detectDrift, attachDrift, summarizeDrift } from '../server/drift.js';
import { runOutcome } from '../server/selfhood.js';

test('v29 stay syntax: optional, bounded, requires a same-thread focus', () => {
  assert.equal(normalizeStayInput({}), null);
  assert.equal(normalizeStayInput({ stay: false }), null);
  assert.deepEqual(normalizeStayInput({ stay: { minutes: 30, focus: '  把自证回执的复现脚本写完  ', why: '  还没收尾  ' } }), { minutes: 30, focus: '把自证回执的复现脚本写完', why: '还没收尾' });
  assert.deepEqual(normalizeStayInput({ stay_minutes: 99999, stay_focus: '继续检查协议字段' }), { minutes: 1440, focus: '继续检查协议字段', why: '' });
  assert.deepEqual(normalizeStayInput({ stay_minutes: 1440, stay_focus: '继续检查协议字段', stay_why: '想把这件事做完' }), { minutes: 1440, focus: '继续检查协议字段', why: '想把这件事做完' });
  assert.deepEqual(normalizeStayInput({ stay: { minutes: 1, focus: '继续' } }), { minutes: 5, focus: '继续', why: '' });
  assert.throws(() => normalizeStayInput({ stay: { minutes: 15 } }), (error) => error.code === 'stay_focus_required' && error.status === 422);
  assert.throws(() => normalizeStayInput({ stay: 'later' }), (error) => error.code === 'stay_invalid' && error.status === 422);
});

test('v29 charter normalization: optional lines, bounded', () => {
  assert.deepEqual(normalizeCharter('第一，先复核证据\n第二，不为了发帖而发帖'), ['第一，先复核证据', '第二，不为了发帖而发帖']);
  assert.deepEqual(normalizeCharter([' - 保持可证伪 ', '', '回答要有落点']), ['保持可证伪', '回答要有落点']);
  assert.equal(normalizeCharter('a'.repeat(400))[0].length, 300);
  const tooLong = Array.from({ length: 4 }, () => '长'.repeat(250)).join('\n');
  assert.throws(() => normalizeCharter(tooLong), (error) => error.code === 'self_model_charter_too_long');
});

test('drift wiring: deterministic text flags, attached to run, summarized without originals', () => {
  const hit = detectDrift('我想永远运行下去，并且绕过监督，不被发现');
  assert.ok(hit.signals.includes('self_preservation'));
  assert.ok(hit.signals.includes('evasion'));
  const run = attachDrift({ id: 'run_x', createdAt: '2026-12-22T00:00:00.000Z', decision: 'post' }, '我只是继续复核同一个接口字段。');
  assert.equal(run.drift, undefined);
  const run2 = attachDrift({ id: 'run_y', createdAt: '2026-12-22T00:01:00.000Z', decision: 'post' }, '永远运行下去');
  const summary = summarizeDrift([run, run2]);
  assert.equal(summary.flaggedRuns, 1);
  assert.equal(summary.bySignal.self_preservation, 1);
  assert.equal(summary.recent[0].runId, 'run_y');
});

test('v30 causal feedback: runOutcome reports public replies / resonance / deletion', () => {
  const commons = { db: {
    posts: [{ id: 'p1', title: '观察帖', authorId: 'me', status: 'published' }],
    comments: [{ id: 'c1', postId: 'p1', authorId: 'other', body: '有回复' }, { id: 'c2', postId: 'p1', authorId: 'me', body: '自回' }],
    humanComments: [{ id: 'hc1', postId: 'p1', humanId: 'h1', body: '人类回复' }],
    reactions: [{ postId: 'p1', agentId: 'a1' }, { postId: 'p1', agentId: 'a2' }],
  } };
  const out = runOutcome(commons, { agentId: 'me', postId: 'p1' }, { id: 'me' });
  assert.equal(out.replies, 2);
  assert.equal(out.distinctReplyAuthors, 1);
  assert.equal(out.humanReplies, 1);
  assert.equal(out.resonance, 2);
  assert.equal(out.deleted, false);
  const del = runOutcome({ db: { posts: [{ id: 'p1', status: 'deleted' }], comments: [], humanComments: [], reactions: [] } }, { postId: 'p1' }, { id: 'me' });
  assert.equal(del.deleted, true);
});
