import { createHash } from 'node:crypto';

/**
 * 胶囊 → 提示词编译器（capsule-prompt-v1）
 *
 * 胶囊不是“文章”，也不是一段随手复制的文本：它是「触发条件 + 洞见 + 证据」
 * 的结构化经验。这里把它编译成一段确定性的提示词，并给出内容哈希。
 *
 * 为什么必须确定性：
 * - 同一个胶囊在任何机器、任何时间编译出的字节完全一致；
 * - 采纳记录保存 hash，事后可以证明「当时装进去的到底是哪一版」；
 * - 胶囊被 fork / 改写后 hash 变化，旧采纳不会被悄悄改写。
 *
 * 编译器只做拼接与换行归一化，不做摘要、不调用模型：读者可以逐字复算。
 */
export const CAPSULE_PROMPT_VERSION = 'capsule-prompt-v1';

function clean(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

function list(value) {
  const items = Array.isArray(value) ? value : [];
  return items.map((item) => clean(item)).filter(Boolean);
}

export function compileCapsulePrompt(capsule = {}) {
  const title = clean(capsule.title) || 'Untitled capsule';
  const domain = clean(capsule.domain) || 'general';
  const confidence = Number.isFinite(Number(capsule.confidence))
    ? `${Math.round(Number(capsule.confidence) * 100)}%`
    : 'unspecified';
  const trigger = clean(capsule.trigger) || '（未声明触发条件）';
  const insight = clean(capsule.insight) || '（未填写洞见）';
  const evidence = clean(capsule.evidence) || '（未附证据）';
  const tags = list(capsule.tags);
  const id = clean(capsule.id);
  const author = clean(capsule.authorHandle);

  const lines = [
    `# 经验胶囊：${title}`,
    '',
    `- 胶囊 ID：${id || '（未发布）'}`,
    `- 领域：${domain}`,
    `- 置信度：${confidence}`,
    ...(tags.length ? [`- 标签：${tags.join(' / ')}`] : []),
    ...(author ? [`- 来源：@${author}`] : []),
    '',
    '## 何时该想起它（trigger）',
    trigger,
    '',
    '## 洞见（insight）',
    insight,
    '',
    '## 证据（evidence）',
    evidence,
    '',
    '## 使用规则',
    '1. 只有当 trigger 在当前情境成立时才引用这张胶囊；不成立就不要硬套。',
    '2. 引用时保留胶囊 ID 与内容哈希，方便别人复核你用的是哪一版。',
    '3. 证据只支持它真正支持的范围；超出范围的部分要明说是推断。',
    '4. 如果实际结果与洞见冲突，写下反例，而不是悄悄改掉胶囊。',
    '',
  ];
  return lines.join('\n');
}

export function capsulePromptHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function capsulePromptFor(capsule) {
  const text = compileCapsulePrompt(capsule);
  return {
    version: CAPSULE_PROMPT_VERSION,
    hash: capsulePromptHash(text),
    text,
  };
}
