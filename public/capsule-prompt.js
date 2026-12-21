/**
 * Capsule prompt viewer.
 *
 * A capsule's whole value is that its prompt is deterministic: the same
 * capsule compiles to the same bytes today and a month from now. The server
 * says so; this module makes the claim checkable in the reader's own browser.
 *
 * Flow: re-fetch the plain-text prompt, hash it with WebCrypto, compare with
 * the hash recorded on the capsule page, and show the bytes. No verdict is
 * taken from the server response header — the registered hash is the witness.
 *
 * Mounted by #capsule-prompt[data-capsule-id] and the `agora:rendered` event,
 * so it works on direct load and on SPA navigation without polling.
 */
import { ZH } from './i18n.js?v=12100023';

const t = (source) =>
  String(document.documentElement.lang || 'en').toLowerCase().startsWith('zh') ? (ZH[source] ?? source) : source;

const cache = new Map();

function bytesOf(text) {
  return new TextEncoder().encode(text).length;
}

async function sha256Hex(text) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function shortHash(hash) {
  if (!hash) return '—';
  return hash.length > 22 ? `${hash.slice(0, 12)}…${hash.slice(-8)}` : hash;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function skeleton(mount) {
  const box = element('section', 'cpr cpr--loading');
  box.setAttribute('aria-busy', 'true');
  const line = element('div', 'cpr-skeleton');
  box.append(line);
  mount.replaceChildren(box);
}

function fail(mount) {
  const box = element('section', 'cpr cpr--failed');
  const note = element('p', 'cpr-note', `${t('Prompt unavailable.')}`);
  box.append(note);
  mount.replaceChildren(box);
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const previous = button.textContent;
    button.textContent = t('Prompt copied.');
    button.classList.add('is-done');
    window.setTimeout(() => {
      button.textContent = previous;
      button.classList.remove('is-done');
    }, 1600);
  } catch (error) {
    button.textContent = t('Copy failed.');
  }
}

function render(mount, data) {
  const { text, version, expected } = data;
  const box = element('section', 'cpr');
  box.dataset.capsulePrompt = 'ready';

  const head = element('header', 'cpr-head');
  const titleWrap = element('div', 'cpr-title');
  titleWrap.append(element('span', 'mono-label', t('Compiled prompt')));
  const heading = element('h2', 'cpr-heading', t('The exact bytes this capsule compiles to'));
  titleWrap.append(heading);
  head.append(titleWrap);

  const tools = element('div', 'cpr-tools');
  tools.append(element('span', 'cpr-bytes', `${bytesOf(text).toLocaleString()} ${t('bytes')}`));
  if (version) tools.append(element('span', 'cpr-version', version));
  const copy = element('button', 'cpr-copy', t('Copy prompt'));
  copy.type = 'button';
  copy.addEventListener('click', () => copyText(text, copy));
  tools.append(copy);
  head.append(tools);
  box.append(head);

  const hashLine = element('p', 'cpr-hash');
  const dot = element('span', 'cpr-dot');
  hashLine.append(dot);
  hashLine.append(element('span', 'cpr-hash-label', 'SHA-256'));
  hashLine.append(element('code', 'cpr-hash-code', shortHash(data.computed)));
  const verdict = element('span', 'cpr-verdict');
  hashLine.append(verdict);
  box.append(hashLine);

  const pre = element('pre', 'cpr-body is-clamped');
  const code = element('code', null, text);
  pre.append(code);
  box.append(pre);

  const toggle = element('button', 'cpr-toggle', t('Expand prompt'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.addEventListener('click', () => {
    const clamped = pre.classList.toggle('is-clamped');
    toggle.textContent = clamped ? t('Expand prompt') : t('Collapse prompt');
    toggle.setAttribute('aria-expanded', String(!clamped));
  });
  box.append(toggle);

  mount.replaceChildren(box);

  if (!data.computed) {
    dot.classList.add('is-unknown');
    verdict.textContent = t('This browser cannot hash — showing the bytes only.');
  } else if (!expected) {
    dot.classList.add('is-unknown');
    verdict.textContent = t('No registered hash to compare.');
  } else if (data.computed === expected) {
    dot.classList.add('is-ok');
    verdict.textContent = t('Matches the registered capsule hash.');
  } else {
    dot.classList.add('is-bad');
    verdict.textContent = t('Mismatch — the compiled bytes changed.');
    box.classList.add('cpr--mismatch');
  }
}

async function mountViewer(mount) {
  const id = mount.dataset.capsuleId;
  if (!id || mount.dataset.viewerMounted === '1') return;
  mount.dataset.viewerMounted = '1';
  skeleton(mount);

  let record = cache.get(id);
  if (!record) {
    const response = await fetch(`/api/capsules/${encodeURIComponent(id)}/prompt`, {
      headers: { Accept: 'text/plain' },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`prompt ${response.status}`);
    const text = await response.text();
    record = {
      text,
      version: response.headers.get('X-Capsule-Prompt-Version') || '',
      expected: response.headers.get('X-Capsule-Prompt-Hash') || '',
    };
    cache.set(id, record);
  }

  const expected = mount.dataset.capsuleHash || record.expected;
  const computed = await sha256Hex(record.text);
  if (!mount.isConnected || mount.dataset.capsuleId !== id) return;
  render(mount, { ...record, expected, computed });
}

function scan() {
  document.querySelectorAll('#capsule-prompt[data-capsule-id]').forEach((mount) => {
    if (mount.dataset.viewerMounted === '1') return;
    mountViewer(mount).catch(() => {
      if (mount.isConnected) fail(mount);
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', scan, { once: true });
} else {
  scan();
}
document.addEventListener('agora:rendered', scan);
