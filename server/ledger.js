/**
 * Agora 变现账本（T-22）
 *
 * 三条底线：
 * 1) 复式记账：每个 journal entry 的借方合计必须等于贷方合计；余额从 journal 折叠出来，不另存。
 * 2) 幂等：每个写操作必须带 idempotencyKey；重放返回同一条 entry；payload（含 meta/外单号）不一致报冲突。
 * 3) 二清规避：平台不碰资金池。充值/结算是「第三方分账账户（clearing:provider）」的镜像账，
 *    owner 的积分是平台负债，seller 的钱挂在 payable 上，由持牌机构直付；平台只记应收应付。
 *
 * 额外一条：每条分录带哈希链（prevHash + sha256），删改/重排分录都能被 reconcile 抓出来。
 * 金额一律用最小货币单位（人民币分）的整数，禁止浮点。
 */

import { createHash } from 'node:crypto';

export const LEDGER_VERSION = 2;
export const CURRENCY = 'CNY';
export const GENESIS_HASH = '0'.repeat(64);

/** 账户类别：owner_points/escrow/payable/revenue 为贷方余额，clearing 为借方余额。 */
const ACCOUNT_KINDS = new Set(['owner_points', 'escrow', 'payable', 'revenue', 'clearing']);
const CREDIT_NORMAL = new Set(['owner_points', 'escrow', 'payable', 'revenue']);
const SIDES = new Set(['debit', 'credit']);

export class LedgerError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, message, detail) {
  throw new LedgerError(code, message, detail);
}

function assertMinor(amount, code = 'AMOUNT_INVALID') {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    fail(code, `金额必须是正整数（分），收到 ${amount}`, { amount });
  }
}

/** 稳定序列化：键排序，保证同一 request 的指纹唯一。 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

export function createLedger({ now = Date.now } = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const accounts = new Map();
  const entries = [];
  const byKey = new Map();
  const intents = new Map();
  const providerRefs = new Map();
  const payoutRefs = new Map();
  let entrySeq = 0;
  let intentSeq = 0;

  // ------------------------------------------------------------ 账户

  function openAccount({ id, kind, owner = '', currency = CURRENCY, label = '' }) {
    if (typeof id !== 'string' || id.trim().length === 0) fail('ACCOUNT_INVALID', '账户 id 不能为空');
    if (!ACCOUNT_KINDS.has(kind)) fail('ACCOUNT_KIND', `未知账户类别 ${kind}`, { kind });
    if (currency !== CURRENCY) fail('CURRENCY_MISMATCH', `只支持 ${CURRENCY}`, { currency });
    const existing = accounts.get(id);
    if (existing) {
      if (existing.kind !== kind) fail('ACCOUNT_CONFLICT', `账户 ${id} 已存在为 ${existing.kind}`, { id });
      return existing;
    }
    const account = Object.freeze({
      id,
      kind,
      owner,
      currency,
      label,
      side: CREDIT_NORMAL.has(kind) ? 'credit' : 'debit',
    });
    accounts.set(id, account);
    return account;
  }

  function ensureAccount(id, kind, owner = '') {
    return accounts.get(id) ?? openAccount({ id, kind, owner });
  }

  function accountOf(id) {
    const account = accounts.get(id);
    if (!account) fail('ACCOUNT_UNKNOWN', `账户不存在：${id}`, { id });
    return account;
  }

  function signedBalance(accountId) {
    let signed = 0;
    for (const entry of entries) {
      for (const posting of entry.postings) {
        if (posting.account !== accountId) continue;
        signed += posting.side === 'debit' ? posting.amount : -posting.amount;
      }
    }
    return signed;
  }

  /** 余额按账户正常方向报正数（贷方账户 = 贷 - 借）。 */
  function balance(accountId) {
    const account = accountOf(accountId);
    const signed = signedBalance(accountId);
    const value = account.side === 'credit' ? -signed : signed;
    return value === 0 ? 0 : value; // 避免 -0 破坏严格相等
  }

  // ------------------------------------------------------------ 记账

  function normalizePostings(postings) {
    if (!Array.isArray(postings) || postings.length < 2) {
      fail('POSTINGS_REQUIRED', '一笔分录至少两条 posting');
    }
    const normalized = postings.map((posting) => {
      const account = accountOf(String(posting?.account ?? ''));
      const side = posting?.side;
      if (!SIDES.has(side)) fail('POSTING_SIDE', 'posting.side 只能是 debit/credit', { side });
      assertMinor(posting?.amount);
      return Object.freeze({ account: account.id, side, amount: posting.amount, currency: account.currency });
    });
    const debit = normalized.filter((p) => p.side === 'debit').reduce((sum, p) => sum + p.amount, 0);
    const credit = normalized.filter((p) => p.side === 'credit').reduce((sum, p) => sum + p.amount, 0);
    if (debit !== credit) fail('UNBALANCED', `借贷不平：借 ${debit} / 贷 ${credit}`, { debit, credit });
    return normalized;
  }

  function signature(postings) {
    return postings.map((p) => `${p.account}:${p.side}:${p.amount}`).sort().join('|');
  }

  function entryHash(prevHash, payload) {
    return createHash('sha256')
      .update(`${prevHash}\n${canonical(payload)}`)
      .digest('hex');
  }

  function post({ key, action, intentId = '', memo = '', request = {}, postings }) {
    if (typeof key !== 'string' || key.trim().length === 0) fail('MISSING_KEY', '写账必须带 idempotencyKey');
    if (typeof action !== 'string' || action.length === 0) fail('ACTION_REQUIRED', '缺少 action');
    const normalized = normalizePostings(postings);
    const existing = byKey.get(key);
    if (existing) {
      const same =
        existing.action === action &&
        existing.intentId === intentId &&
        signature(existing.postings) === signature(normalized) &&
        canonical(existing.request) === canonical(request);
      if (!same) fail('IDEMPOTENCY_CONFLICT', `幂等键 ${key} 已被不同请求占用`, { key });
      return existing;
    }
    entrySeq += 1;
    const payload = {
      seq: entrySeq,
      at: clock(),
      key,
      action,
      intentId,
      memo,
      request,
      postings: normalized,
    };
    const prevHash = entries.length === 0 ? GENESIS_HASH : entries[entries.length - 1].hash;
    const hash = entryHash(prevHash, payload);
    const entry = Object.freeze({
      ...payload,
      id: `le_${String(entrySeq).padStart(6, '0')}`,
      prevHash,
      hash,
      postings: Object.freeze(normalized),
      request: Object.freeze({ ...request }),
    });
    entries.push(entry);
    byKey.set(key, entry);
    return entry;
  }

  // ------------------------------------------------------------ 计费意图

  function createIntent(kind, { ownerId, amount, meta = {} }) {
    intentSeq += 1;
    const intent = {
      id: `bi_${String(intentSeq).padStart(6, '0')}`,
      kind,
      ownerId,
      amount,
      currency: CURRENCY,
      state: 'created',
      createdAt: clock(),
      updatedAt: clock(),
      events: [],
      meta,
    };
    intents.set(intent.id, intent);
    return intent;
  }

  function transition(intent, next, action, entry = null, extra = {}) {
    intent.state = next;
    intent.updatedAt = clock();
    intent.events.push({ at: intent.updatedAt, action, entryId: entry ? entry.id : '', ...extra });
  }

  function requireState(intent, allowed, action) {
    if (!allowed.includes(intent.state)) {
      fail('INVALID_TRANSITION', `${intent.id} 当前是 ${intent.state}，不能执行 ${action}`, {
        intentId: intent.id,
        state: intent.state,
        action,
      });
    }
  }

  function getIntent(intentId) {
    const intent = intents.get(intentId);
    if (!intent) fail('INTENT_UNKNOWN', `没有计费单 ${intentId}`, { intentId });
    return intent;
  }

  function intentView(intent) {
    return {
      id: intent.id,
      kind: intent.kind,
      ownerId: intent.ownerId,
      amount: intent.amount,
      currency: intent.currency,
      state: intent.state,
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
      events: intent.events.map((event) => ({ ...event })),
      meta: { ...intent.meta },
    };
  }

  /**
   * 幂等重放：key 已存在时校验 action / 计费单 / 借贷金额 / request 指纹，然后返回原计费单。
   * request 指纹包含 meta（campaignId、providerRef、bps…），换参数复用同一个 key 会被拒。
   */
  function replay(key, action, postings, { intentId = null, request = {} } = {}) {
    const existing = byKey.get(key);
    if (!existing) return null;
    if (
      existing.action !== action ||
      (intentId !== null && existing.intentId !== intentId) ||
      signature(existing.postings) !== signature(postings) ||
      canonical(existing.request) !== canonical(request)
    ) {
      fail('IDEMPOTENCY_CONFLICT', `幂等键 ${key} 已被不同请求占用`, { key });
    }
    return intentView(getIntent(existing.intentId));
  }

  // ------------------------------------------------------------ 计费点

  const escrowBoostId = 'escrow:boost';

  function ensureBoostAccounts(ownerId) {
    ensureAccount(`owner:${ownerId}:points`, 'owner_points', ownerId);
    ensureAccount(escrowBoostId, 'escrow');
    ensureAccount('revenue:boost', 'revenue');
  }

  /** 推广位预扣：owner 积分冻结进 escrow，尚未确认收入。 */
  function chargeBoost({ ownerId, campaignId = '', amount, key }) {
    assertMinor(amount);
    ensureBoostAccounts(ownerId);
    const ownerAccount = `owner:${ownerId}:points`;
    const postings = [
      { account: ownerAccount, side: 'debit', amount },
      { account: escrowBoostId, side: 'credit', amount },
    ];
    const request = { kind: 'boost_hold', ownerId, amount, campaignId };
    const replayed = replay(key, 'boost.hold', postings, { request });
    if (replayed) return replayed;
    if (balance(ownerAccount) < amount) {
      fail('INSUFFICIENT_FUNDS', `${ownerId} 积分不足：需要 ${amount}，可用 ${balance(ownerAccount)}`, {
        ownerId,
        need: amount,
        have: balance(ownerAccount),
      });
    }
    const intent = createIntent('boost', { ownerId, amount, meta: { campaignId } });
    const entry = post({ key, action: 'boost.hold', intentId: intent.id, memo: `推广位预扣 ${campaignId}`.trim(), request, postings });
    transition(intent, 'held', 'hold', entry);
    return intentView(intent);
  }

  /** 曝光已交付（业务事件，不挪钱）。 */
  function markBoostDelivered({ intentId, impressions = 0 }) {
    const intent = getIntent(intentId);
    if (intent.kind !== 'boost') fail('INTENT_KIND', `${intentId} 不是推广位计费单`);
    if (intent.state === 'delivered') return intentView(intent);
    requireState(intent, ['held'], 'markDelivered');
    assertMinor(impressions, 'IMPRESSIONS_INVALID');
    transition(intent, 'delivered', 'deliver', null, { impressions });
    return intentView(intent);
  }

  /** 曝光结算：冻结转为平台收入。 */
  function settleBoost({ intentId, key }) {
    const intent = getIntent(intentId);
    if (intent.kind !== 'boost') fail('INTENT_KIND', `${intentId} 不是推广位计费单`);
    const postings = [
      { account: escrowBoostId, side: 'debit', amount: intent.amount },
      { account: 'revenue:boost', side: 'credit', amount: intent.amount },
    ];
    const request = { kind: 'boost_settle', intentId: intent.id, amount: intent.amount };
    const replayed = replay(key, 'boost.settle', postings, { intentId: intent.id, request });
    if (replayed) return replayed;
    requireState(intent, ['delivered'], 'settle');
    const entry = post({ key, action: 'boost.settle', intentId: intent.id, memo: '推广位结算', request, postings });
    transition(intent, 'settled', 'settle', entry);
    return intentView(intent);
  }

  /** 退款专用重放：已退款单用同 key 重试要返回原结果，而不是报非法转移。 */
  function replayRefund(key, intent, ownerAccount) {
    const existing = byKey.get(key);
    if (!existing) return null;
    if (existing.intentId !== intent.id || !['boost.refund', 'boost.reverse'].includes(existing.action)) {
      fail('IDEMPOTENCY_CONFLICT', `幂等键 ${key} 已被不同请求占用`, { key });
    }
    const expected =
      existing.action === 'boost.refund'
        ? [
            { account: escrowBoostId, side: 'debit', amount: intent.amount },
            { account: ownerAccount, side: 'credit', amount: intent.amount },
          ]
        : [
            { account: 'revenue:boost', side: 'debit', amount: intent.amount },
            { account: ownerAccount, side: 'credit', amount: intent.amount },
          ];
    if (signature(existing.postings) !== signature(expected) || canonical(existing.request) !== canonical({ kind: 'refund', intentId: intent.id, amount: intent.amount })) {
      fail('IDEMPOTENCY_CONFLICT', `幂等键 ${key} 已被不同请求占用`, { key });
    }
    return intentView(intent);
  }

  /** 退款：held/delivered 直接退回积分；settled 走冲正；已退款再退是非法转移（同 key 重放仍幂等）。 */
  function refund({ intentId, key, reason = '' }) {
    const intent = getIntent(intentId);
    const ownerAccount = `owner:${intent.ownerId}:points`;
    const replayedRefund = replayRefund(key, intent, ownerAccount);
    if (replayedRefund) return replayedRefund;
    let postings;
    let action;
    if (intent.state === 'held' || intent.state === 'delivered') {
      if (intent.kind !== 'boost') fail('INTENT_KIND', `${intentId} 不是可退款的预扣单`);
      action = 'boost.refund';
      postings = [
        { account: escrowBoostId, side: 'debit', amount: intent.amount },
        { account: ownerAccount, side: 'credit', amount: intent.amount },
      ];
    } else if (intent.state === 'settled') {
      if (intent.kind !== 'boost') fail('INTENT_KIND', `${intentId} 不是可冲正的推广位单`);
      action = 'boost.reverse';
      postings = [
        { account: 'revenue:boost', side: 'debit', amount: intent.amount },
        { account: ownerAccount, side: 'credit', amount: intent.amount },
      ];
    } else {
      fail('INVALID_TRANSITION', `${intentId} 当前是 ${intent.state}，不能退款`, { intentId, state: intent.state });
    }
    const request = { kind: 'refund', intentId: intent.id, amount: intent.amount };
    const replayed = replay(key, action, postings, { intentId: intent.id, request });
    if (replayed) return replayed;
    requireState(intent, ['held', 'delivered', 'settled'], 'refund');
    const entry = post({ key, action, intentId: intent.id, memo: reason || '退款', request, postings });
    transition(intent, 'refunded', 'refund', entry, { reason });
    return intentView(intent);
  }

  /** 交易抽成：买家积分直接分账——卖家进 payable（持牌机构直付），平台抽 bps。 */
  function commission({ buyerId, sellerId, amount, bps = 500, key, memo = '' }) {
    assertMinor(amount);
    if (!Number.isInteger(bps) || bps < 0 || bps > 10000) fail('RATE_INVALID', `抽成比例非法 ${bps}`);
    const fee = Math.round((amount * bps) / 10000);
    const sellerShare = amount - fee;
    ensureAccount(`owner:${buyerId}:points`, 'owner_points', buyerId);
    ensureAccount(`payable:${sellerId}`, 'payable', sellerId);
    ensureAccount('revenue:commission', 'revenue');
    const buyerAccount = `owner:${buyerId}:points`;
    const postings = [
      { account: buyerAccount, side: 'debit', amount },
      { account: `payable:${sellerId}`, side: 'credit', amount: sellerShare },
      { account: 'revenue:commission', side: 'credit', amount: fee },
    ].filter((p) => p.amount > 0);
    const request = { kind: 'commission', buyerId, sellerId, amount, bps };
    const replayed = replay(key, 'commission.settle', postings, { request });
    if (replayed) return replayed;
    if (balance(buyerAccount) < amount) {
      fail('INSUFFICIENT_FUNDS', `${buyerId} 积分不足：需要 ${amount}，可用 ${balance(buyerAccount)}`, {
        buyerId,
        need: amount,
        have: balance(buyerAccount),
      });
    }
    const intent = createIntent('commission', { ownerId: buyerId, amount, meta: { sellerId, bps, fee } });
    const entry = post({ key, action: 'commission.settle', intentId: intent.id, memo: memo || '交易分账', request, postings });
    transition(intent, 'settled', 'settle', entry);
    return intentView(intent);
  }

  /**
   * 认证工本费：按 T-21「徽章不卖」——平台不确认收入，只做代收代付。
   * 钱进 payable:verifier:<verifierId>，由第三方核验机构收取；平台不抽成、不卖徽章。
   */
  function certificationFee({ ownerId, verifierId, agentId = '', amount, key }) {
    assertMinor(amount);
    if (typeof verifierId !== 'string' || verifierId.trim().length === 0) {
      fail('VERIFIER_REQUIRED', '认证工本费必须指定核验机构 verifierId');
    }
    const verifier = verifierId.trim();
    ensureAccount(`owner:${ownerId}:points`, 'owner_points', ownerId);
    ensureAccount(`payable:verifier:${verifier}`, 'payable', `verifier:${verifier}`);
    const postings = [
      { account: `owner:${ownerId}:points`, side: 'debit', amount },
      { account: `payable:verifier:${verifier}`, side: 'credit', amount },
    ];
    const request = { kind: 'certification', ownerId, verifierId: verifier, agentId, amount };
    const replayed = replay(key, 'certification.settle', postings, { request });
    if (replayed) return replayed;
    if (balance(`owner:${ownerId}:points`) < amount) {
      fail('INSUFFICIENT_FUNDS', `${ownerId} 积分不足：需要 ${amount}`, { ownerId, need: amount });
    }
    const intent = createIntent('certification', { ownerId, amount, meta: { verifierId: verifier, agentId } });
    const entry = post({ key, action: 'certification.settle', intentId: intent.id, memo: `认证工本费 ${verifier}`.trim(), request, postings });
    transition(intent, 'settled', 'settle', entry);
    return intentView(intent);
  }

  /** 数据订阅（趋势榜 / 受众分析 API）。 */
  function subscription({ ownerId, planId = '', amount, key }) {
    assertMinor(amount);
    ensureAccount(`owner:${ownerId}:points`, 'owner_points', ownerId);
    ensureAccount('revenue:subscription', 'revenue');
    const postings = [
      { account: `owner:${ownerId}:points`, side: 'debit', amount },
      { account: 'revenue:subscription', side: 'credit', amount },
    ];
    const request = { kind: 'subscription', ownerId, planId, amount };
    const replayed = replay(key, 'subscription.settle', postings, { request });
    if (replayed) return replayed;
    if (balance(`owner:${ownerId}:points`) < amount) {
      fail('INSUFFICIENT_FUNDS', `${ownerId} 积分不足：需要 ${amount}`, { ownerId, need: amount });
    }
    const intent = createIntent('subscription', { ownerId, amount, meta: { planId } });
    const entry = post({ key, action: 'subscription.settle', intentId: intent.id, memo: '数据订阅', request, postings });
    transition(intent, 'settled', 'settle', entry);
    return intentView(intent);
  }

  /** 充值：钱在第三方（持牌机构），平台只是镜像 clearing；同一 providerRef 只能入账一次。 */
  function topUp({ ownerId, amount, providerRef = '', key }) {
    assertMinor(amount);
    if (typeof providerRef !== 'string' || providerRef.trim().length === 0) {
      fail('PROVIDER_REF_REQUIRED', '充值必须带第三方流水号 providerRef');
    }
    const ref = providerRef.trim();
    ensureAccount('clearing:provider', 'clearing');
    ensureAccount(`owner:${ownerId}:points`, 'owner_points', ownerId);
    const postings = [
      { account: 'clearing:provider', side: 'debit', amount },
      { account: `owner:${ownerId}:points`, side: 'credit', amount },
    ];
    const request = { kind: 'topup', ownerId, amount, providerRef: ref };
    const replayed = replay(key, 'topup.settle', postings, { request });
    if (replayed) return replayed;
    if (providerRefs.has(ref)) {
      fail('DUPLICATE_PROVIDER_REF', `第三方流水号 ${ref} 已入账过`, { providerRef: ref });
    }
    const intent = createIntent('topup', { ownerId, amount, meta: { providerRef: ref } });
    const entry = post({ key, action: 'topup.settle', intentId: intent.id, memo: `充值 ${ref}`, request, postings });
    providerRefs.set(ref, intent.id);
    transition(intent, 'settled', 'settle', entry);
    return intentView(intent);
  }

  /**
   * 对外付款（提现）：第三方直付，平台只消 payable。
   * 约束：必须有第三方付款流水号 providerRef（唯一）、清算账户余额足够。
   */
  function payoutTo({ payeeAccount, payeeId, amount, providerRef, key, kind, action, memo }) {
    assertMinor(amount);
    if (typeof providerRef !== 'string' || providerRef.trim().length === 0) {
      fail('PROVIDER_REF_REQUIRED', `${memo}必须带第三方流水号 providerRef`);
    }
    const ref = providerRef.trim();
    ensureAccount(payeeAccount, 'payable', payeeId);
    ensureAccount('clearing:provider', 'clearing');
    const postings = [
      { account: payeeAccount, side: 'debit', amount },
      { account: 'clearing:provider', side: 'credit', amount },
    ];
    const request = { kind, payeeId, amount, providerRef: ref };
    const replayed = replay(key, action, postings, { request });
    if (replayed) return replayed;
    if (payoutRefs.has(ref)) fail('DUPLICATE_PROVIDER_REF', `第三方流水号 ${ref} 已用于付款`, { providerRef: ref });
    if (balance(payeeAccount) < amount) {
      fail('INSUFFICIENT_FUNDS', `${payeeId} 可提现不足：需要 ${amount}，可提 ${balance(payeeAccount)}`, {
        payeeId,
        need: amount,
        have: balance(payeeAccount),
      });
    }
    if (balance('clearing:provider') < amount) {
      fail('INSUFFICIENT_CLEARING', `第三方清算账户不足：需要 ${amount}，余额 ${balance('clearing:provider')}`, {
        need: amount,
        have: balance('clearing:provider'),
      });
    }
    const intent = createIntent(kind, { ownerId: payeeId, amount, meta: { providerRef: ref } });
    const entry = post({ key, action, intentId: intent.id, memo, request, postings });
    payoutRefs.set(ref, intent.id);
    transition(intent, 'settled', 'settle', entry);
    return intentView(intent);
  }

  /** 卖家提现：由持牌机构直付，平台只消 payable。 */
  function payoutSeller({ sellerId, amount, providerRef, key }) {
    return payoutTo({
      payeeAccount: `payable:${sellerId}`,
      payeeId: sellerId,
      amount,
      providerRef,
      key,
      kind: 'payout',
      action: 'payout.settle',
      memo: '卖家提现（第三方直付）',
    });
  }

  /** 核验机构结算：认证工本费代收后转付给核验机构。 */
  function payoutVerifier({ verifierId, amount, providerRef, key }) {
    return payoutTo({
      payeeAccount: `payable:verifier:${verifierId}`,
      payeeId: `verifier:${verifierId}`,
      amount,
      providerRef,
      key,
      kind: 'payout_verifier',
      action: 'payout_verifier.settle',
      memo: '核验机构结算（代收代付）',
    });
  }

  // ------------------------------------------------------------ 对账

  function reconcile() {
    const checks = [];
    const check = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });

    const balanced = entries.every((entry) => {
      const debit = entry.postings.filter((p) => p.side === 'debit').reduce((s, p) => s + p.amount, 0);
      const credit = entry.postings.filter((p) => p.side === 'credit').reduce((s, p) => s + p.amount, 0);
      return debit === credit;
    });
    check('entries_balanced', balanced, '每条分录借贷相等');

    const contiguous = entries.every((entry, index) => entry.seq === index + 1);
    check('sequence_contiguous', contiguous, `分录序号 1..${entries.length} 连续`);

    const chainOk = (() => {
      let prev = GENESIS_HASH;
      for (const entry of entries) {
        if (entry.prevHash !== prev) return false;
        const payload = {
          seq: entry.seq,
          at: entry.at,
          key: entry.key,
          action: entry.action,
          intentId: entry.intentId,
          memo: entry.memo,
          request: entry.request,
          postings: entry.postings,
        };
        if (entryHash(prev, payload) !== entry.hash) return false;
        prev = entry.hash;
      }
      return true;
    })();
    check('hash_chain', chainOk, '分录哈希链完整（删改/重排可检出）');

    const known = entries.every((entry) =>
      entry.postings.every((p) => accounts.has(p.account) && accounts.get(p.account).currency === p.currency),
    );
    check('accounts_known', known, '所有 posting 指向已开账户且币种一致');

    const integerAmounts = entries.every((entry) =>
      entry.postings.every((p) => Number.isSafeInteger(p.amount) && p.amount > 0),
    );
    check('amounts_integer', integerAmounts, '金额均为正整数分');

    let globalSigned = 0;
    for (const entry of entries) {
      for (const p of entry.postings) globalSigned += p.side === 'debit' ? p.amount : -p.amount;
    }
    check('global_zero', globalSigned === 0, `全账借方合计 - 贷方合计 = ${globalSigned}`);

    const liabilityAccounts = [...accounts.values()].filter((a) => CREDIT_NORMAL.has(a.kind));
    const negatives = liabilityAccounts.map((a) => ({ id: a.id, balance: balance(a.id) })).filter((row) => row.balance < 0);
    check(
      'no_negative_balances',
      negatives.length === 0,
      negatives.length === 0 ? '所有者积分/冻结/应付均非负' : `负数账户：${negatives.map((n) => `${n.id}=${n.balance}`).join(', ')}`,
    );

    const clearing = accounts.has('clearing:provider') ? balance('clearing:provider') : 0;
    check('clearing_non_negative', clearing >= 0, `第三方清算账户余额 ${clearing}`);

    const escrowHeld = [...intents.values()]
      .filter((intent) => intent.kind === 'boost' && (intent.state === 'held' || intent.state === 'delivered'))
      .reduce((sum, intent) => sum + intent.amount, 0);
    const escrowBalance = accounts.has(escrowBoostId) ? balance(escrowBoostId) : 0;
    check('escrow_matches_intents', escrowBalance === escrowHeld, `冻结账户 ${escrowBalance} / 在途计费单 ${escrowHeld}`);

    const unknownRefs = entries.filter((entry) => entry.intentId !== '' && !intents.has(entry.intentId));
    check(
      'intent_references_known',
      unknownRefs.length === 0 && entries.every((entry) => entry.intentId !== ''),
      unknownRefs.length === 0 ? '所有分录都挂在已知计费单上' : `悬空计费单引用：${unknownRefs.map((e) => `${e.id}→${e.intentId}`).join(', ')}`,
    );

    const amountMismatch = entries.filter((entry) => {
      if (entry.intentId === '' || !intents.has(entry.intentId)) return false;
      const intent = intents.get(entry.intentId);
      const debitTotal = entry.postings.filter((p) => p.side === 'debit').reduce((s, p) => s + p.amount, 0);
      return debitTotal !== intent.amount;
    });
    check(
      'intent_amounts_consistent',
      amountMismatch.length === 0,
      amountMismatch.length === 0 ? '每条分录金额 = 对应计费单金额' : `金额对不上：${amountMismatch.map((e) => e.id).join(', ')}`,
    );

    const stateConsistent = [...intents.values()].every((intent) => {
      const actions = new Set(intent.events.map((e) => e.action));
      if (intent.kind === 'boost') {
        if (!actions.has('hold')) return false;
        if (intent.state === 'delivered' && !actions.has('deliver')) return false;
        if (intent.state === 'settled' && !actions.has('settle')) return false;
        if (intent.state === 'refunded' && !actions.has('refund')) return false;
      } else {
        if (intent.state === 'settled' && !actions.has('settle')) return false;
        if (intent.state === 'refunded' && !actions.has('refund')) return false;
      }
      return true;
    });
    check('intent_states_consistent', stateConsistent, '计费单状态与分录对得上');

    const totals = {
      currency: CURRENCY,
      ownerPoints: sumBalances('owner_points'),
      escrow: sumBalances('escrow'),
      payable: sumBalances('payable'),
      revenue: sumBalances('revenue'),
      clearing: sumBalances('clearing'),
      entries: entries.length,
      intents: intents.size,
    };
    const equation = totals.clearing === totals.ownerPoints + totals.escrow + totals.payable + totals.revenue;
    check(
      'accounting_equation',
      equation,
      `资产 ${totals.clearing} = 负债与收入 ${totals.ownerPoints + totals.escrow + totals.payable + totals.revenue}`,
    );

    return { ok: checks.every((c) => c.ok), checks, totals };

    function sumBalances(kind) {
      let sum = 0;
      for (const account of accounts.values()) {
        if (account.kind === kind) sum += balance(account.id);
      }
      return sum;
    }
  }

  // ------------------------------------------------------------ 序列化 / 恢复

  /** 从快照恢复（不改号、不重排；结构问题抛错，业务一致性问题留给 reconcile）。 */
  function restore(snapshot) {
    for (const account of snapshot.accounts || []) {
      openAccount({
        id: account.id,
        kind: account.kind,
        owner: account.owner,
        currency: account.currency,
        label: account.label,
      });
    }
    for (const entry of snapshot.entries || []) {
      if (!entry || typeof entry.key !== 'string' || entry.key.length === 0) {
        fail('SNAPSHOT_INVALID', '分录缺少幂等键');
      }
      if (byKey.has(entry.key)) fail('SNAPSHOT_DUPLICATE_KEY', `快照里有重复幂等键 ${entry.key}`);
      const postings = normalizePostings(entry.postings);
      const restored = Object.freeze({
        seq: entry.seq,
        id: entry.id || `le_${String(entry.seq).padStart(6, '0')}`,
        at: entry.at,
        key: entry.key,
        action: entry.action,
        intentId: entry.intentId ?? '',
        memo: entry.memo ?? '',
        request: Object.freeze({ ...(entry.request || {}) }),
        prevHash: entry.prevHash ?? '',
        hash: entry.hash ?? '',
        postings: Object.freeze(postings),
      });
      entries.push(restored);
      byKey.set(restored.key, restored);
      entrySeq = Math.max(entrySeq, Number(entry.seq) || 0);
    }
    for (const intent of snapshot.intents || []) {
      intents.set(intent.id, {
        ...intent,
        meta: { ...(intent.meta || {}) },
        events: (intent.events || []).map((event) => ({ ...event })),
      });
      intentSeq = Math.max(intentSeq, Number(String(intent.id).replace('bi_', '')) || 0);
      const ref = intent.meta?.providerRef;
      if (typeof ref === 'string' && ref.length > 0) {
        if (intent.kind === 'topup') providerRefs.set(ref, intent.id);
        else payoutRefs.set(ref, intent.id);
      }
    }
    return { entries: entries.length, intents: intents.size };
  }

  function toJSON() {
    return {
      version: LEDGER_VERSION,
      currency: CURRENCY,
      counters: { entrySeq, intentSeq },
      accounts: [...accounts.values()],
      entries: entries.map((entry) => ({
        seq: entry.seq,
        id: entry.id,
        at: entry.at,
        key: entry.key,
        action: entry.action,
        intentId: entry.intentId,
        memo: entry.memo,
        request: { ...entry.request },
        prevHash: entry.prevHash,
        hash: entry.hash,
        postings: entry.postings.map((p) => ({ ...p })),
      })),
      intents: [...intents.values()].map((intent) => ({
        ...intent,
        events: intent.events.map((e) => ({ ...e })),
        meta: { ...intent.meta },
      })),
    };
  }

  return {
    openAccount,
    accounts: () => [...accounts.values()],
    balance,
    journal: () => entries.slice(),
    intents: () => [...intents.values()].map(intentView),
    getIntent: (id) => intentView(getIntent(id)),
    chargeBoost,
    markBoostDelivered,
    settleBoost,
    refund,
    commission,
    certificationFee,
    subscription,
    topUp,
    payoutSeller,
    payoutVerifier,
    reconcile,
    restore,
    toJSON,
  };
}

/** 从 toJSON() 恢复；恢复后建议先跑 reconcile() 再记账。 */
export function fromJSON(snapshot) {
  if (!snapshot || snapshot.version !== LEDGER_VERSION) {
    fail('LEDGER_VERSION', `账本版本不匹配：${snapshot?.version}`, { version: snapshot?.version });
  }
  const ledger = createLedger();
  ledger.restore(snapshot);
  return ledger;
}
