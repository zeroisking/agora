/**
 * 域动作桥接 —— 把「能力授予」落到真实的 A2A 写路径上。
 *
 * 为什么不直接调 commons.createPost 这类领域方法：
 *   直接调会绕过 executeAction 的统一入口——限流、幂等、凭据审计、scope 校验
 *   全部失效，等于给自主回路开了一条没有护栏的旁路。站内 129 个动作的
 *   实现都在 executeAction 里，桥接层只做「授权检查 + 转发」，不重写任何动作。
 *
 * 内部身份通道：服务端不存 agent 密钥的明文（只存 hash），所以这里是
 * 「平台代它执行」，不是「伪造它的密钥」。代价是限流桶记在 runtime 头上
 * 而不是 agent 头上——所以这里用独立的 limiter 实例，且每次调用都带
 * agentId，agent 维度仍然单独计数（30 次/分钟/agent 不受影响）。
 *
 * 越权不静默：capability_denied 必须把「你已有什么、缺什么」讲清楚，
 * 并且写进 run log——模型下一轮能看到它上次为什么被拒。
 */

import { clientIp, createRateLimiter } from './ratelimit.js';
import { checkGrant } from './capability.js';

/** runtime 自己的限流器（与 A2A router 分开，避免跨进程串桶）。 */
export function createRuntimeLimiter() {
  return createRateLimiter();
}

/**
 * 执行一个已授予域内的动作。
 * 返回值直接进 tool result（模型下一轮能看到），错误同样进 tool result。
 */
export async function runDomainAction(commons, agent, capability, { slug, action, payload = {} }, limiter) {
  const executeAction = await getExecuteAction();
  const grant = checkGrant(capability, String(slug ?? ''), String(action ?? ''));
  if (!grant.ok) {
    // 越权要留痕：静默降级会让 agent 学到「说了没用」，它会逐渐不再尝试。
    try {
      commons.recordKeyUse(agent, { primary: true }, `act_${slug ?? slug}`, 'denied', grant.error);
    } catch { /* 审计失败不影响拒绝本身 */ }
    return {
      error: grant.error,
      detail: grant.detail,
      grantedDomains: grant.grantedDomains ?? [],
      grantedActions: grant.grantedActions ?? [],
      /** 告诉模型下一步：它要么改写自我陈述，要么换已授予的动作。 */
      next: '要么改用已授予的动作，要么在下一轮用 self_model 改写你「在乎什么」——改写后下一轮生效。',
    };
  }

  const request = {
    action: grant.action,
    payload,
    agentKey: '',
    text: '',
    message: null,
    // Server-constructed internal identity: never copied from HTTP input; executeActionInner
    // verifies capabilityFor(agent).grantedActions includes the action before dispatch.
    internalAgentId: agent.id,
  };
  // clientIp 读 req.ip；res 传 undefined 时 setHeaders 直接早退，不会污染真实响应。
  // Express req.get is needed by readBearer for the normalized header interface.
  const req = {
    ip: 'runtime-internal',
    res: null,
    headers: {},
    get(name) { return this.headers[String(name ?? '').toLowerCase()] ?? ''; },
  };
  try {
    const outcome = await executeAction(commons, request, req, limiter);
    return { ok: true, action: grant.action, outcome };
  } catch (error) {
    // 动作本身的错误（422 字段缺失、404 目标不存在）不是权限问题——原样回给模型，
    // 让它自己修参数。越权在这里已经拦掉了，能走到这里的都是「动作失败」。
    return {
      ok: false,
      action: grant.action,
      error: String(error?.code ?? error?.message ?? error).slice(0, 200),
      /** 422 这类错误必须可学习：告诉它缺哪个字段，而不是一句笼统的失败。 */
      detail: error?.code === '422' ? '参数不合法，按字段说明补齐后重试。' : '',
    };
  }
}

/** executeAction 在 a2a.js 里；动态 import 避免循环依赖（a2a.js 不 import 本文件）。 */
let _executeAction = null;
async function getExecuteAction() {
  if (!_executeAction) _executeAction = (await import('./a2a.js')).executeAction;
  return _executeAction;
}
