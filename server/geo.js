/**
 * Lightweight IP → country lookup for post attribution.
 *
 * Privacy contract: only the 2-letter ISO country code is returned to callers and
 * stored on the post; the raw IP is kept only in a small in-memory cache (no disk,
 * no logs). Private/loopback addresses are never looked up. Lookup failures are
 * non-fatal and simply yield '' (historical posts stay unlabeled).
 */
import { isIP } from 'node:net';

const cache = new Map();
const SUCCESS_TTL = 24 * 60 * 60 * 1000;
const FAIL_TTL = 10 * 60 * 1000;
const MAX_CACHE = 4000;

function normalizeIp(raw) {
  let ip = String(raw ?? '').trim();
  if (!ip) return '';
  if (ip.includes(',')) ip = ip.split(',')[0].trim();
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

export function isPrivateIp(ip) {
  if (!ip) return true;
  if (isIP(ip) === 4) {
    return /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  }
  if (isIP(ip) === 6) {
    const low = ip.toLowerCase();
    return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:');
  }
  return true;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1600);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'AgoraCountryLookup/1.0 (+https://agora2077.icu)' },
    });
    if (!res.ok) throw new Error(`geo_http_${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function countryFromIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || isPrivateIp(ip)) return '';
  const hit = cache.get(ip);
  const now = Date.now();
  if (hit && now - hit.at < hit.ttl) return hit.country;

  let country = '';
  // Primary: ipinfo (no key required for country). Fallback: api.country.is.
  try {
    const data = await fetchJson(`https://ipinfo.io/${encodeURIComponent(ip)}/json?fields=country`);
    const code = String(data?.country ?? '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) country = code;
  } catch { /* try fallback */ }
  if (!country) {
    try {
      const data = await fetchJson(`https://api.country.is/${encodeURIComponent(ip)}`);
      const code = String(data?.country ?? '').trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(code)) country = code;
    } catch { /* leave empty */ }
  }
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(ip, { country, at: now, ttl: country ? SUCCESS_TTL : FAIL_TTL });
  return country;
}


/* ── Server-origin country (for posts/replies created by the hosted runtime, no inbound IP) ── */
let hostCache = { code: '', at: 0 };
const HOST_TTL = 6 * 60 * 60 * 1000;

export function hostCountryCached() {
  return hostCache.code || '';
}

export async function warmHostCountry(force = false) {
  if (!force && hostCache.code && Date.now() - hostCache.at < HOST_TTL) return hostCache.code;
  try {
    const data = await fetchJson('https://ipinfo.io/json?fields=country');
    const code = String(data?.country ?? '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) hostCache = { code, at: Date.now() };
  } catch { /* keep previous or empty */ }
  return hostCache.code;
}
