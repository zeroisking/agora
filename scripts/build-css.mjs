#!/usr/bin/env node
/**
 * build-css.mjs — 把旧皮肤层压成一份「零特异性的结构基线」。
 *
 * 为什么要这一步：
 * 旧前端叠了 11 层样式表（styles / social / signal / chrome / wire / polish /
 * atelier / harmony / elevate / meridian / mobile），共约 500KB 原始体积。
 * 每一层都在覆写上一层，谁也说不清最终长什么样——而且 CSS 是主要的首屏瓶颈。
 *
 * 重设计不能靠「再加一层」：那只会变成第 12 层。本脚本反着做——
 *   1. 把旧文件里的**视觉**属性（颜色、背景、阴影、字体、字距、行高…）全部剔除，
 *      只保留**结构**属性（display / grid / flex / 定位 / 尺寸 / 间距 / 溢出…）；
 *   2. 把每条选择器包进 :where()，使整份基线的特异性归零；
 *   3. 输出 agora-layout.css，作为新设计层 agora.css 的地板。
 *
 * 结果：新设计层（写在 agora.css，最后加载）永远赢；旧代码只作为
 * 「我没重写到的边角」的兜底结构，不会再偷偷决定外观。
 *
 * 用法： node scripts/build-css.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const OUT = path.join(PUBLIC, 'agora-layout.css');

/** 顺序 = 旧 index.html 的加载顺序（base-strip 之后、vendor 之前）。 */
const SOURCES = [
  'styles.css',
  'social.css',
  'signal.css',
  'chrome.css',
  'wire.css',
  'polish.css',
  'atelier.css',
  'harmony.css',
  'elevate.css',
  'meridian.css',
  'mobile.css',
];

/**
 * 视觉属性清单：从基线里剔除。剩下的都是「形状」而不是「颜色」。
 * 注意 transition / animation / transform / border-radius 保留：
 * 它们不改语义，但决定动效与圆角节奏，丢掉会让旧组件露出直角。
 */
const VISUAL = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'background-position',
  'background-size',
  'background-repeat',
  'background-attachment',
  'background-clip',
  'background-origin',
  'background-blend-mode',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'box-shadow',
  '-webkit-box-shadow',
  'text-shadow',
  'font',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant',
  'font-variant-numeric',
  'font-stretch',
  'font-feature-settings',
  'font-variation-settings',
  'letter-spacing',
  'line-height',
  // 'fill' 刻意不剔除：SVG 的 fill 是语义着色（图谱节点、雷达环、收藏态），
  // 不是装饰性视觉属性。旧层里所有 fill 都绑定具体类，无全局通配，不会污染图标。
  'opacity',
  'filter',
  '-webkit-filter',
  'backdrop-filter',
  'mix-blend-mode',
  'text-decoration-color',
  'text-emphasis',
  'text-emphasis-color',
  'text-transform',
  'caret-color',
  'accent-color',
  '-webkit-text-fill-color',
  '-webkit-text-stroke',
  '-webkit-text-stroke-color',
  '-webkit-text-stroke-width',
  'color-scheme',
]);

/** 简写属性 → 需要拆解成「宽度 + 样式」的边框族。 */
const BORDER_SHORTHANDS = new Set([
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-block',
  'border-inline',
]);

const OUTLINE_SHORTHANDS = new Set(['outline']);

/* ────────────────────────── 解析 ────────────────────────── */

function stripComments(css) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < css.length) {
        if (css[i] === '\\') { i += 2; continue; }
        if (css[i] === ch) { i += 1; break; }
        i += 1;
      }
      out += css.slice(start, i);
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseNodes(css) {
  const nodes = [];
  let i = 0;
  const len = css.length;
  while (i < len) {
    while (i < len && (/\s/.test(css[i]) || css[i] === ';')) i += 1;
    if (i >= len) break;

    let prelude = '';
    let hasBlock = false;
    while (i < len) {
      const ch = css[i];
      if (ch === '"' || ch === "'") {
        const start = i;
        i += 1;
        while (i < len) {
          if (css[i] === '\\') { i += 2; continue; }
          if (css[i] === ch) { i += 1; break; }
          i += 1;
        }
        prelude += css.slice(start, i);
        continue;
      }
      if (ch === '{') { hasBlock = true; break; }
      if (ch === ';') { i += 1; break; }
      prelude += ch;
      i += 1;
    }
    if (!hasBlock) continue; // @import / @charset 之类，丢弃

    i += 1; // 吃掉 '{'
    const start = i;
    let depth = 1;
    while (i < len) {
      const ch = css[i];
      if (ch === '"' || ch === "'") {
        i += 1;
        while (i < len) {
          if (css[i] === '\\') { i += 2; continue; }
          if (css[i] === ch) { i += 1; break; }
          i += 1;
        }
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) break; }
      i += 1;
    }
    const body = css.slice(start, i);
    i += 1; // 吃掉 '}'

    const trimmed = prelude.trim();
    if (trimmed.startsWith('@')) {
      const name = (/^@([a-zA-Z-]+)/.exec(trimmed) || [, ''])[1].toLowerCase();
      if (name === 'media' || name === 'supports' || name === 'layer' || name === 'container') {
        nodes.push({ type: 'at', name, prelude: trimmed, nodes: parseNodes(body) });
      } else {
        // @keyframes / @font-face / @property 等整体保留
        nodes.push({ type: 'raw', prelude: trimmed, body });
      }
      continue;
    }
    nodes.push({ type: 'rule', selector: trimmed, body });
  }
  return nodes;
}

function splitDecls(body) {
  const decls = [];
  let depth = 0;
  let current = '';
  let i = 0;
  const push = () => {
    const text = current.trim();
    current = '';
    if (!text) return;
    const idx = text.indexOf(':');
    if (idx === -1) return;
    const prop = text.slice(0, idx).trim().toLowerCase();
    let value = text.slice(idx + 1).trim();
    let important = false;
    if (/!\s*important$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important$/i, '').trim();
    }
    if (!prop || !value) return;
    decls.push({ prop, value, important });
  };
  while (i < body.length) {
    const ch = body[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < body.length) {
        if (body[i] === '\\') { i += 2; continue; }
        if (body[i] === ch) { i += 1; break; }
        i += 1;
      }
      current += body.slice(start, i);
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ';' && depth === 0) { push(); i += 1; continue; }
    current += ch;
    i += 1;
  }
  push();
  return decls;
}

/** border: 1px solid #ccc → border-width + border-style（颜色丢给新设计层） */
function expandBorderShorthand(prop, value) {
  const parts = value.split(/\s+/).filter(Boolean);
  let width = null;
  let style = null;
  for (const part of parts) {
    if (style === null && /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i.test(part)) {
      style = part;
      continue;
    }
    if (width === null && /^(thin|medium|thick|0|[.\d]+(px|rem|em|%|pt)?)$/i.test(part)) {
      width = part;
      continue;
    }
  }
  const out = [];
  if (width !== null) out.push(`border-width: ${width};`);
  if (style !== null) out.push(`border-style: ${style};`);
  if (prop !== 'border') {
    const side = prop.replace('border-', '');
    if (width !== null) out.push(`border-${side}-width: ${width};`);
    if (style !== null) out.push(`border-${side}-style: ${style};`);
  }
  return out;
}

function filterDecls(body) {
  const out = [];
  // 记录哪些边被设了宽度/样式——颜色被剔除后必须补一个透明色，
  // 否则边框会回落成 currentColor，在深色底上变成刺眼的描边。
  const bordered = new Set();
  let outlined = false;
  for (const decl of splitDecls(body)) {
    const { prop, value } = decl;
    if (prop.startsWith('--')) { out.push(`${prop}: ${value};`); continue; } // 自定义属性原样保留
    if (VISUAL.has(prop)) continue;
    if (BORDER_SHORTHANDS.has(prop)) {
      const expanded = expandBorderShorthand(prop, value);
      out.push(...expanded);
      if (expanded.length) {
        if (prop === 'border') bordered.add('all');
        else bordered.add(prop.replace('border-', ''));
      }
      continue;
    }
    if (OUTLINE_SHORTHANDS.has(prop)) {
      const parts = value.split(/\s+/).filter(Boolean);
      for (const part of parts) {
        if (/^(thin|medium|thick|0|[.\d]+(px|rem|em|%|pt)?)$/i.test(part)) out.push(`outline-width: ${part};`);
        else if (/^(none|dotted|dashed|solid|double)$/i.test(part)) out.push(`outline-style: ${part};`);
      }
      if (out.length) outlined = true;
      continue;
    }
    if (/^border-(width|style)$/.test(prop)) bordered.add('all');
    else if (/^border-(top|right|bottom|left)-(width|style)$/.test(prop)) bordered.add(prop.split('-')[1]);
    out.push(`${prop}: ${value};`);
  }
  for (const side of bordered) {
    if (side === 'all') out.push('border-color: transparent;');
    else out.push(`border-${side}-color: transparent;`);
  }
  if (outlined) out.push('outline-color: transparent;');
  return out;
}

/** 把选择器包进 :where()，让整份基线的特异性归零。 */
function neutralize(selector) {
  // 只在括号外切分：`:not(.a, .b)` 里的逗号不是选择器分隔符。
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of selector) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  const clean = parts.map((part) => part.trim()).filter(Boolean);
  if (!clean.length) return '';
  return `:where(${clean.join(', ')})`;
}

/* ────────────────────────── 合并输出 ──────────────────────────
 *
 * 11 层旧皮肤里同一选择器的同一属性被反复覆写。由于基线特异性归零、
 * 顺序即优先级，「最后写的值」就是最终生效值——所以每个
 * (媒体上下文, 选择器, 属性) 只保留最后一次声明即可。
 */

const collected = new Map(); // context -> Map(selector -> Map(prop -> value))
const order = new Map();     // context -> [selector, ...]

function collect(nodes, context) {
  for (const node of nodes) {
    if (node.type === 'rule') {
      const decls = filterDecls(node.body);
      if (!decls.length) continue;
      const selector = neutralize(node.selector);
      if (!selector) continue;
      if (!collected.has(context)) collected.set(context, new Map());
      if (!order.has(context)) order.set(context, []);
      const bySel = collected.get(context);
      if (!bySel.has(selector)) {
        bySel.set(selector, new Map());
        order.get(context).push(selector);
      }
      const byProp = bySel.get(selector);
      for (const decl of decls) {
        const idx = decl.indexOf(':');
        byProp.set(decl.slice(0, idx).trim(), decl.slice(idx + 1).trim());
      }
    } else if (node.type === 'at') {
      const next = context ? `${context} >> ${node.prelude}` : node.prelude;
      collect(node.nodes, next);
    }
  }
}

function renderMerged() {
  const chunks = [];
  for (const [context, bySel] of collected) {
    const body = [];
    for (const selector of order.get(context)) {
      const byProp = bySel.get(selector);
      const decls = [...byProp.entries()].map(([prop, value]) => `${prop}: ${value};`);
      if (!decls.length) continue;
      body.push(`${selector} {\n${decls.map((d) => `  ${d}`).join('\n')}\n}`);
    }
    if (!body.length) continue;
    if (context) {
      chunks.push(`${context.split(' >> ').join(' {\n')}${context.includes(' >> ') ? '\n' : ''}`);
      // 嵌套 at-rule 需要重建层级
      const parts = context.split(' >> ');
      let inner = body.join('\n\n');
      for (let i = parts.length - 1; i >= 0; i -= 1) inner = `${parts[i]} {\n${inner}\n}`;
      chunks.pop();
      chunks.push(inner);
    } else {
      chunks.push(body.join('\n\n'));
    }
  }
  return chunks.join('\n\n');
}

/* 保留 @keyframes / @font-face：它们是行为与字面资源，整块留下。 */
const rawBlocks = [];

const sources = [];
for (const file of SOURCES) {
  const full = path.join(PUBLIC, file);
  if (!fs.existsSync(full)) {
    console.warn(`[build-css] 跳过缺失文件：${file}`);
    continue;
  }
  const raw = fs.readFileSync(full, 'utf8');
  const nodes = parseNodes(stripComments(raw));
  const kept = [];
  for (const node of nodes) {
    if (node.type === 'raw') {
      rawBlocks.push(`/* ${file} */\n${node.prelude} { ${node.body.replace(/\s+/g, ' ').trim()} }`);
      continue;
    }
    kept.push(node);
  }
  collect(kept, '');
  sources.push(file);
}

const header = `/* =========================================================
   AGORA LAYOUT BASELINE — 由 scripts/build-css.mjs 生成，请勿手改
   ------------------------------------------------------------
   旧皮肤层（${SOURCES.join(' / ')}）的**结构**部分，
   视觉属性已剔除，选择器已用 :where() 降为零特异性，
   同一选择器同一属性只保留最终生效值。

   它只是地板：新设计层 agora.css 永远覆盖它。
   改结构请改 agora.css；改这份文件请改脚本再重跑。
   ========================================================= */

`;

const out = header
  + renderMerged()
  + (rawBlocks.length ? `\n\n/* ── 关键帧与字体声明 ── */\n\n${rawBlocks.join('\n\n')}` : '')
  + '\n';
fs.writeFileSync(OUT, out, 'utf8');
const kb = (Buffer.byteLength(out) / 1024).toFixed(1);
console.log(`[build-css] 写出 ${path.relative(ROOT, OUT)} — ${kb} KB（原始 ${sources.length} 层）`);
