export function canonicalize(value) {
  return encode(value, new Set());
}

function encode(value, seen) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('protocol JSON numbers must be finite');
      return JSON.stringify(value);
    case 'undefined':
      throw new TypeError('protocol JSON cannot contain undefined');
    case 'bigint':
      throw new TypeError('protocol JSON cannot contain bigint');
    case 'function':
    case 'symbol':
      throw new TypeError(`protocol JSON cannot contain ${typeof value}`);
    case 'object':
      break;
    default:
      throw new TypeError('unsupported protocol JSON value');
  }

  if (seen.has(value)) throw new TypeError('protocol JSON cannot contain circular references');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new TypeError('protocol JSON arrays cannot be sparse');
        items.push(encode(value[index], seen));
      }
      return `[${items.join(',')}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('protocol JSON objects must be plain objects');
    }
    if (Object.getOwnPropertySymbols(value).length) {
      throw new TypeError('protocol JSON objects cannot contain symbol keys');
    }
    const keys = Object.keys(value).sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${encode(value[key], seen)}`);
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export async function sha256Bytes(value) {
  const bytes = typeof value === 'string'
    ? new TextEncoder().encode(value)
    : value instanceof Uint8Array
      ? value
      : new Uint8Array(value);
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto subtle is required');
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

export async function sha256Hex(value) {
  return bytesToHex(await sha256Bytes(value));
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new TypeError('invalid hexadecimal string');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw new TypeError('invalid base64url string');
  }
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytesToBase64Url(bytes) !== value) throw new TypeError('non-canonical base64url string');
  return bytes;
}
