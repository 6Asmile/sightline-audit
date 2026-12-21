import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { captchaImage } from './captcha.ts';
import { AuditError } from './config.ts';
import { paginate, type PageRequest } from './pagination.ts';
import { atomicWrite } from './protocol.ts';
import { AuthSessions, digest, token as opaque, tokenFormat, type Identity, type Role } from './auth-sessions.ts';
import { emailAddress, RecoveryCodes } from './auth-mail.ts';

const derive = promisify(scrypt);
const minute = 60_000;
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const randomCode = () => String(randomInt(100_000)).padStart(5, '0');
export const registrationPassword = { min: 8, max: 64 } as const;

type Account = { username: string; display_name: string; salt: string; verifier: string; role?: Role; recovery_email?: string };
type Access = { enabled: boolean; revision: string; deleted_at?: string };
type StoredAccount = { account: Account; role: Role; file: string; dataKey: string; access?: Access };
type Challenge = { hash: string; image: Buffer; expires: number };
type Invite = { username: string; expires: number };
const limitsUntil = (expires: number) => ({ expires, challenge: 0, register: 0, login: 0, mail_send: 0, mail_verify: 0 });
// Legacy keys are plain usernames. A tilde is not valid in a username.
const roleKey = (role: Role, login: string) => `~${role}~${login}`;
type LimitKind = Exclude<keyof ReturnType<typeof limitsUntil>, 'expires'>;
export type Profile = Pick<Account, 'username' | 'display_name' | 'recovery_email'> & { role: Role };
function publicProfile({ account: { username, display_name, recovery_email }, role }: StoredAccount): Profile {
  return { username, display_name, role, ...(recovery_email ? { recovery_email } : {}) };
}
function staffProfile({ account: { username, display_name }, access }: StoredAccount) {
  return { username, display_name, enabled: access?.enabled ?? true };
}

function username(value: unknown) { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
function password(value: unknown) { return typeof value === 'string' && value.length <= 256 ? value : ''; }
function newPassword(value: unknown, confirmation: unknown) {
  const secret = password(value);
  const size = Array.from(secret).length;
  if (size < registrationPassword.min || size > registrationPassword.max) {
    throw new AuditError('bad_request', `密码须为 ${registrationPassword.min} 至 ${registrationPassword.max} 个字符。`);
  }
  if (confirmation !== secret) throw new AuditError('bad_request', '两次密码不一致。');
  return secret;
}
async function passwordFields(secret: string) {
  const salt = randomBytes(24).toString('hex');
  return { salt, verifier: (await derive(secret, salt, 64) as Buffer).toString('hex') };
}
function revision(found: StoredAccount) {
  return digest((found.access?.revision ?? '') + ':' + found.account.verifier);
}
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
  private readonly roleAccountsDir: string;
  private readonly accessDir: string;
  private readonly presenceDir: string;
  private readonly operatorsDir: string;
  private readonly invitesDir: string;
  private readonly sessions: AuthSessions;
  private readonly challenges = { employee: new Map<string, Challenge>(), operator: new Map<string, Challenge>() };
  private readonly writes = new Map<string, Promise<void>>();
  private readonly code: () => string;
  private readonly recovery: RecoveryCodes;
  private readonly dummySalt = opaque();
  private readonly limits = { employee: new Map<string,ReturnType<typeof limitsUntil>>(), operator: new Map<string,ReturnType<typeof limitsUntil>>() };

  constructor(data: string, cookieName: string, code = randomCode, recovery = new RecoveryCodes()) {
    this.ownerFile = join(data, 'workbench-account.json');
    this.accountsDir = join(data, 'accounts');
    this.roleAccountsDir = join(data, 'accounts-by-role');
    this.accessDir = join(data, 'account-access');
    this.presenceDir = join(data, 'account-presence');
    this.operatorsDir = join(data, 'account-operators');
    this.invitesDir = join(data, 'account-invites');
    this.sessions = new AuthSessions(cookieName, Date.now, join(data, 'auth-sessions', `${cookieName}.json`));
    this.code = code;
    this.recovery = recovery;
  }

  get mailConfigured() { return this.recovery.configured; }
  flush() { return this.sessions.flush(); }

  private throttle(role: Role, kind: LimitKind, max: number, subject: string) {
    const now = Date.now();
    const key = subject.slice(0,128);
    const limits = this.limits[role];
    for (const [id, entry] of limits) {
      if (entry.expires > now) break;
      limits.delete(id);
    }
    let limit = limits.get(key);
    if (!limit) {
      if (limits.size >= 2048) throw new AuditError('auth_rate_limited', '操作频繁，请稍后重试。');
      limit = limitsUntil(now + minute);
      limits.set(key,limit);
    }
    if (limit[kind] >= max) throw new AuditError('auth_rate_limited', '操作频繁，请稍后重试。');
    limit[kind]++;
  }

  issue(mode: unknown, role: Role, address = 'local') {
    if (mode !== 'register') throw new AuditError('bad_request', '请从注册页获取验证码。');
    this.throttle(role, 'challenge', 60, 'address:'+address);
    const now = Date.now();
    const challenges = this.challenges[role];
    for (const [id, entry] of challenges) if (entry.expires <= now) challenges.delete(id);
    const oldest = challenges.keys().next().value;
    if (challenges.size >= 128 && oldest) challenges.delete(oldest);
    const id = opaque();
    const code = this.code();
    if (!/^\d{5}$/.test(code)) throw new Error('Invalid challenge generator');
    challenges.set(id, { hash: digest(id + code), image: captchaImage(code), expires: now + 3 * minute });
    const base = role === 'operator' ? '/api/admin/auth' : '/api/auth';
    return { id, image: `${base}/challenge/image?id=${id}` };
  }

  image(id: string, role: Role) {
    const challenge = this.challenges[role].get(id);
    return challenge && challenge.expires > Date.now() ? challenge.image : undefined;
  }

  private verifyRegistration(input: Record<string, unknown>, role: Role, address: string) {
    this.throttle(role, 'register', 100, 'address:'+address);
    this.throttle(role, 'register', 10, 'account:'+username(input.username));
    const id = typeof input.challenge_id === 'string' ? input.challenge_id : '';
    const challenges = this.challenges[role];
    const challenge = challenges.get(id);
    if (!challenge || challenge.expires <= Date.now()) {
      throw new AuditError('captcha_expired', '验证码已失效，请刷新后重试。');
    }
    challenges.delete(id);
    const code = typeof input.captcha === 'string' ? input.captcha.trim() : '';
    if (!/^\d{5}$/.test(code) || !timingSafeEqual(Buffer.from(challenge.hash, 'hex'), Buffer.from(digest(id + code), 'hex'))) {
      throw new AuditError('captcha_incorrect', '验证码不正确，请重新输入。');
    }
  }

  private accountFile(role: Role, login: string) {
    return join(this.roleAccountsDir, role, `${login}.json`);
  }

  private async find(login: string, role: Role): Promise<StoredAccount | null> {
    if (!usernamePattern.test(login)) return null;
    const scopedFile = this.accountFile(role, login);
    const scoped = await readAccount(scopedFile);
    if (scoped) return this.withAccess({ account: scoped, role, file: scopedFile, dataKey: roleKey(role, login) });

    const primary = await readAccount(this.ownerFile);
    if (primary?.username === login) {
      return role === 'operator' ? { account: primary, role, file: this.ownerFile, dataKey: login } : null;
    }
    const file = join(this.accountsDir, `${login}.json`);
    const account = await readAccount(file);
    if (!account) return null;
    const isOperator = account.role === 'operator' || await readJson<true>(join(this.operatorsDir, `${login}.json`));
    if (role !== (isOperator ? 'operator' : 'employee')) return null;
    return this.withAccess({ account, role, file, dataKey: login });
  }

  private async withAccess(found: StoredAccount): Promise<StoredAccount> {
    if (found.role === 'employee') {
      found.access = await readJson<Access>(join(this.accessDir, `${found.dataKey}.json`)) ?? undefined;
    }
    return found;
  }

  private async resolve(identity: Identity) {
    const found = await this.find(identity.username, identity.role);
    if (found && found.access?.enabled !== false &&
        revision(found) === identity.revision) return found;
  }

  private async signIn(found: StoredAccount, previous?: string) {
    const cookies = this.sessions.start({
      username: found.account.username, role: found.role, revision: revision(found),
    }, previous);
    await this.sessions.flush();
    return { user: publicProfile(found), cookies };
  }

  private serialize<T>(role: Role, login: string, update: () => Promise<T>) {
    const key = roleKey(role, login);
    const task = (this.writes.get(key) ?? Promise.resolve()).then(update);
    const pending = task.then(() => {}, () => {});
    this.writes.set(key, pending);
    return task.finally(() => { if (this.writes.get(key) === pending) this.writes.delete(key); });
  }

  async resetLocalOperator(value: unknown, replacement: string) {
    const login = username(value);
    const secret = newPassword(replacement, replacement);
    return this.serialize('operator', login, async () => {
      const found = await this.find(login, 'operator');
      if (!found) throw new AuditError('account_missing', '找不到该管理员账号。');
      await atomicWrite(found.file, JSON.stringify({ ...found.account, ...await passwordFields(secret) }));
    });
  }

  private async requireAccount(cookie: string | undefined, role: Role) {
    const found = await this.sessions.user(cookie, role, (identity) => this.resolve(identity));
    if (!found) throw new AuditError('auth_required', '请登录 sightline-audit。');
    return found;
  }

  private async requirePassword(found: StoredAccount, value: unknown) {
    const actual = await derive(password(value), found.account.salt, 64) as Buffer;
    if (!timingSafeEqual(actual, Buffer.from(found.account.verifier, 'hex'))) {
      throw new AuditError('current_password_invalid', '当前密码不正确。');
    }
  }

  async requestRecoveryEmail(cookie: string | undefined, role: Role, input: Record<string, unknown>) {
    const found = await this.requireAccount(cookie, role);
    const email = emailAddress(input.email);
    this.throttle(role,'mail_send',5,'bind:'+found.account.username);
    this.throttle(role,'mail_send',10,'recipient:'+email);
    await this.requirePassword(found, input.password);
    return this.recovery.issue({ username: found.account.username, role, purpose: 'bind', email, revision: revision(found) }, 'bind');
  }

  async confirmRecoveryEmail(cookie: string | undefined, role: Role, input: Record<string, unknown>) {
    const found = await this.requireAccount(cookie, role);
    this.throttle(role,'mail_verify',12,'bind:'+found.account.username);
    const claim = this.recovery.consume(input.id, input.code, 'bind', role, found.account.username);
    return this.serialize(role, claim.username, async () => {
      const current = await this.resolve(claim);
      if (!current) throw new AuditError('mail_code_invalid', '验证码已失效，请重新获取。');
      current.account.recovery_email = claim.email;
      await atomicWrite(current.file, JSON.stringify(current.account));
      return publicProfile(current);
    });
  }

  async requestPasswordReset(role: Role, input: Record<string, unknown>, address = 'local') {
    const email = emailAddress(input.email);
    const login = username(input.username);
    this.throttle(role,'mail_send',120,'reset-address:'+address);
    this.throttle(role,'mail_send',5,'reset:'+login);
    this.throttle(role,'mail_send',10,'recipient:'+email);
    const found = await this.find(login,role);
    const match = found && found.access?.enabled !== false && found.account.recovery_email === email;
    return this.recovery.issue(match ? { username: found.account.username, role, purpose: 'reset', email, revision: revision(found) } : undefined, 'reset');
  }

  async confirmPasswordReset(role: Role, input: Record<string, unknown>, address = 'local') {
    this.throttle(role,'mail_verify',120,'confirm-address:'+address);
    this.throttle(role,'mail_verify',12,'reset:'+String(input.id ?? ''));
    const secret = newPassword(input.password, input.password_confirm);
    const claim = this.recovery.consume(input.id, input.code, 'reset', role);
    await this.serialize(role, claim.username, async () => {
      const current = await this.resolve(claim);
      if (!current || current.account.recovery_email !== claim.email) {
        throw new AuditError('mail_code_invalid', '验证码已失效，请重新获取。');
      }
      await atomicWrite(current.file, JSON.stringify({ ...current.account, ...await passwordFields(secret) }));
    });
  }

  async changePassword(cookie: string | undefined, role: Role, input: Record<string, unknown>) {
    const found = await this.requireAccount(cookie, role);
    this.throttle(role, 'login', 25, 'account:' + found.account.username);
    const secret = newPassword(input.password, input.password_confirm);
    await this.serialize(role, found.account.username, async () => {
      const current = await this.resolve({ username: found.account.username, role, revision: revision(found) });
      if (!current) throw new AuditError('auth_required', '请登录 sightline-audit。');
      await this.requirePassword(current, input.current_password);
      await atomicWrite(current.file, JSON.stringify({ ...current.account, ...await passwordFields(secret) }));
    });
  }

  async authenticated(cookie: string | undefined, role: Role) {
    const found = await this.sessions.user(cookie, role, (identity) => this.resolve(identity));
    return found ? { user: publicProfile(found), dataKey: found.dataKey } : null;
  }

  async status(cookie: string | undefined, role: Role) {
    const identity = await this.authenticated(cookie, role);
    return identity ? { user: identity.user, session_scope: identity.dataKey } : { user: null };
  }

  async refresh(cookie: string | undefined, role: Role) {
    try {
      const result = await this.sessions.renew(cookie, role, (identity) => this.resolve(identity));
      return { user: publicProfile(result.user), cookies: result.cookies };
    } finally { await this.sessions.flush(); }
  }

  async issueOperatorInvite(value: unknown) {
    const login = username(value);
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '请输入 3 至 32 位有效账号。');
    if (await this.find(login, 'operator')) throw new AuditError('account_exists', '该管理员账号已存在。');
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

  async register(input: Record<string, unknown>, role: Role, previous?: string, address = 'local') {
    this.verifyRegistration(input, role,address);
    const login = username(input.username);
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '账号须为 3 至 32 位字母、数字、点、短横线或下划线。');
    const secret = newPassword(input.password, input.password_confirm);
    return this.serialize(role, login, async () => {
      const duplicate = () => new AuditError('account_exists', '该入口的账号已存在，请登录。');
      if (await this.find(login, role)) throw duplicate();
      const account: Account = { username: login, display_name: input.display_name === undefined ? login : displayName(input.display_name),
        ...await passwordFields(secret), role };
      if (role === 'operator') await this.useOperatorInvite(input.invite, login);
      const file = this.accountFile(role, login);
      if (!(await createAccount(file, account))) throw duplicate();
      return this.signIn({ account, role, file, dataKey: roleKey(role, login) }, previous);
    });
  }

  async login(input: Record<string, unknown>, role: Role, previous?: string, address = 'local') {
    const account = username(input.username);
    this.throttle(role, 'login', 240, 'address:' + address);
    this.throttle(role, 'login', 25, 'account:' + account);
    const found = await this.find(account, role);
    const actual = await derive(password(input.password), found?.account.salt ?? this.dummySalt, 64) as Buffer;
    if (!found || !timingSafeEqual(actual, Buffer.from(found.account.verifier, 'hex'))) {
      throw new AuditError('invalid_credentials', '账号或密码不正确。');
    }
    if (found.access?.enabled === false) throw new AuditError('account_disabled', '账号已停用，请联系运营人员。');
    if (role === 'employee') {
      await atomicWrite(join(this.presenceDir, found.dataKey + '.json'), JSON.stringify(new Date().toISOString())).catch(() => {});
    }
    return this.signIn(found, previous);
  }

  async update(cookie: string | undefined, role: Role, input: Record<string, unknown>) {
    const found = await this.requireAccount(cookie, role);
    return this.serialize(role, found.account.username, async () => {
      const current = await this.resolve({ username: found.account.username, role, revision: revision(found) });
      if (!current) throw new AuditError('auth_required', '请登录 sightline-audit。');
      current.account.display_name = displayName(input.display_name);
      await atomicWrite(current.file, JSON.stringify(current.account));
      return publicProfile(current);
    });
  }

  async staff(query: string, state: string | null, request?: PageRequest) {
    const directories = [this.accountsDir, join(this.roleAccountsDir, 'employee')];
    const entries = await Promise.all(directories.map(async (directory) => {
      try { return await readdir(directory, { withFileTypes: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    }));
    const needle = query.toLowerCase();
    const usernames = new Set(entries.flat().filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -5)));
    const accounts = await Promise.all([...usernames].map((login) => this.find(login, 'employee')));
    const selected = accounts.flatMap((found) => found?.role === 'employee' && !found.access?.deleted_at &&
      [found.account.username, found.account.display_name].some((value) => value.toLowerCase().includes(needle))
      ? [found] : []).sort((left, right) => left.account.username.localeCompare(right.account.username));
    const result = paginate(selected.filter(found => !state || staffProfile(found).enabled === (state === 'enabled')), request);
    const rows = Array.isArray(result) ? result : result.items;
    const profiles = await Promise.all(rows.map(async found => ({
      ...staffProfile(found), dataKey: found.dataKey,
      last_seen: await readJson<string>(join(this.presenceDir, found.dataKey + '.json')),
    })));
    return Array.isArray(result) ? profiles : { ...result, items: profiles };
  }

  async staffIdentity(login: unknown, includeDeleted = false) {
    const found = await this.find(username(login), 'employee');
    if (!found || !includeDeleted && found.access?.deleted_at) throw new AuditError('account_missing', '找不到该员工账号。');
    return { ...staffProfile(found), dataKey: found.dataKey };
  }

  async createStaff(input: Record<string, unknown>) {
    const login = username(input.username);
    if (!usernamePattern.test(login)) throw new AuditError('bad_request', '账号须为 3 至 32 位字母、数字、点、短横线或下划线。');
    const secret = newPassword(input.password, input.password_confirm);
    return this.serialize('employee', login, async () => {
      const duplicate = () => new AuditError('account_exists', '该员工账号已存在。');
      if (await this.find(login, 'employee')) throw duplicate();
      const account: Account = { username: login, display_name: displayName(input.display_name), ...await passwordFields(secret), role: 'employee' };
      if (!await createAccount(this.accountFile('employee', login), account)) throw duplicate();
      return staffProfile({ account, role: 'employee', file: this.accountFile('employee', login), dataKey: roleKey('employee', login) });
    });
  }

  async updateStaff(login: unknown, enabled: unknown, input: Record<string, unknown> = {}, remove = false) {
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new AuditError('bad_request', '请选择员工账号状态。');
    const name = username(login);
    return this.serialize('employee', name, async () => {
      const found = await this.find(name, 'employee');
      if (!found) {
        if (await this.find(name, 'operator')) throw new AuditError('operator_protected', '运营账号不能在员工管理中停用。');
        throw new AuditError('account_missing', '找不到该员工账号。');
      }
      if (found.access?.deleted_at) throw new AuditError('account_missing', '找不到该员工账号。');
      if (input.display_name !== undefined || input.password !== undefined) {
        const patch = {
          ...(input.display_name !== undefined && { display_name: displayName(input.display_name) }),
          ...(input.password !== undefined && await passwordFields(newPassword(input.password, input.password_confirm))),
        };
        const account = { ...found.account, ...patch };
        await atomicWrite(found.file, JSON.stringify(account));
        found.account = account;
      }
      if (remove || typeof enabled === 'boolean' && enabled !== (found.access?.enabled ?? true)) {
        const access: Access = { enabled: remove ? false : enabled as boolean, revision: opaque(), ...(remove && { deleted_at: new Date().toISOString() }) };
        await mkdir(this.accessDir, { recursive: true, mode: 0o700 });
        await atomicWrite(join(this.accessDir, `${found.dataKey}.json`), JSON.stringify(access));
        found.access = access;
      }
      return staffProfile(found);
    });
  }

  async logout(cookie: string | undefined, role: Role) {
    const cookies = this.sessions.logout(cookie, role);
    await this.sessions.flush();
    return cookies;
  }
}
