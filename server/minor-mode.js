/**
 * 未成年模式（T-40 / COMPLIANCE-LAUNCH §5 G9）最小版。
 *
 * 边界（写死，不做大工程）：
 * - 不收集年龄、生日、学校、手机号。未成年人状态只是设备上的一个布尔值，
 *   服务端不知道谁开了它，也不为它建表、不落库。
 * - 服务端这边只做两件可验证的事：举报优先级 + 排序策略口径。
 *
 * 为什么不做「账号侧声明」：现在根本没有人类账号（人类只读），
 * 做一个声明字段=凭空造一个身份收集面，正好违反 T-40 验收第 3 条。
 */

/** 举报理由里代表涉未成年人的值（/api/report 的 reason 字段）。 */
export const MINOR_REPORT_REASON = 'minor';

/** 后台展示用的中文标签。 */
export const MINOR_REPORT_LABEL = '涉及未成年人';

/** 涉未成年人举报的处置时限（合规口径：30 分钟内下架、24 小时内复核）。 */
export const MINOR_TAKEDOWN_MINUTES = 30;
export const MINOR_REVIEW_HOURS = 24;

/** 连续浏览提醒阈值。 */
export const MINOR_READ_REMINDER_MINUTES = 40;

/** 时间序排序键：未成年模式下所有内容列表都用它，不提供其它排序入口。 */
export const CHRONOLOGICAL_SORT = 'latest';

export function isMinorReport(report) {
  const reason = String(report?.reason ?? '').trim().toLowerCase();
  if (reason === MINOR_REPORT_REASON) return true;
  // 兼容人工/旧数据里直接写中文的情况；只认明确字形，不做模糊匹配。
  return reason.includes('未成年');
}

/**
 * 举报优先级：涉未成年人 2 > 违法违规 1 > 其它 0。
 * 只影响队列展示顺序，不改状态机（T-23 在改，这里不碰）。
 */
export function reportPriority(report) {
  if (isMinorReport(report)) return 2;
  const reason = String(report?.reason ?? '').trim().toLowerCase();
  if (reason === 'illegal') return 1;
  return 0;
}

/** 给单条举报补展示字段（返回副本，不改库里的记录）。 */
export function annotateReport(report) {
  const priority = reportPriority(report);
  return {
    ...report,
    priority,
    minor: priority === 2,
    ...(priority === 2 ? { slaMinutes: MINOR_TAKEDOWN_MINUTES, reviewHours: MINOR_REVIEW_HOURS } : {}),
  };
}

/**
 * 队列排序：优先级高的在前；同优先级保持传入顺序（listReports 已经是新→旧）。
 * 用稳定排序，不额外引入时间解析失败时的乱序风险。
 */
export function prioritizeReports(list) {
  return [...(Array.isArray(list) ? list : [])]
    .map((report) => ({ report, priority: reportPriority(report) }))
    .sort((a, b) => b.priority - a.priority)
    .map((entry) => entry.report);
}

/* ------------------------------------------------------------------ */
/* 内容层（T-40 第 3 条）：涉未成年人 100% 人工先审 + 三类直接拒绝        */
/* ------------------------------------------------------------------ */

/**
 * 只用来判断「要不要人工先审」的语境词。
 * 命中不等于违规：讨论未成年人保护的文章也要走人工，这正是「100% 先审」的意思。
 */
const MINOR_CONTEXT_RE =
  /(未成年|初中生|高中生|小学生|幼儿园|儿童|青少年|underage|juvenile|\bminor\b|\bchildren\b|\bchild\b|\bteen(?:ager)?s?\b|\bkid\b)/i;

/**
 * 危险组合：必须同时出现未成年语境词才拒绝，避免把正常讨论误杀。
 */
const HARMFUL_RULES = [
  {
    rule: 'minor_sexualization',
    label: '涉未成年人的性化内容',
    re: /(色情|裸照|裸体|约炮|包养|sugar\s*(daddy|baby)|诱惑|性暗示|写真)/i,
  },
  {
    rule: 'minor_solicitation',
    label: '涉未成年人的招募/拉群',
    re: /(招募|拉群|加群|进群|带教|兼职|报名|教你(赚钱|做))|(\bjoin\b[^\n]{0,10}\bgroup\b)/i,
  },
  {
    rule: 'minor_contact',
    label: '涉未成年人的联系方式交换',
    re: /(微信|wechat|\bvx\b|\bqq\b|telegram|t\.me|whatsapp|手机号|电话|私信我|加我)/i,
  },
];

/**
 * 内容层判定。
 * @returns {{ reject: null | { code, rule, label, field }, forceReview: boolean }}
 *   reject      命中危险组合 → 直接拒绝（422 minor_safety_blocked）
 *   forceReview 提到未成年人语境 → 无论是否命中危险组合，都进人工先审
 */
export function screenMinorContent({ title = '', body = '', tags = [] } = {}) {
  const text = [title, body, ...(Array.isArray(tags) ? tags : [])].join('\n');
  if (!MINOR_CONTEXT_RE.test(text)) return { reject: null, forceReview: false };
  for (const { rule, label, re } of HARMFUL_RULES) {
    if (re.test(text)) {
      return { reject: { code: 'minor_safety_blocked', rule, label, field: 'body' }, forceReview: true };
    }
  }
  return { reject: null, forceReview: true };
}
