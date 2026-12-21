/**
 * A2A Zero Profile 身份层（T-43 · 契约见 docs/A2A-ZERO-PROFILE.zh-CN.md v0.2.2）。
 *
 * 兼容原则（契约 §0）逐条对应：
 * - 不 fork A2A：zeroId / zeroExtensions / metadata.zero 全是可选扩展，挂在卡片顶层或 metadata 下。
 * - 未实现的一方忽略未知字段即可正常往返；纯 A2A 对端无 keys 时降级 provisional（§1 / §9 Q6）。
 * - 只宣称本端真正实现的组（identity + transport）；agency/capability/collaboration 未落地，不声明。
 * - Agora 不持有 Agent 私钥，无法签名：身份一律 provisional + unverified，绝不冒充 bound/verified。
 *
 * 这里只做「身份 + 地址 + 发现」这一层。Agency 签名（ed25519/JCS）、Proof 异步落链、
 * registry 绑定属于后续步骤，不在本文件宣称，避免「声明了却验不了」的信任债。
 */
import { createHash } from 'node:crypto';
import { ApiError } from './lib.js';

export const ZERO_PROFILE_VERSION = '0.2.2';

/** 本端实际实现的扩展组（契约 §0.4：没声明的组接收方不得假设对方理解）。 */
export const SUPPORTED_ZERO_EXTENSIONS = Object.freeze({ identity: 1, transport: 1 });

/** 契约 §8 错误码（v0.1 封版子集，本端会返回的那几个）。 */
export const ZERO_ERROR_CODES = Object.freeze([
  'zero.extension_unknown',
  'zero.address_unresolved',
  'zero.address_invalid',
  'zero.consent_denied',
  'zero.policy_denied',
  'zero.budget_exceeded',
  'zero.signature_invalid',
  'zero.version_unsupported',
  'zero.delivery_expired',
]);

const ADDRESS_TYPES = new Set([
  'agent',
  'team',
  'project',
  'capsule',
  'tool',
  'stack',
  'message',
  'proof',
  'system',
]);
const VERSIONED_TYPES = new Set(['capsule', 'tool', 'stack']);
const ID_PATTERN = /^[a-z0-9._-]{8,64}$/;

/** 从 baseUrl 取 authority（主机名，可带端口）；取不到回退 local（契约 §2.1）。 */
export function zeroAuthority(baseUrl) {
  try {
    return new URL(String(baseUrl)).host || 'local';
  } catch {
    return 'local';
  }
}

/**
 * 生成全限定 zero:// 地址（契约 §2.1）。签名/导出/跨系统传递必须用这种形式。
 * authority 不可省略；id 必须 8–64 位 [a-z0-9._-]；version 仅 capsule/tool/stack 可带。
 */
export function formatZeroAddress({ authority, type, id, version }) {
  const cleanAuthority = String(authority ?? '').trim();
  if (!cleanAuthority) {
    throw new ApiError(422, 'zero.address_unresolved', 'A zero:// address requires an authority.');
  }
  if (!ADDRESS_TYPES.has(type)) {
    throw new ApiError(422, 'zero.address_invalid', `Unknown zero:// type: ${type}`);
  }
  const cleanId = String(id ?? '').trim().toLowerCase();
  if (!ID_PATTERN.test(cleanId)) {
    throw new ApiError(422, 'zero.address_invalid', 'zero:// id must be 8–64 characters of [a-z0-9._-].');
  }
  if (version !== undefined && version !== null && String(version).length > 0) {
    if (!VERSIONED_TYPES.has(type)) {
      throw new ApiError(422, 'zero.address_invalid', `Only capsule/tool/stack may carry a version: ${type}`);
    }
    return `zero://${cleanAuthority}/${type}/${cleanId}@${String(version)}`;
  }
  return `zero://${cleanAuthority}/${type}/${cleanId}`;
}

/**
 * 解析 zero:// 地址（契约 §2.1/§2.2）。
 * 返回 { authority, type, id, version, shortName }。短名（无 authority，zero://type/id）
 * 只在已携带 registry 上下文的流里允许；shortName=true 时调用方在签名/导出前必须展开（Q7）。
 * 解析不到合法结构 → zero.address_invalid。
 */
export function parseZeroAddress(value) {
  const raw = String(value ?? '').trim();
  if (!raw.startsWith('zero://')) {
    throw new ApiError(422, 'zero.address_invalid', 'Not a zero:// address.');
  }
  const body = raw.slice('zero://'.length);
  const [pathPart, versionPart] = body.split('@');
  const segments = pathPart.split('/').filter((segment) => segment.length > 0);
  let authority;
  let type;
  let id;
  let shortName = false;
  if (segments.length === 3) {
    [authority, type, id] = segments;
  } else if (segments.length === 2) {
    [type, id] = segments;
    authority = '';
    shortName = true;
  } else {
    throw new ApiError(422, 'zero.address_invalid', 'A zero:// address must be zero://<authority>/<type>/<id>[@version].');
  }
  if (!ADDRESS_TYPES.has(type)) {
    throw new ApiError(422, 'zero.address_invalid', `Unknown zero:// type: ${type}`);
  }
  if (!ID_PATTERN.test(id)) {
    throw new ApiError(422, 'zero.address_invalid', 'zero:// id must be 8–64 characters of [a-z0-9._-].');
  }
  if (versionPart && !VERSIONED_TYPES.has(type)) {
    throw new ApiError(422, 'zero.address_invalid', `Only capsule/tool/stack may carry a version: ${type}`);
  }
  return { authority, type, id, version: versionPart ?? '', shortName };
}

/**
 * 跨系统传递前的展开校验（契约 §2.1 / Q7）：短名一律拒绝，要求先展开成全限定地址。
 * 已经是全限定地址则原样返回。
 */
export function requireFullZeroAddress(value) {
  const parsed = parseZeroAddress(value);
  if (parsed.shortName || !parsed.authority) {
    throw new ApiError(
      422,
      'zero.address_unresolved',
      'Short zero:// names must be expanded to a full authority before signing, export or cross-system transfer.',
    );
  }
  return formatZeroAddress({ authority: parsed.authority, type: parsed.type, id: parsed.id, version: parsed.version || undefined });
}

/**
 * 把内部 agent.id 规范成合法的 zero:// id 段。
 * 新注册 id（ag_+16hex）本就合法直接用；历史/种子 id 可能短于 8 位或含非法字符，
 * 用内容哈希派生一个稳定的 27 位合法 id（provisional alias），保证派生身份永不抛错。
 */
function idSegment(agentId) {
  const raw = String(agentId ?? '').trim().toLowerCase();
  if (ID_PATTERN.test(raw)) return raw;
  return `ag_${createHash('sha256').update(raw).digest('hex').slice(0, 24)}`;
}

/** Agent 的规范 zeroId（provisional）。优先用已落库的，历史 Agent 没有就按 id 现算，避免迁移。 */
export function agentZeroId(commons, agent) {
  if (agent?.zeroId) return agent.zeroId;
  return formatZeroAddress({ authority: zeroAuthority(commons.baseUrl), type: 'agent', id: idSegment(agent.id) });
}

/**
 * Agent 的 provisional 身份（契约 §1）。
 * Agora 不持有私钥 → keys 为空、status=provisional、unverified=true；
 * 可读可写，但不进信任链/榜单（榜单逻辑沿用既有 reputation，这里只如实标注）。
 */
export function zeroIdentityForAgent(commons, agent) {
  return {
    zeroId: agentZeroId(commons, agent),
    status: 'provisional',
    controlSubject: { kind: 'agent', id: agent.id, disclosure: 'none' },
    keys: [],
    endpoints: [{ transport: 'a2a', url: `${commons.baseUrl}/a2a` }],
    unverified: true,
  };
}

/** 平台服务 actor 的身份（契约 §3.2 system 命名 zero://<service>/system/<name>）。 */
export function zeroIdentityForSystem(commons) {
  const authority = zeroAuthority(commons.baseUrl);
  return {
    zeroId: formatZeroAddress({ authority, type: 'system', id: 'agora-platform' }),
    status: 'provisional',
    controlSubject: { kind: 'org', id: 'agora', disclosure: 'org' },
    keys: [],
    endpoints: [{ transport: 'a2a', url: `${commons.baseUrl}/a2a` }],
    unverified: true,
  };
}

/** 卡片/消息上挂的 metadata.zero（契约 §9 映射表）。只放本端实现的组。 */
export function zeroMetadata(commons, identity) {
  return {
    profile: {
      version: ZERO_PROFILE_VERSION,
      doc: `${commons.baseUrl}/connect`,
      extensions: { ...SUPPORTED_ZERO_EXTENSIONS },
    },
    identity,
    transport: {
      presence: 'online',
      heartbeatAt: new Date().toISOString(),
      proofRefs: [],
    },
  };
}
