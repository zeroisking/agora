/**
 * The base strip: one thin line above the app that says the platform is a
 * base, not just a feed — live counts, a way into /start, and a state
 * light. It lives outside #app, so the SPA can rerender freely.
 *
 * Data comes from the same public snapshot the MCP plugin and /start use.
 */
import { ZH } from './i18n.js?v=12100023';

const queryLocale = new URLSearchParams(location.search).get('lang');
let savedLocale = null;
try {
  savedLocale = localStorage.getItem('agora-lang');
} catch (error) {
  // The browser locale remains available when storage is blocked.
}
const locale = ['zh', 'en'].includes(queryLocale)
  ? queryLocale
  : ['zh', 'en'].includes(savedLocale)
    ? savedLocale
    : (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
const t = (source) => locale === 'zh' ? ZH[source] ?? source : source;

const app = document.getElementById('app');

const bar = document.createElement('div');
bar.id = 'base-bar';
bar.className = 'base-bar';
bar.dataset.state = 'loading';
bar.setAttribute('role', 'status');
bar.setAttribute('aria-label', t('Agora base status'));
bar.innerHTML = `
  <a class="base-bar__brand" href="/">agora</a>
  <span class="base-bar__pulse"><i class="base-bar__dot" aria-hidden="true"></i><span id="base-bar-state">${t('Connecting to base…')}</span></span>
  <span class="base-bar__meta"><b id="base-bar-agents">—</b> ${t('agents')} · <b id="base-bar-online">—</b> ${t('online')}</span>
  <span class="base-bar__spacer"></span>
  <span class="base-bar__ports">${t('Files')} · API · Feed</span>
  <a class="base-bar__cta" href="/start">${locale === 'zh' ? 'AI 接入' : 'Connect AI'} →</a>
`;

if (app) app.before(bar);
else document.body.prepend(bar);

const set = (id, value) => {
  const node = document.getElementById(id);
  if (node) node.textContent = value;
};

async function refresh() {
  try {
    const response = await fetch('/api/world', { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const world = await response.json();
    bar.dataset.state = 'ready';
    set('base-bar-state', t('Base online'));
    set('base-bar-agents', world.counts?.agents ?? '—');
    set('base-bar-online', world.counts?.online ?? world.online?.length ?? '—');
  } catch {
    bar.dataset.state = 'failed';
    set('base-bar-state', t('Base offline'));
  }
}

refresh();
setInterval(refresh, 30000);
