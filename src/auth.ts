import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { captchaImage } from './captcha.ts';
import { AuditError } from './config.ts';
import { atomicWrite } from './protocol.ts';
import { AuthSessions, digest, token as opaque, tokenFormat, type Identity, type Role } from './auth-sessions.ts';

const derive = promisify(scrypt);
const minute = 60_000;
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const randomCode = () => String(randomInt(100_000)).padStart(5, '0');
export const registrationPassword = { min: 8, max: 64 } as const;

type Account = { username: string; display_name: string; salt: string; verifier: string; role?: Role };
type Access = { enabled: boolean; revision: string };
type StoredAccount = { account: Account; role: Role; file: string; access?: Access };
type Challenge = { hash: string; image: Buffer; expires: number; role: Role };
type Invite = { username: string; expires: number };
export type Profile = Pick<Account, 'username' | 'display_name'> & { role: Role };
function publicProfile({ account: { username, display_name }, role }: StoredAccount): Profile { return { username, display_name, role }; }
function staffProfile({ account: { username, display_name }, access }: StoredAccount) {
  return { username, display_name, enabled: access?.enabled ?? true };
}

function username(value: unknown) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
function password(value: unknown) { return typeof value === 'string' && value.length <= 256 ? value : ''; }
function displayName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 40) throw new AuditError('bad_request', '请输入 1 至 40 字的显示名称。');
  return name;
}

async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
const readAccount = (file: string) => readJson<Account>(file);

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
  private readonly accessDir: string;
  private readonly operatorsDir: string;
  private readonly invitesDir: string;
  private readonly sessions: AuthSessions;
  private readonly challenges = new Map<string, Challenge>();
  private readonly code: () => string;
  private readonly dummySalt = opaque();
  private limits = { expires: 0, challenge: 0, register: 0, login: 0 };

  constructor(data: string, cookieName: string, code = randomCode) {
    this.ownerFile = join(data, 'workbench-account.json');
    this.accountsDir = join(data, 'accounts');
    this.accessDir = join(data, 'account-access');
    this.operatorsDir = join(data, 'account-operators');
    this.invitesDir = join(data, 'account-invites');
    this.sessions = new AuthSessions(cookieName);
    this.code = code;
  }

  private throttle(kind: 'challenge' | 'register' | 'login', max: number) {
    const now = Date.now();
    if (now >= this.limits.expires) this.limits = { expires: now + minute, challenge: 0, register: 0, login: 0 };
    if (this.limits[kind] >= max) throw new AuditError('auth_rate_limited', '操作频繁，请稍后重试。');
    this.limits[kind]++;
  }

  issue(mode: unknown, role: Role) {
    if (mode !== 'register') throw new AuditError('bad_request', '请从注册页获取验证码。');
    this.throttle('challenge', 60);
    const now = Date.now();
    for (const [id, entry] of this.challenges) if (entry.expires <= now) this.challenges.delete(id);
    const oldest = this.challenges.keys().next().value;
    if (this.challenges.size >= 128 && oldest) this.challenges.delete(oldest);
    const id = opaque();
    const code = this.code();
    if (!/^\d{5}$/.test(code)) throw new Error('Invalid challenge generator');
    this.challenges.set(id, { hash: digest(id + code), image: captchaImage(code), expires: now + 3 * minute, role });
    const base = role === 'operator' ? '/api/admin/auth' : '/api/auth';
    return { id, image: `${base}/challenge/image?id=${id}` };
  }

  image(id: string, role: Role) {
    const challenge = this.challenges.get(id);
    return challenge && challenge.role === role && challenge.expires > Date.now() ? challenge.image : undefined;
  }

  private verifyRegistration(input: Record<string, unknown>, role: Role) {
    this.throttle('register', 25);
    const id = typeof input.challenge_id === 'string' ? input.challenge_id : '';
    const challenge = this.challenges.get(id);
    if (!challenge || challenge.role !== role || challenge.expires <= Date.now()) {
      throw new AuditError('captcha_expired', '验证码已失效，请刷新后重试。');
    }
    this.challenges.delete(id);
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
    if (!account) return null;
    if (account.role === 'operator' || await readJson<true>(join(this.operatorsDir, `${login}.json`))) return { account, role: 'operator', file };
    const access = await readJson<Access>(join(this.accessDir, `${login}.json`));
    return { account, role: 'employee', file, access: access ?? undefined };
  }

  private async resolve(identity: Identity) {
    const found = await this.find(identity.username);
    if (found && found.access?.enabled !== false && found.role === identity.role &&
        (found.access?.revision ?? '') === identity.revision) return found;
  }

  private signIn(found: StoredAccount, previous?: string) {
    const cookies = this.sessions.start({
      username: found.account.username, role: found.role, revision: found.access?.revision ?? '',
    }, previous);
    return { user: publicProfile(found), cookies };
  }

  async status(cookie: string | undefined, role: Role) {
    const found = await this.sessions.user(cookie, role, (identity) => this.resolve(identity));
    return { user: found ? publicProfile(found) : null };
  }

  async refresh(cookie: string | undefined, role: Role) {
    const result = await this.sessions.renew(cookie, role, (identity) => this.resolve(identity));
    return { user: publicProfile(result.user), cookies: result.cookies };
  }

  async issueOperatorInvite(value: unknown) {
    const login = username(value);
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '请输入 3 至 32 位有效账号。');
    if (await this.find(login)) throw new AuditError('account_exists', '该账号已存在。');
    const invite = opaque();
    const expires = Date.now() + 15 * minute;
    await atomicWrite(join(this.invitesDir, `${digest(invite)}.json`), JSON.stringify({ username: login, expires }));
    return { username: login, invite, expires_at: new Date(expires).toISOString() };
  }

  private async useOperatorInvite(value: unknown, login: string) {
    const invalid = () => new AuditError('invite_invalid', '请输入与该管理员账号对应的有效邀请码。');
    if (typeof value !== 'string' || !tokenFormat.test(value)) throw invalid();
    const file = join(this.invitesDir, `${digest(value)}.json`);
    const invite = await readJson<Invite>(file);
    if (!invite || invite.username !== login || invite.expires <= Date.now()) throw invalid();
    try { await unlink(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw invalid(); throw error; }
  }

  async register(input: Record<string, unknown>, role: Role, previous?: string) {
    this.verifyRegistration(input, role);
    const login = username(input.username);
    const secret = password(input.password);
    const length = Array.from(secret).length;
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '账号须为 3 至 32 位字母、数字、点、短横线或下划线。');
    if (length < registrationPassword.min || length > registrationPassword.max) {
      throw new AuditError('bad_request', `密码须为 ${registrationPassword.min} 至 ${registrationPassword.max} 个字符。`);
    }
    if (input.password_confirm !== secret) throw new AuditError('bad_request', '两次密码不一致。');
    if (await this.find(login)) throw new AuditError('account_exists', '该账号已存在，请登录。');
    const salt = randomBytes(24).toString('hex');
    const account: Account = { username: login, display_name: input.display_name === undefined ? login : displayName(input.display_name),
      salt, verifier: (await derive(secret, salt, 64) as Buffer).toString('hex'), role };
    if (role === 'operator') await this.useOperatorInvite(input.invite, login);
    const path = join(this.accountsDir, `${login}.json`);
    if (!(await createAccount(path, account))) throw new AuditError('account_exists', '该账号已存在，请登录。');
    return this.signIn({ account, role, file: path }, previous);
  }

  async login(input: Record<string, unknown>, role: Role, previous?: string) {
    this.throttle('login', 25);
    const found = await this.find(username(input.username));
    const actual = await derive(password(input.password), found?.account.salt ?? this.dummySalt, 64) as Buffer;
    if (!found || !timingSafeEqual(actual, Buffer.from(found.account.verifier, 'hex')) || found.role !== role) {
      throw new AuditError('invalid_credentials', '账号或密码不正确。');
    }
    if (found.access?.enabled === false) throw new AuditError('account_disabled', '账号已停用，请联系运营人员。');
    return this.signIn(found, previous);
  }

  async update(cookie: string | undefined, role: Role, input: Record<string, unknown>) {
    const found = await this.sessions.user(cookie, role, (identity) => this.resolve(identity));
    if (!found) throw new AuditError('auth_required', '请登录 O2 审核 Agent。');
    found.account.display_name = displayName(input.display_name);
    await atomicWrite(found.file, JSON.stringify(found.account));
    return publicProfile(found);
  }

  async staff(query: string) {
    const owner = await readAccount(this.ownerFile);
    let entries;
    try { entries = await readdir(this.accountsDir, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const needle = query.toLowerCase();
    const entriesToRead = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
    const accounts = await Promise.all(entriesToRead.map((entry) => this.find(entry.name.slice(0, -5), owner)));
    return accounts.flatMap((found) => found?.role === 'employee' &&
      [found.account.username, found.account.display_name].some((value) => value.toLowerCase().includes(needle))
      ? [staffProfile(found)] : []).sort((left, right) => left.username.localeCompare(right.username));
  }

  async updateStaff(login: unknown, enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new AuditError('bad_request', '请选择员工账号状态。');
    const found = await this.find(username(login));
    if (!found) throw new AuditError('account_missing', '找不到该员工账号。');
    if (found.role !== 'employee') throw new AuditError('operator_protected', '运营账号不能在员工管理中停用。');
    if (enabled !== (found.access?.enabled ?? true)) {
      const access: Access = { enabled, revision: opaque() };
      await mkdir(this.accessDir, { recursive: true, mode: 0o700 });
      await atomicWrite(join(this.accessDir, `${found.account.username}.json`), JSON.stringify(access));
      found.access = access;
    }
    return staffProfile(found);
  }

  async recoverOperator(login: unknown) {
    const found = await this.find(username(login));
    if (!found) throw new AuditError('account_missing', '找不到该账号。');
    if (found.role === 'operator') return publicProfile(found);
    if (found.access?.enabled === false) throw new AuditError('account_disabled', '请选择可登录的员工账号。');
    await mkdir(this.operatorsDir, { recursive: true, mode: 0o700 });
    await atomicWrite(join(this.operatorsDir, `${found.account.username}.json`), 'true');
    return publicProfile({ ...found, role: 'operator' });
  }

  logout(cookie: string | undefined, role: Role) {
    return this.sessions.logout(cookie, role);
  }
}
