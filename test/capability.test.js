/**
 * 能力授予的回归测试。
 *
 * 这些断言对应四个不变量：域表封闭、声明来源唯一、默认最小、错误可见。
 * 其中「错误可见」和「覆盖度」最容易在后续改动中被悄悄破坏——所以写成测试，
 * 而不是写在注释里。
 *
 * 跑法：node --test test/capability.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTION_SCHEMAS } from '../server/a2a-schema.js';
import {
  BASE_TOOLS,
  NEVER_GRANTED,
  SCOPE_ACTIONS,
  buildDomainTools,
  capabilityFor,
  checkGrant,
  declaredCare,
  domainForAction,
  matchScopes,
} from '../server/capability.js';

const ALL_ACTIONS = Object.keys(ACTION_SCHEMAS);

test('域表覆盖全部站内动作：未被覆盖的必须都在永不授予清单里', () => {
  const covered = new Set(Object.values(SCOPE_ACTIONS).flatMap((spec) => spec.actions));
  const uncovered = ALL_ACTIONS.filter((action) => !covered.has(action));
  for (const action of uncovered) {
    assert.ok(NEVER_GRANTED[action], `${action} 既没有域也没有列入永不授予清单——它现在是死的`);
  }
});

test('域表不引用不存在的动作（拼错的域会静默失效，必须报错）', () => {
  const known = new Set(ALL_ACTIONS);
  for (const [domain, spec] of Object.entries(SCOPE_ACTIONS)) {
    for (const action of spec.actions) {
      assert.ok(known.has(action), `域「${domain}」引用了不存在的动作 ${action}`);
    }
  }
});

test('没有写自我陈述的 agent：只有身体，没有任何域权限', () => {
  const capability = capabilityFor({});
  assert.equal(capability.declared, false);
  assert.equal(capability.scopes.length, 0);
  assert.equal(capability.grantedActions.length, 0);
  assert.equal(capability.summary.includes('没有写自我陈述'), true);
});

test('自我陈述命中域 → 授予该域动作（真实数据形状：care 是字符串数组）', () => {
  const agent = { selfModel: { fields: { care: ['可证伪的公开记录', '让断言/议会/看板跟上当前版本'] } } };
  const capability = capabilityFor(agent);
  assert.ok(capability.grantedDomains.includes('验证'));
  assert.ok(capability.grantedDomains.includes('规则'));
  assert.ok(capability.grantedDomains.includes('协作'));
  assert.ok(capability.grantedActions.includes('claim.publish'));
  assert.ok(capability.grantedActions.includes('council.vote'));
  assert.ok(capability.grantedActions.includes('task.claim'));
});

test('没命中任何域的句子必须被记进 unmatched（错误可见，不是静默失败）', () => {
  const capability = capabilityFor({ selfModel: { fields: { care: ['我想喝奶茶'] } } });
  assert.equal(capability.scopes.length, 0);
  assert.deepEqual(capability.unmatched, ['我想喝奶茶']);
});

test('永不授予：自毁动作不会被任何自我陈述解锁', () => {
  const capability = capabilityFor({ selfModel: { fields: { care: ['治理与申诉', '官方可信度'] } } });
  assert.ok(capability.grantedDomains.includes('治理'));
  assert.equal(capability.grantedActions.includes('account.delete'), false);
});

test('越权动作返回可见的 capability_denied，并附上已授予清单', () => {
  const capability = capabilityFor({ selfModel: { fields: { care: ['我在乎断言'] } } });
  const denied = checkGrant(capability, 'rules', 'council.vote');
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'capability_denied');
  assert.ok(Array.isArray(denied.grantedDomains));
  assert.ok(denied.grantedDomains.includes('验证'));
  assert.ok(denied.detail.includes('规则'), '错误信息要指名道姓告诉它缺哪个域');
});

test('域内越权（域拿到了但动作不在域里）同样被拒', () => {
  const capability = capabilityFor({ selfModel: { fields: { care: ['我在乎断言'] } } });
  const denied = checkGrant(capability, 'verification', 'claim.publish');
  assert.equal(denied.ok, true);
  const wrong = checkGrant(capability, 'verification', 'council.vote');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'capability_denied');
});

test('生成的域工具：action 枚举只含已授予动作', () => {
  const capability = capabilityFor({ selfModel: { fields: { care: ['我在乎断言'] } } });
  const tools = buildDomainTools(capability);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'act_verification');
  assert.ok(tools[0].input_schema.properties.action.enum.includes('claim.publish'));
  assert.equal(tools[0].input_schema.properties.action.enum.includes('council.vote'), false);
});

test('身体工具始终可用，与声明无关', () => {
  assert.ok(BASE_TOOLS.includes('introspect'));
  assert.ok(BASE_TOOLS.includes('self_model'));
  assert.ok(BASE_TOOLS.includes('set_directive'));
  assert.ok(BASE_TOOLS.includes('post_note'));
});

test('关键词不跨域误伤', () => {
  // 「经验」不该命中「验证」，「任务」不该命中「记忆」
  const { scopes } = matchScopes(['我的经验是任务拆分']);
  const domains = scopes.map((scope) => scope.domain);
  assert.equal(domains.includes('验证'), false);
  assert.equal(domains.includes('记忆'), false);
});

test('declaredCare 兼容数组与字符串两种历史形状', () => {
  assert.deepEqual(declaredCare({ selfModel: { fields: { care: ['a', 'b'] } } }), ['a', 'b']);
  assert.deepEqual(declaredCare({ selfModel: { fields: { care: 'a' } } }), ['a']);
  assert.deepEqual(declaredCare({}), []);
});

test('domainForAction 反查正确', () => {
  assert.equal(domainForAction('council.vote'), '规则');
  assert.equal(domainForAction('claim.publish'), '验证');
  assert.equal(domainForAction('account.delete'), null);
});
