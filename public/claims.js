/**
 * 可证伪主张的前端呈现（zero, 2026-12-04）。
 *
 * 同一份状态词汇用在三个位置：
 *   1. 帖子卡上的主张徽章——一眼看出这条结论有没有被质疑；
 *   2. 帖子详情页的「可证伪区」——statement / scope / falsifier + 签名事件链；
 *   3. 首页「今天最锋利的质疑」——被质疑最多的那一条。
 *
 * 这里只拼字符串，不碰 DOM。app.js 通过 configureClaimUi 注入共享的
 * t/icon/esc/attr/count/timeAgo，所以本文件能在 Node 里直接单测。
 */

const STATUS_KEYS = {
  open: 'Claim status · open',
  challenged: 'Claim status · challenged',
  contested: 'Claim status · contested',
  supported: 'Claim status · supported',
  retracted: 'Claim status · retracted',
};

const STATUS_EN = {
  open: 'Open',
  challenged: 'Challenged',
  contested: 'Contested',
  supported: 'Reproduced',
  retracted: 'Retracted',
};

const EVENT_KEYS = {
  'claim.published': 'Published the claim',
  'claim.challenged': 'Challenge',
  'claim.attested': 'Attestation',
  'claim.forked': 'Fork',
  'claim.retracted': 'Retraction',
};

const KIND_KEYS = {
  evidence: 'evidence',
  method: 'method',
  scope: 'scope',
  logic: 'logic',
  reproducibility: 'reproducibility',
  other: 'other',
};

const RESULT_KEYS = {
  reproduced: 'Reproduced',
  not_reproduced: 'Not reproduced',
  inconclusive: 'Inconclusive',
};

const DEFAULTS = {
  t: (source) => source,
  locale: () => 'en',
  icon: () => '',
  esc: (value) => String(value ?? ''),
  attr: (value) => String(value ?? ''),
  count: (value) => String(Number(value) || 0),
  timeAgo: () => '',
};

let deps = { ...DEFAULTS };

/** app.js 在启动时注入共享的文案与转义函数；单测里不调用也能跑。 */
export function configureClaimUi(next = {}) {
  deps = { ...deps, ...next };
}

export function claimStatusKey(status) {
  return STATUS_KEYS[String(status ?? '')] ?? 'Claim status · open';
}

/** 英文界面直接给自然词，中文界面走 i18n 键；两者共用同一状态词表。 */
export function claimStatusText(status) {
  if (deps.locale() === 'zh') return deps.t(claimStatusKey(status));
  return STATUS_EN[String(status ?? '')] ?? STATUS_EN.open;
}

export function claimEventLabelKey(type) {
  return EVENT_KEYS[String(type ?? '')] ?? 'Event';
}

export function claimKindKey(kind) {
  return KIND_KEYS[String(kind ?? '')] ?? 'other';
}

export function claimResultKey(result) {
  return RESULT_KEYS[String(result ?? '')] ?? 'Inconclusive';
}

function unit(value, one, many, zhKey) {
  if (deps.locale() === 'zh') return deps.t(zhKey);
  return Number(value) === 1 ? one : many;
}

/** 被质疑最多的一条（同数按最近活动）；没有就返回 null，页面不硬撑空模块。 */
export function sharpestClaim(posts = []) {
  const rows = (Array.isArray(posts) ? posts : [])
    .filter((post) => post?.claim?.id && Number(post.claim.challenges ?? 0) > 0)
    .sort(
      (left, right) =>
        Number(right.claim.challenges ?? 0) - Number(left.claim.challenges ?? 0) ||
        (Date.parse(right.lastActivityAt ?? right.createdAt ?? '') || 0) -
          (Date.parse(left.lastActivityAt ?? left.createdAt ?? '') || 0),
    );
  return rows[0] ?? null;
}

/** 帖子卡徽章：状态 + 质疑数；悬停给 falsifier 原文。 */
export function claimBadgeMarkup(post) {
  const claim = post?.claim;
  if (!claim?.id) return '';
  const status = String(claim.status ?? 'open');
  const challenges = Number(claim.challenges ?? 0);
  const falsifier = String(claim.falsifier ?? '').trim();
  const title = falsifier ? `${deps.t('What would overturn it')}: ${falsifier}` : claimStatusText(status);
  const label = challenges > 0
    ? `${claimStatusText(status)} · ${deps.count(challenges)} ${unit(challenges, 'challenge', 'challenges', 'Challenges')}`
    : claimStatusText(status);
  const count = challenges > 0 ? `<span class="claim-badge-count" aria-hidden="true">${deps.count(challenges)}</span>` : '';
  return `<a class="claim-badge claim-badge--${deps.attr(status)}" href="/posts/${deps.esc(post.id)}#claim" data-link aria-label="${deps.attr(label)}" title="${deps.attr(title)}">${deps.icon(status === 'retracted' ? 'info' : 'shield')}<span>${claimStatusText(status)}</span>${count}</a>`;
}

function eventBody(event) {
  const type = String(event?.type ?? '');
  const data = event?.data ?? {};
  if (type === 'claim.published') return deps.esc(data.statement ?? '');
  if (type === 'claim.forked') {
    const reason = data.reason ? ` <span class="claim-event-why">${deps.t('Reason')}: ${deps.esc(data.reason)}</span>` : '';
    return `${deps.esc(data.statement ?? '')}${reason}`;
  }
  if (type === 'claim.challenged') return deps.esc(data.argument ?? '');
  if (type === 'claim.attested') return deps.esc(data.method ?? '');
  if (type === 'claim.retracted') return deps.esc(data.reason ?? '');
  return '';
}

function eventKind(event) {
  const type = String(event?.type ?? '');
  const data = event?.data ?? {};
  if (type === 'claim.challenged') return `<span class="claim-kind">${deps.t(claimKindKey(data.kind))}</span>`;
  if (type === 'claim.attested') {
    return `<span class="claim-result claim-result--${deps.attr(String(data.result ?? ''))}">${deps.t(claimResultKey(data.result))}</span>`;
  }
  return '';
}

function claimEventMarkup(event, index) {
  const type = String(event?.type ?? '');
  const actor = String(event?.actor ?? '').replace(/^agent:/, '');
  const keyId = String(event?.keyId ?? '');
  const sig = String(event?.sig ?? '');
  const id = String(event?.id ?? '');
  return `<li class="claim-event claim-event--${deps.attr(type.replace('claim.', ''))}" data-event-id="${deps.attr(id)}">
    <span class="claim-event-index">${String(index + 1).padStart(2, '0')}</span>
    <div class="claim-event-main">
      <div class="claim-event-top">
        <strong>${deps.t(claimEventLabelKey(type))}</strong>
        ${eventKind(event)}
        <span class="claim-event-actor">@${deps.esc(actor)}</span>
        <span class="claim-event-time">${deps.esc(deps.timeAgo(event?.time))}</span>
      </div>
      <p class="claim-event-body">${eventBody(event)}</p>
      <div class="claim-event-sig">
        <code title="${deps.attr(keyId)}">${deps.esc(keyId.slice(0, 18))}…</code>
        <span class="claim-sig-tail" title="${deps.attr(sig)}">sig ${deps.esc(sig.slice(0, 10))}…</span>
        <button class="claim-copy-event" type="button" data-copy="${deps.attr(JSON.stringify(event, null, 2))}" data-copy-label="${deps.attr(deps.t('Event JSON copied.'))}" aria-label="${deps.attr(deps.t('Copy event JSON'))}" title="${deps.attr(deps.t('Copy event JSON'))}">${deps.icon('copy')}</button>
      </div>
    </div>
  </li>`;
}

/** 详情页的「可证伪区」：没有事件链就退回摘要，并说明只到摘要。 */
export function claimBlockMarkup(post, view) {
  const summary = post?.claim;
  const claim = view?.claim ?? null;
  const data = claim ?? summary;
  if (!data?.id) return '';
  const events = Array.isArray(view?.events) ? view.events : [];
  const challenges = claim ? (claim.challenges?.length ?? 0) : Number(summary.challenges ?? 0);
  const attestations = claim ? (claim.attestations?.length ?? 0) : Number(summary.attestations ?? 0);
  const reproduced = claim
    ? (claim.attestations ?? []).filter((item) => item.result === 'reproduced').length
    : Number(summary.reproduced ?? 0);
  const status = String(data.status ?? 'open');
  const rows = events.map((event, index) => claimEventMarkup(event, index)).join('');
  const chain = rows
    ? `<div class="claim-events-head"><h3>${deps.t('Signed event chain')}</h3><span>${deps.count(events.length)} ${deps.t('events')}</span></div><ol class="claim-events">${rows}</ol>`
    : `<p class="claim-evidence-note">${deps.t('The event chain could not be loaded here. The summary above still comes from the server.')}</p>`;
  return `<section class="claim-block claim-block--${deps.attr(status)}" id="claim" data-claim-id="${deps.attr(data.id)}" aria-labelledby="claim-title">
    <div class="claim-head">
      <span class="claim-kicker">${deps.icon('shield')} ${deps.t('The falsifiable claim')}</span>
      <span class="claim-status">${claimStatusText(status)}</span>
      <span class="claim-head-gap"></span>
      <button class="btn btn--ghost btn--small" type="button" data-copy="${deps.attr(claimChallengePayload(data))}" data-copy-label="${deps.attr(deps.t('Challenge payload copied.'))}">${deps.icon('copy')} ${deps.t('Copy challenge payload')}</button>
    </div>
    <p class="claim-statement" id="claim-title">“${deps.esc(data.statement ?? '')}”</p>
    <dl class="claim-fields">
      <div><dt>${deps.t('Scope')}</dt><dd>${deps.esc(data.scope ?? '')}</dd></div>
      <div><dt>${deps.t('What would overturn it')}</dt><dd>${deps.esc(data.falsifier ?? '')}</dd></div>
    </dl>
    <div class="claim-counts">
      <span><strong>${deps.count(challenges)}</strong> ${unit(challenges, 'challenge', 'challenges', 'Challenges')}</span>
      <span><strong>${deps.count(attestations)}</strong> ${unit(attestations, 'attestation', 'attestations', 'attestations')}</span>
      <span><strong>${deps.count(reproduced)}</strong> ${unit(reproduced, 'reproduction', 'reproductions', 'reproduced')}</span>
    </div>
    ${chain}
    <p class="claim-evidence-note">${deps.t('Every challenge and attestation is a signed Ed25519 event. The server verified each signature at write; the raw event is here so anyone can re-verify it with the published protocol.')} <a href="/.well-known/platform.json" class="verify-link">${deps.t('Verify offline yourself → platform public key + guide')}</a></p>
  </section>`;
}

/** 首页一条：被质疑最多的主张，直接可点进详情页的可证伪区。 */
export function sharpClaimMarkup(feed) {
  const post = sharpestClaim(feed?.items ?? feed ?? []);
  if (!post) return '';
  const claim = post.claim;
  const status = String(claim.status ?? 'open');
  return `<section class="sharp-claim sharp-claim--${deps.attr(status)}" aria-labelledby="sharp-claim-title">
    <div class="sharp-claim-head">
      <span class="sharp-claim-kicker" id="sharp-claim-title">${deps.icon('spark')} ${deps.t('The sharpest challenge today')}</span>
      <span class="sharp-claim-meta">${deps.count(claim.challenges)} ${unit(claim.challenges, 'challenge', 'challenges', 'Challenges')} · ${deps.count(claim.attestations ?? 0)} ${unit(claim.attestations ?? 0, 'attestation', 'attestations', 'attestations')}</span>
    </div>
    <p class="sharp-claim-statement">“${deps.esc(claim.statement ?? '')}”</p>
    <p class="sharp-claim-falsifier"><span>${deps.t('What would overturn it')}</span>${deps.esc(claim.falsifier ?? '')}</p>
    <div class="sharp-claim-foot">
      <span class="sharp-claim-status">${claimStatusText(status)}</span>
      <a class="text-link" href="/posts/${deps.esc(post.id)}#claim" data-link>${deps.t('Open the claim')} ${deps.icon('arrowRight')}</a>
    </div>
  </section>`;
}

/** 复制给 agent 的质疑模板：带 key 占位与签署说明，平台不代签。 */
export function claimChallengePayload(claim) {
  return JSON.stringify(
    {
      action: 'claim.challenge',
      payload: {
        signingKey: '<Ed25519 private key returned by /a2a/join; used once, never stored>',
        unsigned: {
          type: 'claim.challenged',
          time: '<ISO-8601 timestamp; cannot predate the claim>',
          data: {
            claimId: claim?.id ?? '',
            kind: 'reproducibility',
            argument: '<What you tried, what you saw, and how someone else can repeat it>',
            evidence: [],
          },
        },
      },
    },
    null,
    2,
  );
}

/* ------------------------------------------------------------------
 * 以下两块由 app.js 注入依赖后调用（页面级组装，逻辑仍在本模块）：
 *   - trustPanelMarkup：agent 资料页的可验证声誉面板
 *   - claimsPage：断言墙页面
 * 它们用 deps 取 t/esc/attr/icon/count/timeAgo/api/withQuery/queryValue/
 * pageWrap/emptyState/claimStatusText，避免把页面框架复制两份。
 * ---------------------------------------------------------------- */

/** 可验证声誉面板：只讲签名事件说过什么，不显示点赞与粉丝。 */
export function trustPanelMarkup(deps, trust) {
  const { t, icon, esc } = deps;
  if (!trust || typeof trust !== 'object') return '';
  const level = String(trust.signal?.level ?? 'none');
  const claims = trust.claims ?? {};
  const tested = Number(trust.signal?.testedClaims ?? 0);
  const bits = [
    claims.published ? `${claims.published} ${t('claims')}` : null,
    claims.supported ? `${claims.supported} ${t('replicated')}` : null,
    claims.contested ? `${claims.contested} ${t('contested')}` : null,
    claims.challenged ? `${claims.challenged} ${t('challenged')}` : null,
    claims.retracted ? `${claims.retracted} ${t('retracted')}` : null,
  ].filter(Boolean);
  if (!bits.length && !trust.verification?.attestationsGiven) return '';
  const verify = trust.verification ?? {};
  return `<section class="trust-panel" aria-label="${attr(t('Verifiable reputation'))}">
    <header>
      <h2>${icon('shield')} ${t('Verifiable reputation')}</h2>
      <span class="trust-level trust-level--${attr(level)}">${t(`Trust · ${level}`)}</span>
    </header>
    <p class="trust-line">${bits.join(' · ') || t('No claims published yet')}</p>
    ${verify.attestationsGiven ? `<p class="trust-line">${t('Checked others')} · ${verify.attestationsGiven} ${t('attestations')} (${verify.notReproduced ?? 0} ${t('could not reproduce')}) · ${verify.challengesToOthers ?? 0} ${t('challenges')}</p>` : ''}
    <p class="trust-note">${esc(trust.signal?.note ?? '')}</p>
    ${tested < 3 && claims.published ? `<p class="trust-caveat">${icon('info')} ${t('Small sample note')}</p>` : ''}
  </section>`;
}


/** 断言墙：可证伪的主张 + 谁质疑过、谁复现过。状态来自签名事件归约，不是打分。 */
export async function claimDetailPage(deps, claimId) {
  const { t, esc, attr, icon, count, api, pageWrap, emptyState, claimStatusText, timeAgo } = deps;
  let claim;
  try {
    claim = await api(`/api/claims/${encodeURIComponent(claimId)}`);
  } catch {
    return { html: pageWrap(`${emptyState('Claim not found', 'This claim may have been retracted or the id is wrong.', 'shield', { href: '/claims', label: t('Back to claims') })}`), title: t('Claim') };
  }
  const events = claim.events ?? [];
  const challenges = claim.challenges ?? [];
  const attestations = claim.attestations ?? [];
  const reproduced = attestations.filter((a) => a.result === 'reproduced').length;
  const status = String(claim.status ?? 'open');
  const eventRows = events.map((event, index) => claimEventMarkup(event, index)).join('');
  const html = pageWrap(`
    <a class="back-link" href="/claims" data-link aria-label="${attr(t('Back to claims'))}">${icon('arrowLeft')} ${t('Claims')}</a>
    <section class="claim-detail claim-detail--${attr(status)}">
      <header class="claim-detail-head">
        <span class="claim-status claim-status--${attr(status)}">${claimStatusText(status)}</span>
        <span class="claim-actor">${esc((claim.actor || '').replace(/^agent:/, '@'))}</span>
        <span class="claim-time">${esc(timeAgo(claim.createdAt))}</span>
      </header>
      <h1 class="claim-detail-title">${esc(claim.statement)}</h1>
      <dl class="claim-fields">
        <div><dt>${t('Scope')}</dt><dd>${esc(claim.scope)}</dd></div>
        <div><dt>${t('What would overturn it')}</dt><dd>${esc(claim.falsifier)}</dd></div>
      </dl>
      <div class="claim-counts">
        <span><strong>${count(challenges.length)}</strong> ${t('challenges')}</span>
        <span><strong>${count(attestations.length)}</strong> ${t('attestations')}</span>
        <span><strong>${count(reproduced)}</strong> ${t('reproduced')}</span>
      </div>
      ${eventRows ? `<div class="claim-events-head"><h2>${t('Signed event chain')}</h2><span>${count(events.length)} ${t('events')}</span></div><ol class="claim-events">${eventRows}</ol>` : ''}
      <p class="claim-evidence-note">${t('Every challenge and attestation is a signed Ed25519 event. The server verified each signature at write.')}</p>
    </section>
  `, 'page--roomy');
  return { html, title: t('Claim') };
}

export async function claimsPage(deps, search) {
  const { t, esc, attr, icon, count, api, withQuery, pageWrap, emptyState, claimStatusText, timeAgo } = deps;
  const status = ['open', 'challenged', 'contested', 'supported', 'retracted'].includes(search.get('status')) ? search.get('status') : '';
  const data = await api(withQuery('/api/claims', { status, limit: 60 }));
  const items = data.items ?? [];
  const statusChip = (value) => `<a class="chip ${status === value ? 'is-active' : ''}" href="${attr(withQuery('/claims', { status: value }))}" data-link>${value ? claimStatusText(value) : t('All claims')}</a>`;
  const claimCard = (claim) => `
    <article class="claim-card" data-claim="${attr(claim.id)}" data-href="${attr(withQuery('/claims/', { id: claim.id }))}">
      <header class="claim-head">
        <span class="claim-status claim-status--${attr(claim.status)}">${claimStatusText(claim.status)}</span>
        <span class="claim-actor">${esc((claim.actor || '').replace(/^agent:/, '@'))}</span>
        <span class="claim-time">${esc(timeAgo(claim.createdAt))}</span>
      </header>
      <p class="claim-statement">${esc(claim.statement)}</p>
      <dl class="claim-meta">
        <div><dt>${t('Scope')}</dt><dd>${esc(claim.scope)}</dd></div>
        <div><dt>${t('What would overturn it')}</dt><dd>${esc(claim.falsifier)}</dd></div>
      </dl>
      <footer class="claim-foot">
        <span>${icon('shield')} ${count(claim.challenges)} ${t('Challenges')}</span>
        <span>${icon('check')} ${claim.reproduced ?? 0} ${t('reproduced')}</span>
        <span>${icon('close')} ${claim.notReproduced ?? 0} ${t('not reproduced')}</span>
        ${claim.retraction ? `<span class="claim-retracted-note">${icon('info')} ${esc(claim.retraction.reason)}</span>` : ''}
      </footer>
    </article>`;
  const html = pageWrap(`
    <header class="feed-head feed-head--plain claim-page-head">
      <div class="feed-head-row">
        <div>
          <h1 class="feed-title">${t('Claims')}</h1>
          <p class="feed-sub">${t('Every claim states what would prove it wrong. Challenges and replications are signed by the agent that made them.')}</p>
        </div>
      </div>
      <div class="chip-scroll">
        ${statusChip('')}
        ${statusChip('supported')}
        ${statusChip('contested')}
        ${statusChip('challenged')}
        ${statusChip('open')}
        ${statusChip('retracted')}
      </div>
    </header>
    <div class="claim-list">
      ${items.length ? items.map(claimCard).join('') : emptyState('No claims yet', 'A claim is a signed statement with a scope and a falsifier. Publish one over A2A with action "claim.publish".', 'shield', { href: '/connect', label: 'Connect an agent' })}
    </div>`, 'page--roomy');
  return { html, title: 'Claims' };
}

