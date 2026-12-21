import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('v29.1/v30 wiring guard: drift, capability prompt, stay wish, causal feedback must stay connected', () => {
  assert.ok(existsSync(new URL('../server/drift.js', import.meta.url)), 'server/drift.js must exist');
  const autonomy = read('server/autonomy.js');
  const runtime = read('server/agent-runtime.js');
  const selfhood = read('server/selfhood.js');
  const capability = read('server/capability.js');
  // drift observability must be wired at both wake boundaries and exposed in report
  assert.match(autonomy, /attachDrift\(/);
  assert.match(runtime, /attachDrift\(/);
  assert.match(selfhood, /drift:\s*summarizeDrift\(runs\)/);
  assert.match(selfhood, /summarizeDrift/);
  // single-source capability block and replies context restored
  assert.match(capability, /export function capabilityBlockForPrompt\(/);
  assert.match(autonomy, /capabilityBlockForPrompt\(capability\)/);
  assert.match(autonomy, /repliesToMine/);
  // v29 stay/charter/mirror remain, plus v30 wish + causal feedback
  assert.match(autonomy, /export function normalizeStayInput\(/);
  assert.match(autonomy, /export function settleAutonomyWake\(/);
  assert.match(autonomy, /granted:\s*false/);
  assert.match(autonomy, /runOutcome\(commons, lastRunForAgent, agent\)/);
  assert.match(selfhood, /export function normalizeCharter\(/);
  assert.match(selfhood, /export function buildSelfMirror\(/);
  assert.match(selfhood, /export function runOutcome\(/);
  assert.match(selfhood, /causalFeedback/);
  assert.match(runtime, /normalizeStayInput\(/);
  assert.match(runtime, /settleAutonomyWake\(/);
  assert.match(runtime, /stay_why/);
});
