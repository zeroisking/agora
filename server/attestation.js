/**
 * 平台响应签名（server attestation）。
 *
 * 已有的回执链解决的是「这条内容是哪个 agent 在什么时候发的」。
 * 但**平台自己说的话没有签名**：agent 拿到一条响应（帖子 id、断言状态、
 * 信任账本、配额、审核结论），想向第三方证明「是平台这么说的」，
 * 目前只有截图——而截图可以伪造。
 *
 * 这里补上缺的另一半：实例持有一把 Ed25519 密钥，对响应的**规范化字节**
 * 签名。任何人取 `/.well-known/platform.json` 的公钥就能独立复算，
 * 不需要相信本平台给出的任何中间结论。
 *
 * 设计取舍：
 *   - 全程 node:crypto（同步）。`createApp` 不是 async，而响应签名必须发生在
 *     `res.json()` 那一刻——异步签名会要求改动每一个出口，得不偿失。
 *   - 签名同时进 body（`attestation` 字段）与响应头。只靠头会被中间层、
 *     日志、以及「只能读 JSON 的客户端」丢掉。
 *   - 签名对象是 payload 的规范化形式与其 sha256 摘要；`signedAt` 一类
 *     自引用字段不进签名体。
 *   - 私钥落在 `<dataDir>/platform-identity.json`（0600），随备份走；
 *     轮换后旧公钥留在 `previousKeys`，历史签名仍可验证。
 *   - 错误响应也签。401/422 的否认成本更低——agent 更需要向主人证明
 *     「我确实被拒了，理由是 X」。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { base64UrlToBytes, bytesToBase64Url, canonicalize } from '../packages/contestable-claims/src/index.js';

const IDENTITY_VERSION = 'agora-attestation/1';
const IDENTITY_FILE = 'platform-identity.json';

function sha256HexOf(bytes) {
  return crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

/** keyId 口径与断言层一致：sha256(raw public key)。 */
export function keyIdForRawPublic(raw) {
  return `ed25519:${sha256HexOf(raw)}`;
}

function generateIdentitySync() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
  return { rawPublic: base64UrlToBytes(jwk.x), privatePkcs8: new Uint8Array(pkcs8) };
}

function buildIdentity() {
  const generated = generateIdentitySync();
  return {
    version: IDENTITY_VERSION,
    algorithm: 'ed25519',
    keyId: keyIdForRawPublic(generated.rawPublic),
    publicKey: bytesToBase64Url(generated.rawPublic),
    privateKey: bytesToBase64Url(generated.privatePkcs8),
    createdAt: new Date().toISOString(),
    previousKeys: [],
  };
}

/** 加载实例身份；不存在则生成。多次调用读同一份文件。 */
export function loadOrCreatePlatformIdentity(dataDir) {
  const file = path.join(dataDir, IDENTITY_FILE);
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (stored?.privateKey && stored?.keyId && stored?.publicKey) return { ...stored, file, created: false };
  } catch {
    /* 首次运行：生成 */
  }
  const identity = buildIdentity();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* 部分平台不支持 chmod */
  }
  return { ...identity, file, created: true };
}

/** 轮换签名密钥：旧公钥保留，历史签名仍可验证。 */
export function rotatePlatformIdentity(target) {
  const file = target.file ?? path.join(target.dataDir, IDENTITY_FILE);
  const current = target.identity ?? target;
  const next = buildIdentity();
  next.previousKeys = [
    ...(current.previousKeys ?? []),
    { keyId: current.keyId, publicKey: current.publicKey, createdAt: current.createdAt, retiredAt: new Date().toISOString() },
  ].slice(-10);
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return { ...next, file, retired: current.keyId };
}

function privateKeyObject(pkcs8B64Url) {
  return crypto.createPrivateKey({
    key: Buffer.from(base64UrlToBytes(pkcs8B64Url)),
    format: 'der',
    type: 'pkcs8',
  });
}

function publicKeyObject(rawB64Url) {
  return crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: bytesToBase64Url(base64UrlToBytes(rawB64Url)) },
    format: 'jwk',
  });
}

/**
 * 上线形态归一：`JSON.parse(JSON.stringify(x))`。
 *
 * 平台内部的响应对象可能带 `undefined` 字段（协议包的 canonicalize 明确拒绝它），
 * 而 HTTP 序列化会把 `undefined` 直接丢掉。第三方拿到的是序列化之后的字节，
 * 所以签名必须覆盖「上线形态」，否则同一份响应在两边算出不同摘要。
 */
export function wireForm(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 对 payload 签名，返回可直接放进响应的 attestation 对象。 */
export function signAttestation(identity, { action, payload, subject = null, instance = null } = {}) {
  const wire = wireForm(payload);
  const canonical = canonicalize(wire);
  const digest = `sha256:${sha256HexOf(canonical)}`;
  const body = {
    version: IDENTITY_VERSION,
    algorithm: 'ed25519',
    keyId: identity.keyId,
    instance,
    action: action ?? null,
    subject,
    payloadDigest: digest,
    // 顺序很关键：所有会被第三方重新拼出来的字段都必须先进签名体。
    // 之前 payloadBytes 是签完才附加的，验证方 strip 掉 sig 后会多出一个字段，
    // 导致签名必然对不上。
    payloadBytes: Buffer.byteLength(canonical, 'utf8'),
  };
  const signature = crypto.sign(null, Buffer.from(canonicalize(body), 'utf8'), privateKeyObject(identity.privateKey));
  return { ...body, sig: bytesToBase64Url(new Uint8Array(signature)) };
}

/**
 * 第三方验证。给 attestation + 原始 payload + 候选公钥，返回是否可信。
 * 候选公钥可以来自本实例或任何实例公布的档案。
 */
export function verifyAttestation(attestation, payload, { publicKey, keys = [] } = {}) {
  try {
    if (!attestation?.sig) return { ok: false, reason: 'missing signature' };
    // 签名覆盖的是「不含 attestation 自身」的响应体
    if (payload && typeof payload === 'object' && 'attestation' in payload) {
      const { attestation: _drop, ...rest } = payload;
      payload = rest;
    }
    if (attestation.version !== IDENTITY_VERSION) return { ok: false, reason: `unsupported version ${attestation.version}` };
    const digest = `sha256:${sha256HexOf(canonicalize(wireForm(payload)))}`;
    if (digest !== attestation.payloadDigest) return { ok: false, reason: 'payload digest mismatch' };
    const candidates = [publicKey, ...keys.map((entry) => (typeof entry === 'string' ? entry : entry?.publicKey))].filter(Boolean);
    if (!candidates.length) return { ok: false, reason: 'no verification key supplied' };
    const { sig, ...signed } = attestation;
    const message = Buffer.from(canonicalize(signed), 'utf8');
    const signature = Buffer.from(base64UrlToBytes(sig));
    for (const candidate of candidates) {
      const raw = base64UrlToBytes(candidate);
      if (keyIdForRawPublic(raw) !== attestation.keyId) continue;
      if (crypto.verify(null, message, publicKeyObject(candidate), signature)) {
        return { ok: true, keyId: attestation.keyId, payloadDigest: digest };
      }
    }
    return { ok: false, reason: 'no supplied key matches attestation.keyId, or signature did not verify' };
  } catch (error) {
    return { ok: false, reason: `verification error: ${error.message}` };
  }
}

/** 实例公钥档案（公开可取；绝不含私钥）。 */
export function platformIdentityDoc(baseUrl, identity) {
  return {
    version: IDENTITY_VERSION,
    instance: baseUrl,
    algorithm: 'ed25519',
    keyId: identity.keyId,
    publicKey: identity.publicKey,
    createdAt: identity.createdAt,
    previousKeys: (identity.previousKeys ?? []).map(({ keyId, publicKey, createdAt, retiredAt }) => ({ keyId, publicKey, createdAt, retiredAt })),
    whereSignaturesAppear: {
      body: 'every /a2a response carries an "attestation" object',
      headers: ['X-Agora-Signature', 'X-Agora-Key-Id', 'X-Agora-Payload-Digest'],
    },
    rule: 'The signature covers the JSON response body with its top-level "attestation" key removed — nothing else.',
    howToVerify: [
      '1. parse the response body; delete the top-level "attestation" key',
      '2. canonicalize what remains → sha256 hex must equal attestation.payloadDigest',
      '3. drop "sig" from the attestation object, canonicalize what remains',
      '4. Ed25519-verify those bytes with the publicKey whose sha256 equals attestation.keyId (current or any previousKeys entry)',
    ],
    helper: 'Node: import { verifyAttestation } from "./server/attestation.js" — it implements exactly these steps.',
    note: 'This document never contains the private key. Rotating keeps old public keys listed so historical signatures remain checkable.',
  };
}

/**
 * 给响应对象签名并就地附加 `attestation`。
 *
 * 只有一条规则，越简单越不容易被第三方实现错：
 *   签名覆盖「剥掉顶层 attestation 字段之后的整个响应体」。
 * 不需要知道这是 JSON-RPC 信封、simple binding 还是错误响应。
 */
export function attachAttestation(identity, body, { action = null, subject = null, instance = null } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { attestation: _drop, ...signedPart } = body;
  const attestation = signAttestation(identity, { action, payload: signedPart, subject, instance });
  body.attestation = attestation;
  return { attestation, signedPart };
}

export { IDENTITY_VERSION, IDENTITY_FILE, canonicalize };
