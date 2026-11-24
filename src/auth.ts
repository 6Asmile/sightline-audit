import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { captchaImage } from './captcha.ts';
import { AuditError } from './config.ts';
import { atomicWrite } from './protocol.ts';

const derive = promisify(scrypt);
const lifetime = 12 * 60 * 60;
const minute = 60_000;
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const opaque = () => randomBytes(32).toString('hex');
const randomCode = () => String(randomInt(100_000)).padStart(5, '0');
export const registrationPassword = { min: 8, max: 64 } as const;

type Account = { username: string; display_name: string; salt: string; verifier: string };
type Role = 'operator' | 'employee';
type StoredAccount = { account: Account; role: Role; file: string };
type Challenge = { hash: string; image: Buffer; expires: number };
type Session = { username: string; expires: number };
export type Profile = Pick<Account, 'username' | 'display_name'> & { role: Role };
function publicProfile({ account: { username, display_name }, role }: StoredAccount): Profile { return { username, display_name, role }; }

function username(value: unknown) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
function password(value: unknown) { return typeof value === 'string' && value.length <= 256 ? value : ''; }
function displayName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 40) throw new AuditError('bad_request', '请输入 1 至 40 字的显示名称。');
  return name;
}

async function readAccount(file: string): Promise<Account | null> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

async function createAccount(file: string, account: Account) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const staging = `${file}.${opaque()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(account), { flag: 'wx', mode: 0o600 });
    await link(staging, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally { await rm(staging, { force: true }); }
}

export class WorkbenchAuth {
  private readonly ownerFile: string;
  private readonly accountsDir: string;
  private readonly cookieName: string;
  private readonly tokens = new Map<string, Session>();
  private readonly challenges = new Map<string, Challenge>();
  private readonly code: () => string;
  private readonly dummySalt = opaque();
  private limits = { expires: 0, challenge: 0, register: 0, login: 0 };

  constructor(data: string, cookieName: string, code = randomCode) {
    this.ownerFile = join(data, 'workbench-account.json');
    this.accountsDir = join(data, 'accounts');
    this.cookieName = cookieName;
    this.code = code;
  }

  private throttle(kind: 'challenge' | 'register' | 'login', max: number) {
    const now = Date.now();
    if (now >= this.limits.expires) this.limits = { expires: now + minute, challenge: 0, register: 0, login: 0 };
    if (this.limits[kind] >= max) throw new AuditError('auth_rate_limited', '操作频繁，请稍后重试。');
    this.limits[kind]++;
  }

  issue(mode: unknown) {
    if (mode !== 'register') throw new AuditError('bad_request', '请从注册页获取验证码。');
    this.throttle('challenge', 60);
    const now = Date.now();
    for (const [id, entry] of this.challenges) if (entry.expires <= now) this.challenges.delete(id);
    const oldest = this.challenges.keys().next().value;
    if (this.challenges.size >= 128 && oldest) this.challenges.delete(oldest);
    const id = opaque();
    const code = this.code();
    if (!/^\d{5}$/.test(code)) throw new Error('Invalid challenge generator');
    this.challenges.set(id, { hash: digest(id + code), image: captchaImage(code), expires: now + 3 * minute });
    return { id, image: `/api/auth/challenge/image?id=${id}` };
  }

  image(id: string) {
    const challenge = this.challenges.get(id);
    return challenge && challenge.expires > Date.now() ? challenge.image : undefined;
  }

  private verifyRegistration(input: Record<string, unknown>) {
    this.throttle('register', 25);
    const id = typeof input.challenge_id === 'string' ? input.challenge_id : '';
    const challenge = this.challenges.get(id);
    this.challenges.delete(id);
    if (!challenge || challenge.expires <= Date.now()) {
      throw new AuditError('captcha_expired', '验证码已失效，请刷新后重试。');
    }
    const code = typeof input.captcha === 'string' ? input.captcha.trim() : '';
    if (!/^\d{5}$/.test(code) || !timingSafeEqual(Buffer.from(challenge.hash, 'hex'), Buffer.from(digest(id + code), 'hex'))) {
      throw new AuditError('captcha_incorrect', '验证码不正确，请重新输入。');
    }
  }

  private async find(login: string, owner?: Account | null): Promise<StoredAccount | null> {
    if (!usernamePattern.test(login)) return null;
    const primary = owner === undefined ? await readAccount(this.ownerFile) : owner;
    if (primary?.username === login) return { account: primary, role: 'operator', file: this.ownerFile };
    const file = join(this.accountsDir, `${login}.json`);
    const account = await readAccount(file);
    return account && { account, role: 'employee', file };
  }

  private tokenKey(cookie: string | undefined) {
    const prefix = `${this.cookieName}=`;
    const value = cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
    return value && /^[a-f0-9]{64}$/.test(value) ? digest(value) : '';
  }

  private session(cookie: string | undefined) {
    const key = this.tokenKey(cookie);
    const value = this.tokens.get(key);
    if (value && value.expires > Date.now()) return value;
    this.tokens.delete(key);
  }

  private createCookie(login: string) {
    const token = opaque();
    const now = Date.now();
    for (const [key, session] of this.tokens) if (session.expires <= now) this.tokens.delete(key);
    const oldest = this.tokens.keys().next().value;
    if (this.tokens.size >= 64 && oldest) this.tokens.delete(oldest);
    this.tokens.set(digest(token), { username: login, expires: now + lifetime * 1000 });
    return `${this.cookieName}=${token}; Path=/; Max-Age=${lifetime}; HttpOnly; SameSite=Strict`;
  }

  async status(cookie: string | undefined) {
    const owner = await readAccount(this.ownerFile);
    const session = this.session(cookie);
    const found = session && await this.find(session.username, owner);
    return { initialized: Boolean(owner), user: found ? publicProfile(found) : null };
  }

  async register(input: Record<string, unknown>, firstOnly = false) {
    this.verifyRegistration(input);
    const login = username(input.username);
    const secret = password(input.password);
    const length = Array.from(secret).length;
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '账号须为 3 至 32 位字母、数字、点、短横线或下划线。');
    if (length < registrationPassword.min || length > registrationPassword.max) {
      throw new AuditError('bad_request', `密码须为 ${registrationPassword.min} 至 ${registrationPassword.max} 个字符。`);
    }
    if (input.password_confirm !== secret) throw new AuditError('bad_request', '两次密码不一致。');
    let owner = await readAccount(this.ownerFile);
    if ((firstOnly && owner) || (await this.find(login, owner))) throw new AuditError('account_exists', '该账号已存在，请登录。');
    const salt = randomBytes(24).toString('hex');
    const account: Account = { username: login, display_name: input.display_name === undefined ? login : displayName(input.display_name),
      salt, verifier: (await derive(secret, salt, 64) as Buffer).toString('hex') };
    if (!owner && await createAccount(this.ownerFile, account)) {
      return { user: publicProfile({ account, role: 'operator', file: this.ownerFile }), cookie: this.createCookie(login) };
    }
    owner ??= await readAccount(this.ownerFile);
    if (firstOnly || owner?.username === login) throw new AuditError('account_exists', '该账号已存在，请登录。');
    const path = join(this.accountsDir, `${login}.json`);
    if (!(await createAccount(path, account))) throw new AuditError('account_exists', '该账号已存在，请登录。');
    return { user: publicProfile({ account, role: 'employee', file: path }), cookie: this.createCookie(login) };
  }

  async login(input: Record<string, unknown>) {
    this.throttle('login', 25);
    const found = await this.find(username(input.username));
    const actual = await derive(password(input.password), found?.account.salt ?? this.dummySalt, 64) as Buffer;
    if (!found || !timingSafeEqual(actual, Buffer.from(found.account.verifier, 'hex'))) {
      throw new AuditError('invalid_credentials', '账号或密码不正确。');
    }
    return { user: publicProfile(found), cookie: this.createCookie(found.account.username) };
  }

  async update(cookie: string | undefined, input: Record<string, unknown>) {
    const session = this.session(cookie);
    const found = session && await this.find(session.username);
    if (!found) throw new AuditError('auth_required', '请登录 O2 审核 Agent。');
    found.account.display_name = displayName(input.display_name);
    await atomicWrite(found.file, JSON.stringify(found.account));
    return publicProfile(found);
  }

  logout(cookie: string | undefined) {
    this.tokens.delete(this.tokenKey(cookie));
    return `${this.cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;
  }
}
