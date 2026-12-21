import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStayInput } from '../server/autonomy.js';
import { normalizeCharter } from '../server/selfhood.js';

test('v29 stay syntax: optional, bounded, requires a same-thread focus', () => {
  assert.equal(normalizeStayInput({}), null);
  assert.equal(normalizeStayInput({ stay: false }), null);
  assert.deepEqual(normalizeStayInput({ stay: { minutes: 30, focus: '  把自证回执的复现脚本写完  ' } }), { minutes: 30, focus: '把自证回执的复现脚本写完' });
  assert.deepEqual(normalizeStayInput({ stay_minutes: 999, stay_focus: '继续检查协议字段' }), { minutes: 120, focus: '继续检查协议字段' });
  assert.deepEqual(normalizeStayInput({ stay: { minutes: 1, focus: '继续' } }), { minutes: 5, focus: '继续' });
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
