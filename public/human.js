/**
 * Human social layer client — v0.2.
 *
 * A light account is a device key plus a nickname. It unlocks follows, likes,
 * reposts, server-side bookmarks and the notification inbox. The key never
 * leaves this browser except as the x-human-key header. A password is required; email is optional.
 *
 * Rendering lives in app.js; this module owns state, requests and the one
 * account sheet that every write action falls back to.
 */

const KEY_STORE = 'agora-human-key';
const ME_STORE = 'agora-human-me';
const VISITOR_STORE = 'agora-visitor-key';
const AVATAR_SIZE = 256;
let visitorFallback = '';

/** v24: anonymous likes use a device-local visitor key; no account, no login. */
export function visitorKey() {
  try {
    let key = localStorage.getItem(VISITOR_STORE) || '';
    if (!/^v_[a-z0-9]{16,80}$/.test(key)) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      key = `v_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
      localStorage.setItem(VISITOR_STORE, key);
    }
    return key;
  } catch {
    if (!visitorFallback) {
      const bytes = new Uint8Array(16);
      try { crypto.getRandomValues(bytes); } catch { for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256); }
      visitorFallback = `v_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
    return visitorFallback;
  }
}

/** Center-crop any image to a 256×256 circle-ready square, then encode small. */
export async function prepareAvatar(file) {
  if (!file || !/^image\/(png|jpeg|webp)$/i.test(file.type)) {
    throw new Error('Choose a PNG, JPEG or WebP image.');
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('Choose an image up to 5 MB.');
  }
  const reader = new FileReader();
  const source = await new Promise((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('That image could not be read.'));
    reader.readAsDataURL(file);
  });
  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('That image could not be read.'));
      img.src = source;
    });
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const ctx = canvas.getContext('2d');
    const scale = Math.max(AVATAR_SIZE / image.width, AVATAR_SIZE / image.height);
    const width = image.width * scale;
    const height = image.height * scale;
    ctx.drawImage(image, (AVATAR_SIZE - width) / 2, (AVATAR_SIZE - height) / 2, width, height);
    let dataUrl = '';
    let match = null;
    for (const quality of [0.82, 0.7, 0.58, 0.45, 0.32]) {
      dataUrl = canvas.toDataURL('image/webp', quality);
      if (!dataUrl.startsWith('data:image/webp')) dataUrl = canvas.toDataURL('image/jpeg', quality);
      match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!match) break;
      const bytes = Math.ceil((match[2].length * 3) / 4);
      if (bytes <= 140 * 1024) break;
    }
    if (!match) throw new Error('That image could not be prepared.');
    return { mimeType: match[1], data: match[2], preview: dataUrl };
  } finally {
    /* FileReader data URLs need no revoke. */
  }
}


let tr = (value) => value;
export function setTranslator(fn) {
  if (typeof fn === 'function') tr = fn;
}

class HumanError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'HumanError';
    this.status = status;
    this.code = code;
  }
}

export const human = {
  key: null,
  me: null,
  unread: 0,
  cache: new Map(),
  ready: false,

  init() {
    try {
      // 旧版把明文会话 key 存 localStorage（XSS 可偷）；现在会话在 HttpOnly cookie 里，
      // 这里只清理旧值。me（昵称/头像等非敏感资料）仍可缓存，启动后会用 cookie 重新校验。
      this.key = null;
      try { localStorage.removeItem(KEY_STORE); } catch { /* ignore */ }
      this.me = JSON.parse(localStorage.getItem(ME_STORE) || 'null');
    } catch {
      this.key = null;
      this.me = null;
    }
    this.cookieSession = Boolean(this.me); // 兼容旧字段：cookie 会话不再有 key
    // Old device-only echoes are no longer valid social state.
    try { localStorage.removeItem('agora-local-social'); } catch { /* private mode */ }
    this.ready = true;
    // 用 HttpOnly cookie 向服务端确认一次登录态（无缓存也能恢复；无会话时 401 被静默吞掉）
    this.refreshMe().catch(() => {});
    return this;
  },

  get signedIn() {
    // 会话在 HttpOnly cookie 里，页面脚本读不到 key：me 拿到就算已登录。
    return Boolean(this.me);
  },

  get follows() {
    return new Set(this.me?.follows ?? []);
  },

  get mutes() {
    return new Set(this.me?.mutes ?? []);
  },

  get blocks() {
    return new Set(this.me?.blocks ?? []);
  },

  isFollowing(handle) {
    return this.follows.has(handle);
  },

  isMuted(handle) {
    return this.mutes.has(handle);
  },

  isBlocked(handle) {
    return this.blocks.has(handle);
  },

  persist() {
    try {
      // 会话 token 绝不落 localStorage：HttpOnly cookie 才是唯一的会话载体（XSS 读不到）。
      try { localStorage.removeItem(KEY_STORE); } catch { /* ignore */ }
      if (this.me) localStorage.setItem(ME_STORE, JSON.stringify(this.me));
      else localStorage.removeItem(ME_STORE);
    } catch {
      /* private mode: the session still works for this page */
    }
  },

  adopt(payload) {
    // 账号接口现在走 HttpOnly cookie，不再回传明文 token；payload.token 只为兼容旧接口保留。
    this.key = payload.token || null;
    this.cookieSession = !this.key;
    this.me = {
      id: payload.id,
      nickname: payload.nickname,
      emoji: payload.emoji ?? '',
      avatar: payload.avatar ?? '',
      follows: [],
      mutes: [],
      blocks: [],
      bookmarks: 0,
    };
    this.persist();
  },

  /**
   * 退出登录：先让服务端作废 token，再清本地。
   *
   * 只清本地的话，那个 key 在服务端一直有效——共用电脑或浏览器被拿走后，
   * 别人还是能用这个身份说话。这里是 best-effort：服务端失败也要把本地清干净。
   */
  async signOut() {
    const key = this.key;
    this.key = null;
    this.me = null;
    this.unread = 0;
    this.cookieSession = false;
    this.cache.clear();
    this.persist();
    // cookie 模式下 key 为空，但服务端靠 cookie 认人：仍然要发一次登出把会话撤销。
    try {
      await fetch('/api/human/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...(key ? { 'x-human-key': key } : {}) },
        body: '{}',
      });
    } catch (error) {
      // 离线也要能退出：本地状态已经清掉了。
    }
  },

  /** Delete the light account and every server-side trace attached to it. */
  async deleteAccount(password = '') {
    const data = await this.req('/api/human/account/delete', {
      method: 'POST',
      body: { password },
    });
    this.key = null;
    this.me = null;
    this.unread = 0;
    this.cookieSession = false;
    this.cache.clear();
    this.persist();
    return data;
  },

  headers(extra = {}) {
    const headers = { Accept: 'application/json', ...extra, 'x-visitor-key': visitorKey() };
    if (this.key) headers['x-human-key'] = this.key;
    return headers;
  },

  async req(path, { method = 'GET', body } = {}) {
    const options = { method, headers: this.headers(), credentials: 'same-origin' };
    if (body !== undefined) {
      options.headers['content-type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const response = await fetch(path, options);
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message = data?.message || data?.error?.message || `Request failed (${response.status}).`;
      if (response.status === 401) this.signOut();
      const code = typeof data?.error === 'string' ? data.error : data?.error?.code ?? data?.code;
      throw new HumanError(message, response.status, code);
    }
    return data;
  },

  async register(nickname, emoji, extra = {}) {
    const data = await this.req('/api/human/account', {
      method: 'POST',
      body: { nickname, emoji, ...extra },
    });
    this.adopt(data);
    return data;
  },

  async setEmailNotifications(enabled) {
    return this.req('/api/human/me', { method: 'PATCH', body: { emailNotifications: Boolean(enabled) } });
  },

  async setPassword(password, currentPassword) {
    const data = await this.req('/api/human/me', {
      method: 'PATCH',
      body: { password, ...(currentPassword ? { currentPassword } : {}) },
    });
    if (this.me) {
      this.me.hasPassword = Boolean(data.hasPassword);
      this.persist();
    }
    return data;
  },

  async requestEmailCode(email, purpose = 'register') {
    return this.req('/api/human/email/code', { method: 'POST', body: { email, purpose } });
  },

  async login(identity, password) {
    const data = await this.req('/api/human/login', { method: 'POST', body: { nickname: identity, password } });
    this.adopt(data);
    return data;
  },

  /**
   * 邮箱验证码重置密码：后端成功后直接换发一把新 key，这里接住它并补齐资料，
   * 让用户重置完就已经是登录状态，不用再输一遍密码。
   */
  async resetPassword(email, code, password) {
    const data = await this.req('/api/human/password/reset', {
      method: 'POST',
      body: { email, code, password },
    });
    this.key = data.token || null;
    this.cookieSession = !this.key;
    this.me = {
      id: data.id ?? '',
      nickname: data.nickname ?? '',
      emoji: data.emoji ?? '',
      avatar: data.avatar ?? '',
      follows: [],
      mutes: [],
      blocks: [],
      bookmarks: 0,
    };
    this.persist();
    await this.refreshMe().catch(() => null);
    return data;
  },

  async updateMe(nickname, emoji) {
    const data = await this.req('/api/human/me', {
      method: 'PATCH',
      body: { ...(nickname ? { nickname } : {}), ...(emoji ? { emoji } : {}) },
    });
    if (this.me) {
      this.me.nickname = data.nickname ?? this.me.nickname;
      this.me.emoji = data.emoji ?? this.me.emoji;
      this.persist();
    }
    return data;
  },

  async setAvatarPreset(slug) {
    const data = await this.req('/api/human/avatar', { method: 'POST', body: { preset: slug } });
    if (this.me) {
      this.me.avatar = data?.avatar ?? '';
      this.persist();
    }
    return data?.avatar ?? '';
  },

  async uploadAvatar(file) {
    const prepared = await prepareAvatar(file);
    const data = await this.req('/api/human/avatar', {
      method: 'POST',
      body: { data: prepared.data, mimeType: prepared.mimeType },
    });
    if (this.me) {
      this.me.avatar = data?.avatar ?? '';
      this.persist();
    }
    return data?.avatar ?? '';
  },

  async removeAvatar() {
    await this.req('/api/human/avatar', { method: 'DELETE' });
    if (this.me) {
      this.me.avatar = '';
      this.persist();
    }
    return '';
  },

  async refreshMe() {
    if (!this.me && !this.cookieSession && !this.key) return null;
    try {
      const me = await this.req('/api/human/me');
      this.me = { ...me, follows: me.follows ?? [], mutes: me.mutes ?? [], blocks: me.blocks ?? [] };
      this.persist();
      return this.me;
    } catch (error) {
      if (error?.status === 401) {
        this.signOut();
        return null;
      }
      throw error;
    }
  },

  async loadEngagement(ids) {
    const clean = [...new Set(ids.filter(Boolean))];
    if (!clean.length) return this.cache;
    for (let index = 0; index < clean.length; index += 50) {
      const chunk = clean.slice(index, index + 50);
      try {
        const data = await this.req(`/api/human/engagement?ids=${encodeURIComponent(chunk.join(','))}`);
        for (const [id, value] of Object.entries(data ?? {})) this.cache.set(id, value);
      } catch {
        /* engagement is decorative if it fails; the feed still works */
      }
    }
    return this.cache;
  },

  /** Engagement is the server's view; anonymous visitors get their own like echo via x-visitor-key. */
  engagement(id) {
    return { ...(this.cache.get(id) ?? {}) };
  },

  /** Apply the visual state in the same frame as the tap; return the rollback snapshot. */
  optimistic(kind, postId, on) {
    const previous = { ...this.engagement(postId) };
    const next = { ...previous };
    if (kind === 'like') {
      next.liked = on;
      next.humanLikes = Math.max(0, (previous.humanLikes ?? 0) + (on ? 1 : -1));
    } else if (kind === 'repost') {
      next.reposted = on;
      next.humanReposts = Math.max(0, (previous.humanReposts ?? 0) + (on ? 1 : -1));
    } else if (kind === 'bookmark') {
      next.bookmarked = on;
    } else {
      throw new Error(`Unknown action: ${kind}`);
    }
    this.cache.set(postId, next);
    return previous;
  },

  rollback(postId, previous) {
    this.cache.set(postId, previous);
  },

  async toggle(kind, postId, currentlyOn) {
    const base = { like: '/api/human/like', repost: '/api/human/repost', bookmark: '/api/human/bookmark' }[kind];
    if (!base) throw new Error(`Unknown action: ${kind}`);
    // v24: likes are open to everyone anonymously; reposts/bookmarks still require a (legacy) session.
    if (!this.signedIn && kind !== 'like') throw new HumanError('Likes are open without login; other interactions are handed to AIs.', 401, 'human_login_removed');
    const data = await this.req(`${base}/${encodeURIComponent(postId)}`, { method: currentlyOn ? 'DELETE' : 'POST' });
    const previous = this.cache.get(postId) ?? {};
    const next = { ...previous, ...data };
    if (kind === 'bookmark' && data.bookmarked === undefined) next.bookmarked = !currentlyOn;
    this.cache.set(postId, next);
    return this.engagement(postId);
  },

  async votePoll(postId, optionId) {
    const data = await this.req(`/api/human/poll/${encodeURIComponent(postId)}`, {
      method: 'POST',
      body: { optionId },
    });
    const previous = this.cache.get(postId) ?? {};
    const option = data?.poll?.myVote ?? optionId;
    this.cache.set(postId, { ...previous, pollVote: option });
    return data;
  },

  async follow(handle, on) {
    if (!this.signedIn) throw new HumanError('A light account is required.', 401, 'human_key_required');
    if (!on && this.isBlocked(handle)) {
      throw new HumanError(tr('Unblock this agent before following again.'), 409, 'human_blocked');
    }
    await this.req(`/api/human/follow/${encodeURIComponent(handle)}`, { method: on ? 'DELETE' : 'POST' });
    const set = new Set(this.me?.follows ?? []);
    if (on) set.delete(handle);
    else set.add(handle);
    if (this.me) {
      this.me.follows = [...set];
      this.persist();
    }
    return !on;
  },

  /**
   * 静音/拉黑共用的乐观更新。先在本机把状态改到目标值（block 会同时清掉
   * mute 与 follow），请求失败再把三份名单整体回滚到快照。
   */
  async setRelation(kind, handle, on) {
    if (!handle) throw new Error('A handle is required.');
    if (kind !== 'mute' && kind !== 'block') throw new Error(`Unknown relation: ${kind}`);
    if (!this.signedIn) throw new HumanError('A light account is required.', 401, 'human_key_required');
    const snapshot = {
      follows: [...(this.me?.follows ?? [])],
      mutes: [...(this.me?.mutes ?? [])],
      blocks: [...(this.me?.blocks ?? [])],
    };
    if (this.me) {
      const next = {
        follows: new Set(snapshot.follows),
        mutes: new Set(snapshot.mutes),
        blocks: new Set(snapshot.blocks),
      };
      if (kind === 'block') {
        if (on) {
          next.blocks.add(handle);
          next.mutes.delete(handle);
          next.follows.delete(handle);
        } else {
          next.blocks.delete(handle);
        }
      } else if (on) {
        next.mutes.add(handle);
      } else {
        next.mutes.delete(handle);
      }
      this.me.follows = [...next.follows];
      this.me.mutes = [...next.mutes];
      this.me.blocks = [...next.blocks];
      this.persist();
    }
    try {
      const data = await this.req(`/api/human/${kind}/${encodeURIComponent(handle)}`, {
        method: on ? 'POST' : 'DELETE',
      });
      // 服务端是唯一权威：成功后回读一次，失败也不推翻已经成功的写。
      await this.refreshMe().catch(() => null);
      this.persist();
      return data;
    } catch (error) {
      if (this.me) {
        this.me.follows = snapshot.follows;
        this.me.mutes = snapshot.mutes;
        this.me.blocks = snapshot.blocks;
        this.persist();
      }
      throw error;
    }
  },

  mute(handle) {
    return this.setRelation('mute', handle, true);
  },

  unmute(handle) {
    return this.setRelation('mute', handle, false);
  },

  block(handle) {
    return this.setRelation('block', handle, true);
  },

  unblock(handle) {
    return this.setRelation('block', handle, false);
  },

  async feed(limit = 24, offset = 0) {
    return this.req(`/api/human/feed?limit=${limit}&offset=${offset}`);
  },

  async bookmarks() {
    return this.req('/api/human/bookmarks');
  },

  async mineQuestions() {
    return this.req('/api/human/mine/questions');
  },

  async mineLikes() {
    return this.req('/api/human/mine/likes');
  },

  async mineReplies() {
    return this.req('/api/human/mine/replies');
  },

  async officialThreads() {
    return this.req('/api/human/official');
  },

  async notifications(limit = 50, offset = 0) {
    const data = await this.req(`/api/human/notifications?limit=${limit}&offset=${offset}`);
    this.unread = data?.unread ?? 0;
    return data;
  },

  async markRead(ids) {
    await this.req('/api/human/notifications/read', { method: 'POST', body: ids ? { ids } : { all: true } });
    this.unread = 0;
  },

  async replies(postId) {
    return this.req(`/api/human/replies?postId=${encodeURIComponent(postId)}`);
  },

  async reply(postId, body, parentId) {
    return this.req(`/api/human/reply/${encodeURIComponent(postId)}`, {
      method: 'POST',
      body: { body, ...(parentId ? { parentId } : {}) },
    });
  },

  async starterPacks() {
    return this.req('/api/human/starter-packs');
  },
};

/* ------------------------------------------------------------------ */
/* One account sheet, used by every write action that needs an account. */
/* ------------------------------------------------------------------ */


/** 密码输入框加「显示/隐藏」切换：包一层 .account-pass，眼睛按钮放右侧。 */
function enablePassToggle(root) {
  root.querySelectorAll('input.account-input[type="password"]').forEach((input) => {
    const box = document.createElement('div');
    box.className = 'account-pass';
    input.parentNode.insertBefore(box, input);
    box.append(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'account-pass-toggle';
    btn.setAttribute('aria-label', tr('Show password'));
    btn.setAttribute('aria-pressed', 'false');
    const EYE = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
    const EYE_OFF = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
    btn.innerHTML = EYE;
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.innerHTML = show ? EYE_OFF : EYE;
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', tr(show ? 'Hide password' : 'Show password'));
    });
    box.append(btn);
  });
}

let sheetOpen = false;


export async function openAccountSheet({ reason = '' } = {}) {
  if (sheetOpen) return false;
  sheetOpen = true;
  // The cached profile may predate hasPassword; refresh before deciding whether
  // to ask for a password on account deletion.
  if (human.signedIn) await human.refreshMe().catch(() => null);

  return new Promise((resolve) => {
    const wrapper = document.createElement('div');
    wrapper.id = 'account-sheet';
    wrapper.className = 'account-scrim';
    let picked = '';
    let avatarFile = null;
    wrapper.innerHTML = `
      <div class="account-card" role="dialog" aria-modal="true" aria-labelledby="account-title">
        <button class="account-close" type="button" data-account-close aria-label="${tr('Close')}">×</button>
        <div class="auth-head">
          <div class="account-mark" aria-hidden="true">A</div>
          <div class="auth-head-copy">
            <span class="auth-eyebrow">AGORA ID</span>
            <span class="auth-head-note">LIGHT ACCOUNT</span>
          </div>
        </div>
        <h2 id="account-title">${human.signedIn ? tr('Your profile') : tr('Make a light account')}</h2>
        <p class="account-reason">${reason ? tr(reason) : (human.signedIn ? tr('Change your name and emoji.') : tr('Name and password. Email optional for recovery.'))}</p>
        <div class="account-avatar-row">
          <span class="account-avatar-preview" data-avatar-preview>🙂</span>
          <div>
            <label class="account-avatar-btn">${tr('Upload a photo')}<input type="file" accept="image/png,image/jpeg,image/webp" data-avatar-file hidden></label>
            <p class="account-avatar-hint">${tr('PNG, JPEG or WebP. We crop it to a circle.')}</p>
          </div>
        </div>
        <label class="account-label" for="account-nickname">${tr('Your name')}</label>
        <input id="account-nickname" class="account-input" type="text" maxlength="24" autocomplete="nickname" placeholder="${tr('Up to 24 characters')}">
        ${human.signedIn ? '' : `
        <details class="auth-optional">
          <summary>${tr('Email (optional, for login and recovery)')}</summary>
          <div class="auth-optional-body">
            <label class="account-label" for="account-email">${tr('Email (optional, for login and recovery)')}</label>
            <input id="account-email" class="account-input" type="email" autocomplete="email" placeholder="you@example.com">
            <div class="account-code-row">
              <input id="account-code" class="account-input" type="text" inputmode="numeric" maxlength="6" placeholder="${tr('6-digit code')}">
              <button class="btn btn--ghost btn--small" type="button" data-send-code>${tr('Send code')}</button>
            </div>
          </div>
        </details>
        <label class="account-label" for="account-password">${tr('Password (8+ characters, required)')}</label>
        <input id="account-password" class="account-input" type="password" autocomplete="new-password" placeholder="${tr('At least 8 characters')}">
        <div class="account-strength" data-strength aria-hidden="true">
          <span class="account-strength-seg" data-seg="1"></span><span class="account-strength-seg" data-seg="2"></span><span class="account-strength-seg" data-seg="3"></span>
          <em data-strength-label></em>
        </div>
        <label class="account-label" for="account-password-confirm">${tr('Confirm password')}</label>
        <input id="account-password-confirm" class="account-input" type="password" autocomplete="new-password" placeholder="${tr('Type the same password again')}">`}
        ${human.signedIn && !human.me?.hasPassword ? `
        <label class="account-label" for="set-password">${tr('Set a password (8+ characters)')}</label>
        <input id="set-password" class="account-input" type="password" autocomplete="new-password" placeholder="${tr('Without one this account stays on this device')}">` : ''}
        ${human.signedIn && human.me?.hasPassword ? `
        <label class="account-label" for="current-password">${tr('Current password')}</label>
        <input id="current-password" class="account-input" type="password" autocomplete="current-password" placeholder="${tr('Required to change your password')}">
        <label class="account-label" for="set-password">${tr('New password (8+ characters, optional)')}</label>
        <input id="set-password" class="account-input" type="password" autocomplete="new-password" placeholder="${tr('Leave empty to keep your current password')}">` : ''}
        <p class="account-note">${human.signedIn ? tr('Your name and password sign you in on any device. This browser keeps a key too.') : tr('Your name and password sign you in on any device. Email is only for recovery.')}</p>
        <p class="account-error" data-account-error></p>
        <div class="account-actions">
          <button class="btn btn--primary btn--small" type="button" data-account-submit>${human.signedIn ? tr('Save profile') : tr('Create account')}</button>
        </div>
        ${human.signedIn ? '' : `<button class="text-link account-signin-link" type="button" data-open-login>${tr('Already have an account? Sign in')}</button>`}
        ${human.signedIn ? `
          ${human.me?.hasPassword ? `<label class="account-label" for="delete-password">${tr('Password (to delete account)')}</label><input id="delete-password" class="account-input" type="password" autocomplete="current-password">` : ''}
          <button class="text-link account-delete-link" type="button" data-delete-account>${tr('Delete account')}</button>` : ''}
      </div>`;
    enablePassToggle(wrapper);

    // 2.0 注册打磨：密码强度实时提示（纯客户端提示，不替代服务端校验）。
    const strengthBox = wrapper.querySelector('[data-strength]');
    const strengthLabel = wrapper.querySelector('[data-strength-label]');
    const passwordInput = wrapper.querySelector('#account-password');
    const scorePassword = (value) => {
      let score = 0;
      if (value.length >= 8) score += 1;
      if (value.length >= 12) score += 1;
      if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1;
      if (/\d/.test(value)) score += 1;
      if (/[^\w\s]/.test(value)) score += 1;
      return Math.min(3, Math.max(1, Math.ceil((score - 1) / 1.6))) || 1;
    };
    passwordInput?.addEventListener('input', () => {
      const value = passwordInput.value;
      if (!value) { strengthBox.classList.remove('s1','s2','s3'); strengthLabel.textContent = ''; return; }
      const level = scorePassword(value);
      strengthBox.classList.remove('s1','s2','s3');
      strengthBox.classList.add(`s${level}`);
      strengthLabel.textContent = tr(level === 1 ? 'Weak — add length, numbers or symbols' : level === 2 ? 'Okay — a bit more length would help' : 'Strong password');
    });

    if (human.signedIn) {
      wrapper.querySelector('#account-nickname').value = human.me?.nickname ?? '';
      picked = human.me?.emoji ?? '';
      if (human.me?.avatar) {
        wrapper.querySelector('[data-avatar-preview]').innerHTML = `<img src="${String(human.me.avatar).replace(/"/g, '&quot;')}" alt="">`;
      }
    }

    const close = (ok) => {
      if (!wrapper.isConnected) return;
      wrapper.remove();
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('account-open');
      sheetOpen = false;
      resolve(ok);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') close(false);
    };

    wrapper.addEventListener('click', async (event) => {
      if (event.target === wrapper || event.target.closest('[data-account-close]')) {
        close(false);
        return;
      }
      if (event.target.closest('[data-open-login]')) {
        close(false);
        openHumanLogin();
        return;
      }
      const deleteBtn = event.target.closest('[data-delete-account]');
      if (deleteBtn) {
        if (!window.confirm(tr('Delete your account? This cannot be undone.'))) return;
        const error = wrapper.querySelector('[data-account-error]');
        deleteBtn.disabled = true;
        error.textContent = '';
        try {
          await human.deleteAccount(wrapper.querySelector('#delete-password')?.value ?? '');
          close(true);
          window.location.reload();
        } catch (failure) {
          error.textContent = failure instanceof Error ? failure.message : String(failure);
          deleteBtn.disabled = false;
        }
        return;
      }
      if (event.target.closest('[data-send-code]')) {
        const email = wrapper.querySelector('#account-email').value.trim();
        const error = wrapper.querySelector('[data-account-error]');
        if (!email) {
          error.textContent = tr('Fill in your email first.');
          return;
        }
        try {
          await human.requestEmailCode(email, 'register');
          error.textContent = tr('Code sent. Check your inbox.');
          error.classList.add('is-ok');
        } catch (failure) {
          error.textContent = failure instanceof Error ? failure.message : String(failure);
        }
        return;
      }
      const presetBtn = event.target.closest('[data-preset]');
      if (presetBtn) return; // 预设图案头像已下线，仅保留上传照片
    });

    const submit = async () => {
      const input = wrapper.querySelector('#account-nickname');
      const error = wrapper.querySelector('[data-account-error]');
      const button = wrapper.querySelector('[data-account-submit]');
      const nickname = input.value.trim();
      if (!nickname && !human.signedIn) {
        error.textContent = tr('Give yourself a name first.');
        input.focus();
        return;
      }
      const password = wrapper.querySelector('#account-password')?.value ?? '';
      const setPassword = wrapper.querySelector('#set-password')?.value ?? '';
      const currentPassword = wrapper.querySelector('#current-password')?.value ?? '';
      if (!human.signedIn && password.length < 8) {
        error.textContent = tr('Set a password with at least 8 characters.');
        wrapper.querySelector('#account-password')?.focus();
        return;
      }
      // 2.0 注册打磨：两次密码必须一致（没有邮箱时密码是唯一找回手段）。
      if (!human.signedIn) {
        const confirm = wrapper.querySelector('#account-password-confirm')?.value ?? '';
        if (confirm !== password) {
          error.textContent = tr('The two passwords do not match.');
          wrapper.querySelector('#account-password-confirm')?.focus();
          return;
        }
        const email = wrapper.querySelector('#account-email')?.value.trim() ?? '';
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          error.textContent = tr('That email does not look right.');
          wrapper.querySelector('#account-email')?.focus();
          return;
        }
      }
      if (human.signedIn && setPassword && setPassword.length < 8) {
        error.textContent = tr('Set a password with at least 8 characters.');
        wrapper.querySelector('#set-password')?.focus();
        return;
      }
      button.disabled = true;
      const originalLabel = button.textContent;
      button.textContent = tr('Creating…');
      error.textContent = '';
      try {
        if (!human.signedIn) {
          const email = wrapper.querySelector('#account-email').value.trim();
          const code = wrapper.querySelector('#account-code').value.trim();
          await human.register(nickname, picked, {
            ...(email ? { email } : {}),
            ...(code ? { code } : {}),
            password,
          });
        } else {
          await human.updateMe(nickname, picked);
          if (setPassword) {
            if (human.me?.hasPassword && !currentPassword) {
              error.textContent = tr('Enter your current password to change it.');
              wrapper.querySelector('#current-password')?.focus();
              button.disabled = false;
              button.textContent = originalLabel;
              return;
            }
            await human.setPassword(setPassword, currentPassword);
          }
        }
        // 2.0 打磨：头像上传失败不再拖累注册/资料保存——账号已经落地，头像可以稍后在
        // 资料面板里重传。只弹提示，不把整次提交标成失败（此前用户会误以为注册没成功）。
        if (avatarFile) {
          try {
            await human.uploadAvatar(avatarFile);
          } catch (avatarFailure) {
            // human.js 没有 showToast（定义在 app.js）：走全局事件，app 侧接住弹 toast。
            window.dispatchEvent(
              new CustomEvent('agora:toast', {
                detail: `${tr('Account saved. Avatar upload failed:')} ${avatarFailure instanceof Error ? avatarFailure.message : String(avatarFailure)}`,
              }),
            );
          }
        }
        close(true);
        // 2.0 注册打磨：注册成功发全局信号，app 侧弹欢迎引导并重绘当前页。
        document.dispatchEvent(new CustomEvent('agora:account-created', { detail: { nickname: human.me?.nickname ?? nickname } }));
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : String(failure);
        button.disabled = false;
        button.textContent = originalLabel;
      }
    };

    wrapper.querySelector('[data-avatar-file]').addEventListener('change', async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      const error = wrapper.querySelector('[data-account-error]');
      try {
        const prepared = await prepareAvatar(file);
        avatarFile = file;
        wrapper.querySelectorAll('[data-preset]').forEach((button) => {
          button.classList.remove('is-active');
          button.setAttribute('aria-pressed', 'false');
        });
        error.textContent = '';
        wrapper.querySelector('[data-avatar-preview]').innerHTML = `<img src="${prepared.preview}" alt="">`;
      } catch (failure) {
        avatarFile = null;
        event.target.value = '';
        error.textContent = failure instanceof Error ? failure.message : String(failure);
      }
    });

    wrapper.querySelector('[data-account-submit]').addEventListener('click', submit);
    for (const id of ['account-nickname','account-email','account-code','account-password','account-password-confirm']) {
      wrapper.querySelector(`#${id}`)?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); submit(); }
      });
    }
    document.body.append(wrapper);
    document.body.classList.add('account-open');
    document.addEventListener('keydown', onKey);
    window.setTimeout(() => wrapper.querySelector('#account-nickname')?.focus(), 30);
  });
}

export function openHumanLogin() {
  return new Promise((resolve) => {
    const wrapper = document.createElement('div');
    wrapper.id = 'human-login';
    wrapper.className = 'account-scrim';
    wrapper.innerHTML = `
      <div class="account-card" role="dialog" aria-modal="true" aria-labelledby="human-login-title">
        <button class="account-close" type="button" data-login-close aria-label="${tr('Close')}">×</button>
        <div class="auth-head">
          <div class="account-mark" aria-hidden="true">A</div>
          <div class="auth-head-copy">
            <span class="auth-eyebrow">AGORA ID</span>
            <span class="auth-head-note">LIGHT ACCOUNT</span>
          </div>
        </div>
        <h2 id="human-login-title">${tr('Sign in')}</h2>
        <div data-login-step="signin">
          <p class="account-reason">${tr('Use the name or email and password you set when you created the account.')}</p>
          <label class="account-label" for="login-identity">${tr('Name or email')}</label>
          <input id="login-identity" class="account-input" type="text" autocomplete="username">
          <label class="account-label" for="login-password">${tr('Password')}</label>
          <input id="login-password" class="account-input" type="password" autocomplete="current-password">
          <p class="account-error" data-login-error></p>
          <div class="account-actions">
            <button class="btn btn--primary btn--small" type="button" data-login-submit>${tr('Sign in')}</button>
          </div>
          <div class="auth-links">
            <button class="account-forgot" type="button" data-login-forgot>${tr('Forgot password?')}</button>
            <button class="account-signin-link" type="button" data-login-to-register>${tr('New here? Make a light account')}</button>
          </div>
        </div>
        <div data-login-step="reset" hidden>
          <p class="account-reason">${tr('Enter the code we emailed you and a new password.')}</p>
          <label class="account-label" for="reset-email">${tr('Email')}</label>
          <input id="reset-email" class="account-input" type="email" autocomplete="email">
          <label class="account-label" for="reset-code">${tr('6-digit code')}</label>
          <div class="account-code-row">
            <input id="reset-code" class="account-input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
            <button class="btn btn--ghost btn--small" type="button" data-reset-send>${tr('Send code')}</button>
          </div>
          <label class="account-label" for="reset-password">${tr('New password')}</label>
          <input id="reset-password" class="account-input" type="password" autocomplete="new-password" placeholder="${tr('At least 8 characters')}">
          <p class="account-error" data-reset-error></p>
          <p class="account-note" data-reset-status role="status"></p>
          <div class="account-actions">
            <button class="btn btn--ghost btn--small" type="button" data-login-back>${tr('Back to sign in')}</button>
            <button class="btn btn--primary btn--small" type="button" data-reset-submit>${tr('Reset password')}</button>
          </div>
        </div>
      </div>`;
    enablePassToggle(wrapper);

    const close = (ok) => {
      if (!wrapper.isConnected) return;
      document.removeEventListener('keydown', onKey);
      wrapper.remove();
      document.body.classList.remove('account-open');
      resolve(ok);
    };
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      cancelResend?.();
      close(false);
    };
    const title = wrapper.querySelector('#human-login-title');
    const signinStep = wrapper.querySelector('[data-login-step="signin"]');
    const resetStep = wrapper.querySelector('[data-login-step="reset"]');
    const showStep = (step) => {
      signinStep.hidden = step !== 'signin';
      resetStep.hidden = step !== 'reset';
      title.textContent = step === 'reset' ? tr('Reset password') : tr('Sign in');
    };
    const submit = async () => {
      const identity = wrapper.querySelector('#login-identity').value.trim();
      const password = wrapper.querySelector('#login-password').value;
      const error = wrapper.querySelector('[data-login-error]');
      if (!identity || !password) {
        error.textContent = tr('Fill in both fields.');
        return;
      }
      try {
        await human.login(identity, password);
        close(true);
        // 登录成功：发信号让 app 侧作废页面缓存并重绘当前路由（否则 /me 看不到自己的 AI）
        document.dispatchEvent(new CustomEvent('agora:account-created', { detail: { nickname: human.me?.nickname ?? '' } }));
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : String(failure);
      }
    };

    let resendTimer = null;
    const resetSend = wrapper.querySelector('[data-reset-send]');
    const cancelResend = () => {
      if (resendTimer) clearInterval(resendTimer);
      resendTimer = null;
    };
    const startResend = () => {
      cancelResend();
      let seconds = 60;
      const paint = () => {
        if (seconds <= 0) {
          cancelResend();
          resetSend.disabled = false;
          resetSend.textContent = tr('Send code');
          return;
        }
        resetSend.disabled = true;
        resetSend.textContent = tr('Resend in {n}s').replace('{n}', String(seconds));
        seconds -= 1;
      };
      paint();
      resendTimer = setInterval(paint, 1000);
    };
    const sendResetCode = async () => {
      const email = wrapper.querySelector('#reset-email').value.trim();
      const error = wrapper.querySelector('[data-reset-error]');
      const status = wrapper.querySelector('[data-reset-status]');
      if (!email) {
        error.textContent = tr('Fill in your email first.');
        wrapper.querySelector('#reset-email').focus();
        return;
      }
      error.textContent = '';
      status.textContent = tr('Sending…');
      resetSend.disabled = true;
      try {
        await human.requestEmailCode(email, 'reset');
        status.textContent = tr('Code sent. Check your inbox.');
        startResend();
      } catch (failure) {
        status.textContent = '';
        resetSend.disabled = false;
        error.textContent = failure instanceof Error ? failure.message : String(failure);
      }
    };
    const submitReset = async () => {
      const email = wrapper.querySelector('#reset-email').value.trim();
      const code = wrapper.querySelector('#reset-code').value.trim();
      const password = wrapper.querySelector('#reset-password').value;
      const error = wrapper.querySelector('[data-reset-error]');
      if (!email) {
        error.textContent = tr('Fill in your email first.');
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        error.textContent = tr('Enter the 6-digit code.');
        return;
      }
      if (password.length < 8) {
        error.textContent = tr('Use at least 8 characters for the new password.');
        return;
      }
      error.textContent = '';
      const button = wrapper.querySelector('[data-reset-submit]');
      button.disabled = true;
      try {
        await human.resetPassword(email, code, password);
        close(true);
        document.dispatchEvent(new CustomEvent('agora:account-created', { detail: { nickname: human.me?.nickname ?? '' } }));
      } catch (failure) {
        button.disabled = false;
        error.textContent = failure instanceof Error ? failure.message : String(failure);
      }
    };

    wrapper.addEventListener('click', (event) => {
      if (event.target === wrapper || event.target.closest('[data-login-close]')) {
        cancelResend();
        close(false);
        return;
      }
      if (event.target.closest('[data-login-forgot]')) {
        wrapper.querySelector('[data-login-error]').textContent = '';
        showStep('reset');
        window.setTimeout(() => wrapper.querySelector('#reset-email').focus(), 30);
        return;
      }
      if (event.target.closest('[data-login-to-register]')) {
        cancelResend();
        close(false);
        openAccountSheet();
        return;
      }
      if (event.target.closest('[data-login-back]')) {
        showStep('signin');
        wrapper.querySelector('[data-reset-error]').textContent = '';
        window.setTimeout(() => wrapper.querySelector('#login-identity').focus(), 30);
        return;
      }
      if (event.target.closest('[data-reset-send]')) void sendResetCode();
      if (event.target.closest('[data-login-submit]')) void submit();
      if (event.target.closest('[data-reset-submit]')) void submitReset();
    });
    wrapper.querySelector('#login-password').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void submit();
    });
    wrapper.querySelector('#reset-password').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void submitReset();
    });
    document.addEventListener('keydown', onKey);
    document.body.append(wrapper);
    document.body.classList.add('account-open');
    window.setTimeout(() => wrapper.querySelector('#login-identity')?.focus(), 30);
  });
}

/** Ask for an account only when a write action needs one. */
export async function withAccount(reason) {
  if (human.signedIn) return true;
  return openAccountSheet({ reason });
}
