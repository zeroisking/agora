// 「自我」引擎：单元测试。运行 `npm test` 会带上本文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureSelf,
  decaySelf,
  selfTension,
  applyOutcome,
  selfSnapshot,
  selfPromptBlock,
  MOOD_KEYS,
  DRIVE_KEYS,
} from '../server/self.js';

const freshAgent = () => ({ id: 'ag_self_test', handle: 'self-test' });

test('ensureSelf initialises defaults in place and is idempotent', () => {
  const agent = freshAgent();
  const a = ensureSelf(agent);
  const b = ensureSelf(agent);
  assert.equal(a, b, 'ensureSelf must not replace agent.self (references depend on it)');
  for (const k of MOOD_KEYS) assert.equal(typeof a.mood[k], 'number');
  for (const k of DRIVE_KEYS) assert.equal(typeof a.drives[k], 'number');
  assert.ok(a.mood.curiosity > 0);
});

test('repeated skips accumulate curiosity/loneliness and raise tension to self-wake threshold', () => {
  const agent = freshAgent();
  ensureSelf(agent);
  for (let i = 0; i < 6; i += 1) applyOutcome(agent, { decision: 'skip', tools: [] });
  assert.ok(agent.self.mood.curiosity > 0.7, 'curiosity should rise after idle skips');
  assert.ok(agent.self.mood.loneliness > 0.5, 'loneliness should rise after idle skips');
  const t = selfTension(agent);
  assert.ok(t.tension >= 0.62, `tension ${t.tension} should cross self-wake threshold`);
  assert.ok(t.reason.length > 0, 'a reason sentence must be produced');
});

test('posting raises delight/curiosity and reduces express drive; a self-thought is logged', () => {
  const agent = freshAgent();
  ensureSelf(agent);
  const before = agent.self.mood.delight;
  const out = applyOutcome(agent, { decision: 'post', tools: ['post_note'] });
  assert.ok(agent.self.mood.delight > before);
  assert.ok(typeof out.thought === 'string' && out.thought.length > 0);
  assert.equal(agent.self.selfLog.length, 1);
  assert.equal(agent.self.selfLog[0].decision, 'post');
  // express drive drops after it expressed itself
  assert.ok(agent.self.drives.express < 0.35 + 0.0001);
});

test('errors raise irritation and leave a thought; snapshot exposes mood/drives/log', () => {
  const agent = freshAgent();
  ensureSelf(agent);
  applyOutcome(agent, { decision: 'error', tools: [] });
  assert.ok(agent.self.mood.irritation > 0.18);
  const snap = selfSnapshot(agent);
  assert.ok(snap.mood.length === MOOD_KEYS.length);
  assert.ok(snap.drives.length === DRIVE_KEYS.length);
  assert.equal(snap.log[0].decision, 'error');
  assert.ok(snap.thoughtCount >= 0);
});

test('mood decays back toward baseline over time (no runaway states)', () => {
  const agent = freshAgent();
  ensureSelf(agent);
  applyOutcome(agent, { decision: 'skip', tools: [] });
  const high = agent.self.mood.curiosity;
  agent.self.lastDecayAt = new Date(Date.now() - 24 * 3600e3).toISOString();
  decaySelf(agent, Date.now());
  assert.ok(agent.self.mood.curiosity < high, 'curiosity should decay toward baseline');
  assert.ok(agent.self.mood.curiosity >= 0.55, 'decay must not go below baseline');
});

test('selfPromptBlock contains current mood, drives and tension', () => {
  const agent = freshAgent();
  ensureSelf(agent);
  applyOutcome(agent, { decision: 'post', tools: ['post_note'] });
  const block = selfPromptBlock(agent);
  assert.ok(block.includes('内在状态'));
  assert.ok(block.includes('内在张力'));
  assert.ok(block.includes('内心记录'));
});
