import { randomInt, timingSafeEqual } from 'node:crypto';
import nodemailer from 'nodemailer';
import { digest, token, type Role } from './auth-sessions.ts';
import { AuditError } from './config.ts';

const lifetime = 10 * 60_000;
const cooldown = 60_000;
type Purpose = 'bind' | 'reset';
export type AuthMailer = (recipient: string, purpose: Purpose | 'test', code: string) => Promise<void>;
type Claim = { username: string; role: Role; purpose: Purpose; email: string; revision: string };
type Code = Claim & { id: string; hash: string; expires: number; attempts: number };

export function emailAddress(value: unknown) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email)) {
    throw new AuditError('bad_request', '请输入有效邮箱。');
  }
  return email;
}

export function smtpMailer(env: NodeJS.ProcessEnv): AuthMailer | undefined {
  const host = env.AUDIT_SMTP_HOST?.trim();
  const from = env.AUDIT_SMTP_FROM?.trim();
  const user = env.AUDIT_SMTP_USER?.trim();
  const pass = env.AUDIT_SMTP_PASSWORD?.trim();
  const port = Number(env.AUDIT_SMTP_PORT || 465);
  if (!host || !from || Boolean(user) !== Boolean(pass) || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const client = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port !== 465,
    auth: user && pass ? { user, pass } : undefined,
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 12000,
  });
  return async (recipient, purpose, code) => {
    if (purpose==='test') {
      await client.sendMail({from,to:recipient,subject:'sightline-audit · 邮件服务测试',text:'sightline-audit 已连接邮件服务。'});
      return;
    }
    const action = purpose === 'bind' ? '绑定恢复邮箱' : '重置密码';
    await client.sendMail({ from, to: recipient, subject: 'sightline-audit · ' + action,
      text: `你的${action}验证码是 ${code}，10 分钟内有效，仅可使用一次。请勿向他人提供验证码。` });
  };
}

export class RecoveryCodes {
  private readonly codes = new Map<string, Code>();
  private readonly recent = new Map<string, { until: number; id: string }>();
  private mail?: AuthMailer;
  private readonly onDeliveryError?: () => void;
  constructor(mail?: AuthMailer, onDeliveryError?: () => void) {
    this.mail = mail;
    this.onDeliveryError = onDeliveryError;
  }

  setMailer(mail?:AuthMailer) {this.mail=mail;}

  get configured() { return Boolean(this.mail); }

  async issue(claim: Claim | undefined, purpose: Purpose) {
    if (!this.mail) throw new AuditError('mail_unconfigured', '请联系管理员协助重置密码。');
    const now = Date.now();
    for (const [id, code] of this.codes) if (code.expires <= now) this.codes.delete(id);
    for (const [key, recent] of this.recent) if (recent.until + lifetime <= now) this.recent.delete(key);
    const id = token();
    const sent = { id, retry_after: cooldown / 1000 };
    if (!claim) return sent;
    const key = claim.purpose + ':' + claim.role + ':' + claim.username;
    const prior = this.recent.get(key);
    if (prior && prior.until > now) {
      if (purpose === 'bind') throw new AuditError('auth_rate_limited', '刚发送过验证码，请稍后再试。');
      return sent;
    }
    if (prior) this.codes.delete(prior.id);
    const value = String(randomInt(1_000_000)).padStart(6, '0');
    this.recent.set(key, { id, until: now + cooldown });
    this.codes.set(id, { ...claim, id, hash: digest(id + value), expires: now + lifetime, attempts: 5 });
    const deliver = this.mail(claim.email, purpose, value).catch(() => {
      this.codes.delete(id);
      if (this.recent.get(key)?.id === id) this.recent.delete(key);
      this.onDeliveryError?.();
      throw new AuditError('mail_unavailable', '邮件暂时无法发送，请稍后重试。');
    });
    if (purpose === 'bind') await deliver;
    else void deliver.catch(() => {});
    return sent;
  }

  consume(id: unknown, value: unknown, purpose: Purpose, role: Role, username?: string) {
    const entry = typeof id === 'string' ? this.codes.get(id) : undefined;
    const invalid = () => new AuditError('mail_code_invalid', '验证码不正确或已失效，请重新获取。');
    if (!entry || entry.purpose !== purpose || entry.role !== role || (username && entry.username !== username)) throw invalid();
    if (entry.expires <= Date.now() || --entry.attempts <= 0) this.codes.delete(entry.id);
    const supplied = typeof value === 'string' && /^\d{6}$/.test(value) ? value : '';
    if (entry.expires <= Date.now() || !timingSafeEqual(Buffer.from(entry.hash, 'hex'), Buffer.from(digest(entry.id + supplied), 'hex'))) throw invalid();
    this.codes.delete(entry.id);
    return entry;
  }
}
