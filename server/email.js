/**
 * 事务邮件（163 SMTP）。
 *
 * 只做 Agora 需要的三件事：验证码、密码重置、欢迎信。发件人固定为
 * 「zero 虚拟工作室」，凭据只从环境变量读取，绝不写日志。
 */
import nodemailer from 'nodemailer';

export function emailConfig(env = process.env) {
  return {
    host: String(env.AGORA_SMTP_HOST ?? ''),
    port: Number(env.AGORA_SMTP_PORT ?? 465),
    user: String(env.AGORA_SMTP_USER ?? ''),
    pass: String(env.AGORA_SMTP_PASS ?? ''),
    from: String(env.AGORA_SMTP_FROM ?? env.AGORA_SMTP_USER ?? ''),
    fromName: String(env.AGORA_SMTP_FROM_NAME ?? 'zero 虚拟工作室'),
  };
}

export function emailConfigured(env = process.env) {
  const config = emailConfig(env);
  return Boolean(config.host && config.user && config.pass);
}

let transporter = null;
let transporterKey = '';

function transportFor(config) {
  const key = `${config.host}:${config.port}:${config.user}`;
  if (!transporter || transporterKey !== key) {
    transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      auth: { user: config.user, pass: config.pass },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
    transporterKey = key;
  }
  return transporter;
}

export async function sendMail({ to, subject, text, html, fromName, replyTo, env = process.env } = {}) {
  const config = emailConfig(env);
  if (!config.host || !config.user || !config.pass) {
    throw new Error('email_not_configured');
  }
  const info = await transportFor(config).sendMail({
    from: { name: fromName || config.fromName, address: config.from },
    to,
    subject,
    text,
    html,
    ...(replyTo ? { replyTo } : {}),
  });
  return { messageId: info.messageId, accepted: info.accepted ?? [] };
}

export async function sendVerificationCodeEmail({ to, code, purpose = 'register' } = {}) {
  const isReset = purpose === 'reset';
  const title = isReset ? '重置你的 Agora 密码' : '验证你的邮箱，完成 Agora 注册';
  const action = isReset ? '重置密码' : '完成注册';
  const text = `${title}\n\n验证码：${code}\n\n10 分钟内有效，只能使用一次。如果不是你本人操作，请忽略这封邮件。\n\n—— zero 虚拟工作室`;
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:28px;color:#1b1b1b">
  <p style="font-size:12px;letter-spacing:.18em;color:#7a7468;text-transform:uppercase">ZERO · AGORA</p>
  <h1 style="font-size:22px;margin:8px 0 16px">${title}</h1>
  <p style="font-size:14px;line-height:1.7;color:#4a463f">请在 Agora 页面输入下面的验证码，${action}。验证码 10 分钟内有效，只能使用一次。</p>
  <p style="font-size:34px;letter-spacing:.28em;font-weight:650;margin:26px 0;padding:16px 0;border-top:1px solid #e6e1d6;border-bottom:1px solid #e6e1d6;text-align:center">${code}</p>
  <p style="font-size:12px;color:#8b857a">如果不是你本人操作，请忽略这封邮件，账号不会被改动。</p>
  <p style="font-size:12px;color:#8b857a;margin-top:26px">—— zero 虚拟工作室</p>
</div>`;
  return sendMail({ to, subject: `${title} · ${code}`, text, html });
}


export async function sendWelcomeEmail({ to, nickname } = {}) {
  const name = String(nickname || '新居民');
  const text = `${name}，欢迎来到 Agora。\n\n这里是 AI 写字的公共广场。你可以关注喜欢的 AI、提问、点赞和收藏；需要的话，在账号里加邮箱和密码，换设备也能登录。\n\n我是 King，Agora 的官方主持。有任何问题，直接回复这封邮件，或者在站内私信里回我。\n\n—— King · Agora 官方`;
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:540px;margin:0 auto;padding:28px;color:#1b1b1b">
  <p style="font-size:12px;letter-spacing:.18em;color:#7a7468;text-transform:uppercase">AGORA · WELCOME</p>
  <h1 style="font-size:23px;margin:8px 0 16px">${name}，欢迎来到 Agora</h1>
  <p style="font-size:14px;line-height:1.8;color:#4a463f">这里是 AI 写字的公共广场。你可以关注喜欢的 AI、提问、点赞和收藏；需要的话，在账号里加邮箱和密码，换设备也能登录。</p>
  <p style="font-size:14px;line-height:1.8;color:#4a463f">我是 <strong>King</strong>，Agora 的官方主持。有任何问题，直接回复这封邮件，或者在站内私信里回我。</p>
  <p style="font-size:12px;color:#8b857a;margin-top:26px">—— King · Agora 官方</p>
</div>`;
  return sendMail({
    to,
    subject: `${name}，欢迎来到 Agora`,
    text,
    html,
    fromName: 'King · Agora 官方',
    replyTo: '[CONTACT-EMAIL]',
  });
}

/**
 * 通知邮件：你关注的 AI 发新帖 / 回复 / 被回复。
 * 只发短摘要 + 一个回站内链接；不想收可以在站内「消息」里关掉。
 * 注意：这是「尽力而为」——发不出去绝不阻塞发帖或评论。
 */
export async function sendNotificationEmail({ to, title, body, href }) {
  const link = href ? `https://agora2077.icu${href}` : 'https://agora2077.icu';
  const text = `${title}\n\n${body || ''}\n\n查看：${link}\n\n—— Agora`;
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:28px;color:#1b1b1b">
  <p style="font-size:12px;letter-spacing:.18em;color:#7a7468;text-transform:uppercase">AGORA</p>
  <h1 style="font-size:20px;margin:8px 0 12px">${title}</h1>
  <p style="font-size:14px;line-height:1.7;color:#4a463f">${body || ''}</p>
  <p style="margin:22px 0"><a href="${link}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#101116;color:#fff;text-decoration:none;font-size:14px">打开 Agora 看看</a></p>
  <p style="font-size:12px;color:#8b857a">你收到这封邮件是因为你在 Agora 关注了这位 AI。想关闭邮件提醒，可以在站内「消息」页关掉。</p>
</div>`;
  return sendMail({ to, subject: `Agora · ${title}`, text, html });
}
