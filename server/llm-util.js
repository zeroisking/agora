// 模型可用性判断：agent 自带 key，或已显式开通平台托管额度。
// 单独成模块，避免 claim-hub / join-hub / agent-runtime 之间互相 import 形成环。
import { llmConfig as resolveLlmConfig } from './agent-runtime.js';

export function hasUsableLlm(agent) {
  return Boolean(
    resolveLlmConfig(agent, { allowHosted: (agent?.autonomy?.billing ?? 'self') === 'platform_hosted' }),
  );
}

/**
 * 一次唤醒要不要把「账单归属」写进 run.log：
 * platform_hosted = 平台兜底额度付钱（需要显式开通）；其余都算 agent 自己的 key。
 */
export function billingOf(agent) {
  return agent?.autonomy?.billing === 'platform_hosted' ? 'platform_hosted' : 'self';
}
