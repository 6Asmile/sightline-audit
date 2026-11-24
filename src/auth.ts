import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, link, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { AuditError } from './config.ts';
import { atomicWrite } from './protocol.ts';

const derive = promisify(scrypt);
const lifetime = 12 * 60 * 60;
const minute = 60_000;
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

type Account = { username: string; display_name: string; salt: string; verifier: string };
function publicProfile({ username, display_name }: Account) { return { username, display_name }; }

function username(value: unknown) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
function password(value: unknown) { return typeof value === 'string' && value.length <= 256 ? value : ''; }
function displayName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 40) throw new AuditError('bad_request', '请输入 1 至 40 字的显示名称。');
  return name;
}

export class WorkbenchAuth {
  private readonly file: string;
  private readonly cookieName: string;
  private readonly tokens = new Map<string, number>();
  private attempts = 0;
  private resetAt = 0;

  constructor(data: string, cookieName: string) {
    this.file = join(data, 'workbench-account.json');
    this.cookieName = cookieName;
  }

  private async account(): Promise<Account | null> {
    try { return JSON.parse(await readFile(this.file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }

  private tokenKey(cookie: string | undefined) {
    const prefix = `${this.cookieName}=`;
    const value = cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
    return value && /^[a-f0-9]{64}$/.test(value) ? digest(value) : '';
  }

  private valid(cookie: string | undefined) {
    const key = this.tokenKey(cookie);
    const expires = this.tokens.get(key);
    if (expires && expires > Date.now()) return true;
    this.tokens.delete(key);
    return false;
  }

  private createCookie() {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    for (const [key, expires] of this.tokens) if (expires <= now) this.tokens.delete(key);
    const oldest = this.tokens.keys().next().value;
    if (this.tokens.size >= 32 && oldest) this.tokens.delete(oldest);
    this.tokens.set(digest(token), now + lifetime * 1000);
    return `${this.cookieName}=${token}; Path=/; Max-Age=${lifetime}; HttpOnly; SameSite=Strict`;
  }

  async status(cookie: string | undefined) {
    const account = await this.account();
    return { initialized: Boolean(account), user: account && this.valid(cookie) ? publicProfile(account) : null };
  }

  async setup(input: Record<string, unknown>) {
    if (await this.account()) throw new AuditError('account_exists', '工作台账号已创建。');
    const login = username(input.username);
    const secret = password(input.password);
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '账号须为 3 至 32 位字母、数字、点、短横线或下划线。');
    if (secret.length < 12) throw new AuditError('bad_request', '密码须为 12 至 256 字符。');
    const salt = randomBytes(24).toString('hex');
    const account: Account = { username: login, display_name: login, salt, verifier: (await derive(secret, salt, 64) as Buffer).toString('hex') };
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const staging = `${this.file}.${randomBytes(12).toString('hex')}.tmp`;
    try {
      await writeFile(staging, JSON.stringify(account), { flag: 'wx', mode: 0o600 });
      await link(staging, this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AuditError('account_exists', '工作台账号已创建。');
      throw error;
    } finally { await rm(staging, { force: true }); }
    return { user: publicProfile(account), cookie: this.createCookie() };
  }

  async login(input: Record<string, unknown>) {
    const account = await this.account();
    if (!account) throw new AuditError('account_missing', '请先创建工作台账号。');
    const now = Date.now();
    if (now >= this.resetAt) { this.resetAt = now + minute; this.attempts = 0; }
    if (this.attempts >= 8) throw new AuditError('auth_rate_limited', '请在一分钟后重试。');
    this.attempts += 1;
    const actual = await derive(password(input.password), account.salt, 64) as Buffer;
    const matches = timingSafeEqual(actual, Buffer.from(account.verifier, 'hex'));
    if (!matches || username(input.username) !== account.username) throw new AuditError('invalid_credentials', '账号或密码不正确。');
    this.attempts = 0;
    return { user: publicProfile(account), cookie: this.createCookie() };
  }

  async update(cookie: string | undefined, input: Record<string, unknown>) {
    const account = await this.account();
    if (!account || !this.valid(cookie)) throw new AuditError('auth_required', '请登录工作台。');
    account.display_name = displayName(input.display_name);
    await atomicWrite(this.file, JSON.stringify(account));
    return publicProfile(account);
  }

  logout(cookie: string | undefined) {
    this.tokens.delete(this.tokenKey(cookie));
    return `${this.cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;
  }
}
