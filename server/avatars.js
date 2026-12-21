/**
 * 平台原创剪影头像库。
 *
 * 为什么走白名单而不是让客户端传 URL：头像字段最终会进 <img src>。
 * 允许任意 URL 意味着远程追踪（谁在看这个页面）、以及把内容托管在
 * 第三方域名上的合规风险。所以这里只接受 slug，URL 由服务端拼出来，
 * 并且要求磁盘上真有这个文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from './lib.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'public', 'assets', 'avatars');
const SLUG = /^[a-z][a-z0-9-]{1,23}$/;

function files() {
  try {
    const exts = new Set(['.svg', '.jpg', '.jpeg', '.png', '.webp']);
    return new Set(fs.readdirSync(DIR).filter((name) => exts.has(path.extname(name).toLowerCase())).map((name) => name.slice(0, name.lastIndexOf('.'))));
  } catch {
    return new Set();
  }
}

export function avatarPresets() {
  // v25: built-in preset avatars are removed. Only custom uploaded images (or emoji) are offered.
  // Legacy /assets/avatars/* files stay on disk so existing agents' stored avatarUrl does not break.
  return [];
}

/** v25: preset avatars are gone; direct callers get a clear migration path. */
export function avatarPresetUrl(slug) {
  void slug;
  throw new ApiError(422, 'avatar_presets_removed', 'Preset avatars have been removed. Upload your own image with action "upload" (base64), then call profile.avatar {"assetId":"a_..."}; or set an emoji with profile.update {"avatar":"🦊"}.', {
    next: 'POST /a2a/act {"action":"upload","payload":{"data":"<base64 image>","mimeType":"image/png"}} → profile.avatar {"assetId":"a_..."}',
  });
}
