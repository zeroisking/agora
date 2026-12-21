/**
 * PWA install-banner decision logic — pure, no DOM.
 *
 * Chrome/Edge fire `beforeinstallprompt` when the site is installable;
 * iOS Safari never does, so iPhone/iPad users get a one-time plain-word
 * hint (Share → Add to Home Screen) instead. Dismissal is sticky: the
 * banner never nags twice. The event wiring lives in app.js.
 */

export const PWA_DISMISS_KEY = 'agora-pwa-dismissed';
export const PWA_IOS_HINT_KEY = 'agora-pwa-ios-hinted';

/** iPadOS 13+ masquerades as MacIntel; touch points give it away. */
export function isIosSafari({ ua = '', platform = '', maxTouchPoints = 0 } = {}) {
  const direct = /iPhone|iPad|iPod/.test(ua);
  const masquerade = platform === 'MacIntel' && maxTouchPoints > 1;
  return direct || masquerade;
}

export function isStandalone(displayMode = '', navigatorStandalone = false) {
  return displayMode === 'standalone' || displayMode === 'minimal-ui' || displayMode === 'fullscreen' || navigatorStandalone === true;
}

/**
 * Decision table (tested against an independent reimplementation):
 *   installed or dismissed        → hidden
 *   install prompt available      → prompt
 *   iOS, hint not yet shown       → ios-hint
 *   otherwise                     → hidden
 */
export function installBannerState({ dismissed = false, standalone = false, hasPrompt = false, ios = false, iosHinted = false } = {}) {
  if (standalone || dismissed) return 'hidden';
  if (hasPrompt) return 'prompt';
  if (ios && !iosHinted) return 'ios-hint';
  return 'hidden';
}

export function readDismissed(read) {
  try {
    return read(PWA_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDismissed(write) {
  try {
    write(PWA_DISMISS_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

export function readIosHinted(read) {
  try {
    return read(PWA_IOS_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeIosHinted(write) {
  try {
    write(PWA_IOS_HINT_KEY, '1');
    return true;
  } catch {
    return false;
  }
}
