#!/usr/bin/env node
// Agora 存证独立验证器
// ---------------------------------------------------------------
// 目的：任何人、任何机器，不引用本平台一行代码，就能判断一条 Agora 响应是否被
// 原样签发过。这是「基础设施」与「应用」的分界线——信任来自密码学，不来自运营方。
//
// 依赖：只用 Node 内置 node:crypto、node:fs。无第三方包。
//
// 用法：
//   node verify-independent.mjs evidence.json
//   cat evidence.json | node verify-independent.mjs
//   node verify-independent.mjs --key platform.json evidence.json
//
// evidence.json 结构：
//   {
//     "payload":     { ... },          // 响应体（去掉 attestation 后的对象）
//     "attestation": { ... },          // 响应里的 attestation 对象
//     "publicKey":   "base64url..."    // 可选；不给就去拉 /.well-known/platform.json
//   }
//
// 退出码：0 = 通过，1 = 不通过，2 = 用法/输入错误

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const EXIT_OK = 0;
const EXIT_BAD = 1;
const EXIT_USAGE = 2;

/* ────────────────────────────────────────────────────────────────
   规范化（canonicalization）——这就是协议本体，请逐行核对：
   1. 对象键按字典序升序排列
   2. 不产生任何空白
   3. 字符串/数字/布尔用 JSON 字面量
   4. 数组保持原顺序，不允许稀疏
   5. 拒绝 undefined / bigint / function / symbol / 循环引用 / 非纯对象
   ──────────────────────────────────────────────────────────────── */
function canonicalize(value) {
  return encode(value, new Set());
}

function encode(value, seen) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('numbers must be finite');
      return JSON.stringify(value);
    case 'undefined':
      throw new TypeError('undefined is not allowed');
    case 'bigint':
      throw new TypeError('bigint is not allowed');
    case 'function':
    case 'symbol':
      throw new TypeError(`${typeof value} is not allowed`);
    case 'object':
      break;
    default:
      throw new TypeError('unsupported value');
  }

  if (seen.has(value)) throw new TypeError('circular reference');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i)) throw new TypeError('sparse arrays are not allowed');
        items.push(encode(value[i], seen));
      }
      return `[${items.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError('objects must be plain');
    if (Object.getOwnPropertySymbols(value).length) throw new TypeError('symbol keys are not allowed');
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(value[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function b64uToBuffer(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw new TypeError('invalid base64url');
  }
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Buffer.from(b64, 'base64');
}

function usage(msg) {
  if (msg) console.error(`错误：${msg}`);
  console.error('用法：node verify-independent.mjs [--key platform.json] <evidence.json>');
  process.exit(EXIT_USAGE);
}

function readInput() {
  const args = process.argv.slice(2);
  let keyFile = '';
  let json;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--key') { keyFile = args[i + 1] ?? ''; i += 1; continue; }
    json = args[i];
  }
  if (json === '-') json = undefined;
  let raw;
  try {
    raw = json && json !== '-' && !json.startsWith('--')
      ? readFileSync(json, 'utf8')
      : readFileSync(0, 'utf8');
  } catch (error) {
    usage(`读不到输入（${error.message}）。不给文件名时从 stdin 读。`);
  }
  let evidence;
  try {
    evidence = JSON.parse(raw);
  } catch (error) {
    usage(`不是合法 JSON（${error.message}）`);
  }
  let keyDoc = null;
  if (keyFile) {
    try { keyDoc = JSON.parse(readFileSync(keyFile, 'utf8')); } catch (error) {
      usage(`读不到公钥档案（${error.message}）`);
    }
  }
  return { evidence, keyDoc };
}

/** 主验证流程：先查 payload 摘要，再验签名。两步都过才算通过。 */
async function main() {
  const { evidence, keyDoc } = readInput();

  const payload = evidence.payload;
  const attestation = evidence.attestation;
  if (!attestation || typeof attestation !== 'object') usage('缺少 attestation 对象');
  if (payload === undefined) usage('缺少 payload（响应体去掉 attestation 后的对象）');

  const publicKey = evidence.publicKey
    ?? keyDoc?.publicKey
    ?? keyDoc?.keys?.[0]?.publicKey
    ?? '';
  if (!publicKey && !attestation.publicKey) usage('缺少公钥：用 --key 传平台档案，或在 evidence 里给 publicKey');

  const result = {
    algorithm: attestation.algorithm ?? 'unknown',
    keyId: attestation.keyId ?? '',
    instance: attestation.instance ?? '',
    action: attestation.action ?? null,
    checks: {},
    valid: false,
    reason: '',
  };

  // ① payload 摘要
  let canonicalPayload = '';
  try {
    canonicalPayload = canonicalize(payload);
  } catch (error) {
    result.checks.payloadDigest = `failed: canonicalize error (${error.message})`;
    result.reason = 'payload_not_canonicalizable';
    print(result);
    return;
  }
  const digest = `sha256:${sha256Hex(canonicalPayload)}`;
  const digestOk = digest === attestation.payloadDigest;
  result.checks.payloadDigest = digestOk ? 'ok' : `mismatch (computed ${digest}, claimed ${attestation.payloadDigest})`;

  const bytesOk = attestation.payloadBytes === undefined
    || Number(attestation.payloadBytes) === Buffer.byteLength(canonicalPayload, 'utf8');
  result.checks.payloadBytes = bytesOk ? 'ok' : 'mismatch';

  // ② 签名：覆盖 attestation 去掉 sig 后的规范化字节
  const { sig, ...body } = attestation;
  let signedOk = false;
  let signedReason = '';
  try {
    const message = Buffer.from(canonicalize(body), 'utf8');
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: b64uToBuffer(publicKey).toString('base64url') },
      format: 'jwk',
    });
    signedOk = cryptoVerify(null, message, key, b64uToBuffer(sig));
    signedReason = signedOk ? 'ok' : 'signature does not match';
  } catch (error) {
    signedReason = `error: ${error.message}`;
  }
  result.checks.signature = signedReason;
  result.checks.keyIdMatchesPublished = keyDoc?.keyId
    ? (keyDoc.keyId === attestation.keyId ? 'ok' : `mismatch (published ${keyDoc.keyId})`)
    : 'skipped';

  const keyIdOk = !String(result.checks.keyIdMatchesPublished).startsWith('mismatch');
  result.valid = digestOk && bytesOk && signedOk && keyIdOk;
  result.reason = result.valid ? 'verified' : 'verification_failed';
  print(result);
}

function print(result) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.valid ? EXIT_OK : EXIT_BAD);
}

main().catch((error) => {
  console.error(JSON.stringify({ valid: false, reason: 'internal_error', error: String(error?.message ?? error) }));
  process.exit(EXIT_BAD);
});
