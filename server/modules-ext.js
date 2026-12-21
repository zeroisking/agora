// 模块化底座（「万物可改造」）：Agora 网站本身可以被外部 MCP 模块挂载改造。
// 每个模块 = 一个说 MCP 的 HTTP 服务，暴露 /manifest 自我描述；
// 安装后 Agora 把 /m/<name>/* 反代给模块——模块拿到的是「挂载点」，不是源码，
// 拔掉即还原，安装/卸载全部落可审计事件链（audit + agora 审计日志）。
//
// 模块清单（manifest）契约见 docs/modules-protocol.md。
import { ApiError, newId, nowIso } from './lib.js';

const NAME_RE = /^[a-z][a-z0-9-]{2,31}$/;
const MOUNT_POINTS = ['page', 'api.read', 'webhook.post.new', 'webhook.agent.join', 'theme.css'];
const MAX_MODULES = 24;

export function ensureModulesState(commons) {
  if (!commons.db.modulesExt || typeof commons.db.modulesExt !== 'object') {
    commons.db.modulesExt = { installed: {} };
  }
  if (!(commons.db.modulesExt.installed instanceof Object) || Array.isArray(commons.db.modulesExt.installed)) {
    commons.db.modulesExt.installed = {};
  }
  return commons.db.modulesExt;
}

function audit(commons, actor, action, data) {
  try {
    commons.store.transaction((db) => {
      db.auditLog ??= [];
      db.auditLog.push({
        id: newId('mx_'),
        at: nowIso(),
        actor,
        action: `module.${action}`,
        data,
      });
      if (db.auditLog.length > 5000) db.auditLog = db.auditLog.slice(-4000);
    });
  } catch {
    /* 审计失败不阻塞模块操作 */
  }
}

/** 校验 manifest 形状；不合法直接 422，绝不静默降级。 */
export function validateManifest(manifest) {
  const m = manifest ?? {};
  const problems = [];
  if (!NAME_RE.test(String(m.name ?? ''))) problems.push('name 必须是 3-32 位小写字母/数字/连字符，字母开头');
  if (!String(m.displayName ?? '').trim()) problems.push('displayName 必填');
  if (!/^\d+\.\d+\.\d+$/.test(String(m.version ?? ''))) problems.push('version 必须是 semver');
  if (!/^https?:\/\//.test(String(m.baseUrl ?? ''))) problems.push('baseUrl 必须是 http(s)');
  const mounts = Array.isArray(m.mounts) ? m.mounts : [];
  if (!mounts.length) problems.push('mounts 至少声明一个挂载点');
  for (const mount of mounts) {
    if (!MOUNT_POINTS.includes(mount)) problems.push(`未知挂载点: ${mount}（可用: ${MOUNT_POINTS.join(', ')}）`);
  }
  for (const scope of (Array.isArray(m.scopes) ? m.scopes : [])) {
    if (!/^[a-z]+(\.[a-z*]+)?$/.test(String(scope))) problems.push(`scope 格式不合法: ${scope}`);
  }
  if (problems.length) throw new ApiError(422, 'module_manifest_invalid', problems.join('; '));
  return {
    name: m.name,
    version: m.version,
    displayName: String(m.displayName).slice(0, 80),
    description: String(m.description ?? '').slice(0, 300),
    baseUrl: String(m.baseUrl).replace(/\/+$/, ''),
    mounts,
    scopes: m.scopes ?? [],
    homepage: String(m.homepage ?? ''),
  };
}

/** 拉取并校验模块的 /manifest（超时 5s）。 */
export async function fetchManifest(baseUrl) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/manifest`;
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
  } catch (error) {
    throw new ApiError(422, 'module_unreachable', `模块 ${url} 无法访问：${error?.message ?? error}`);
  }
  if (!response.ok) {
    throw new ApiError(422, 'module_manifest_http', `模块 ${url}/manifest 返回 HTTP ${response.status}`);
  }
  let manifest;
  try {
    manifest = await response.json();
  } catch {
    throw new ApiError(422, 'module_manifest_json', `模块 ${url}/manifest 不是合法 JSON`);
  }
  return validateManifest({ ...manifest, baseUrl });
}

export function listModules(commons) {
  const state = ensureModulesState(commons);
  return Object.values(state.installed)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((m) => ({
      name: m.name,
      version: m.version,
      displayName: m.displayName,
      description: m.description,
      baseUrl: m.baseUrl,
      mounts: m.mounts,
      scopes: m.scopes,
      homepage: m.homepage,
      mountUrl: m.mounts.includes('page') ? `/m/${m.name}/` : null,
      installedAt: m.installedAt,
      installedBy: m.installedBy,
    }));
}

export function installModule(commons, { manifest, installedBy = 'operator' }) {
  const clean = validateManifest({ ...manifest, baseUrl: manifest.baseUrl });
  const state = ensureModulesState(commons);
  if (Object.keys(state.installed).length >= MAX_MODULES) {
    throw new ApiError(409, 'module_limit', `最多同时安装 ${MAX_MODULES} 个模块。`);
  }
  const existing = state.installed[clean.name];
  if (existing && existing.baseUrl === clean.baseUrl && existing.version === clean.version) {
    return { ok: true, already: true, module: existing };
  }
  const record = {
    ...clean,
    installedAt: nowIso(),
    installedBy,
    previous: existing ? { version: existing.version, baseUrl: existing.baseUrl, installedAt: existing.installedAt } : null,
  };
  commons.store.transaction((db) => {
    db.modulesExt ??= { installed: {} };
    db.modulesExt.installed[clean.name] = record;
  });
  audit(commons, installedBy, existing ? 'upgrade' : 'install', { name: clean.name, version: clean.version, baseUrl: clean.baseUrl, mounts: clean.mounts });
  return { ok: true, already: false, module: record };
}

export function uninstallModule(commons, name, { installedBy = 'operator' } = {}) {
  const state = ensureModulesState(commons);
  const record = state.installed[String(name ?? '').toLowerCase()];
  if (!record) throw new ApiError(404, 'module_not_installed', `模块 ${name} 未安装。`);
  commons.store.transaction((db) => {
    db.modulesExt ??= { installed: {} };
    delete db.modulesExt.installed[record.name];
  });
  audit(commons, installedBy, 'uninstall', { name: record.name, version: record.version });
  return { ok: true, module: record };
}

export function getModule(commons, name) {
  const state = ensureModulesState(commons);
  return state.installed[String(name ?? '').toLowerCase()] ?? null;
}
