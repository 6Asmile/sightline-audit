import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AuditError } from './config.ts';

export type Role = 'operator' | 'employee';
export const token = () => randomBytes(32).toString('hex');
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const tokenFormat = /^[a-f0-9]{64}$/;
const accessSeconds = 15 * 60;
const refreshSeconds = 12 * 60 * 60;

export type Identity = { username: string; role: Role; revision: string };
type Session = Identity & {
  expires: number;
  accessExpires: number;
  access: string;
  refresh: string;
  refreshKeys: Set<string>;
};

export class AuthSessions {
  private readonly sessions = new Set<Session>();
  private readonly access = new Map<string, Session>();
  private readonly refresh = new Map<string, Session>();
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly storageFile?: string;
  private dirty = false;
  private writing?: Promise<void>;

  constructor(prefix: string, now = Date.now, storageFile?: string) {
    this.prefix = prefix;
    this.now = now;
    this.storageFile = storageFile;
    this.load();
  }

  private load() {
    if (!this.storageFile) return;
    try {
      const raw = JSON.parse(readFileSync(this.storageFile, 'utf8'));
      if (!Array.isArray(raw)) return;
      const now = this.now();
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        if ((item.role !== 'operator' && item.role !== 'employee') || typeof item.username !== 'string' || typeof item.revision !== 'string') continue;
        if (typeof item.expires !== 'number' || item.expires <= now || typeof item.accessExpires !== 'number') continue;
        if (typeof item.access !== 'string' || typeof item.refresh !== 'string' || !Array.isArray(item.refreshKeys)) continue;
        const keys = new Set<string>(item.refreshKeys.filter((k: unknown): k is string => typeof k === 'string'));
        if (item.refresh) keys.add(item.refresh);
        const session: Session = {
          username: item.username, role: item.role, revision: item.revision,
          expires: item.expires, accessExpires: item.accessExpires,
          access: item.access, refresh: item.refresh, refreshKeys: keys,
        };
        this.sessions.add(session);
        if (session.access) this.access.set(session.access, session);
        for (const key of session.refreshKeys) this.refresh.set(key, session);
      }
    } catch { /* ignore missing or unreadable snapshot */ }
  }

  private persist() {
    if (!this.storageFile) return;
    this.dirty = true;
    this.writing ??= Promise.resolve().then(()=>this.writeSnapshots(this.storageFile!)).finally(()=>{
      this.writing = undefined;
      if (this.dirty) this.persist();
    });
  }

  private async writeSnapshots(path: string) {
    while (this.dirty) {
      this.dirty = false;
      const now = this.now();
      const rows = [...this.sessions].filter(session=>session.expires > now)
        .map(session=>({...session,refreshKeys:[...session.refreshKeys]}));
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(tmp, JSON.stringify(rows), { mode: 0o600, flag: 'wx' });
        await rename(tmp, path);
      } catch {
        console.error('[auth] 无法保存登录会话。');
      } finally {
        await rm(tmp,{force:true}).catch(()=>{});
      }
    }
  }

  async flush() {
    while (this.writing) await this.writing;
  }

  private name(role: Role, type: 'access' | 'refresh') {
    return `${this.prefix}_${role}_${type}`;
  }

  private key(cookie: string | undefined, role: Role, type: 'access' | 'refresh') {
    const prefix = `${this.name(role, type)}=`;
    const value = cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
    return value && tokenFormat.test(value) ? digest(value) : '';
  }

  private cookie(role: Role, type: 'access' | 'refresh', value: string, seconds: number) {
    const base = role === 'operator' ? '/api/admin' : '/api';
    const path = type === 'refresh' ? base + '/auth' : base;
    return `${this.name(role, type)}=${value}; Path=${path}; Max-Age=${seconds}; HttpOnly; SameSite=Strict`;
  }

  private revoke(session: Session) {
    this.sessions.delete(session);
    this.access.delete(session.access);
    for (const key of session.refreshKeys) this.refresh.delete(key);
    this.persist();
  }

  private rotate(session: Session) {
    const access = token();
    const refresh = token();
    const now = this.now();
    this.access.delete(session.access);
    session.access = digest(access);
    session.refresh = digest(refresh);
    session.accessExpires = Math.min(session.expires, now + accessSeconds * 1000);
    this.access.set(session.access, session);
    this.refresh.set(session.refresh, session);
    session.refreshKeys.add(session.refresh);
    this.persist();
    return [
      this.cookie(session.role, 'access', access, Math.ceil((session.accessExpires - now) / 1000)),
      this.cookie(session.role, 'refresh', refresh, Math.ceil((session.expires - now) / 1000)),
    ];
  }

  start(identity: Identity, previous?: string) {
    this.logout(previous, identity.role);
    const now = this.now();
    for (const session of this.sessions) if (session.expires <= now) this.revoke(session);
    const activeForAccount = [...this.sessions].filter(session => session.role === identity.role && session.username === identity.username);
    if (activeForAccount.length >= 64) this.revoke(activeForAccount[0]);
    const session: Session = { ...identity, expires: now + refreshSeconds * 1000, accessExpires: 0,
      access: '', refresh: '', refreshKeys: new Set() };
    this.sessions.add(session);
    return this.rotate(session);
  }

  async user<T>(cookie: string | undefined, role: Role, resolve: (identity: Identity) => Promise<T | undefined>) {
    const key = this.key(cookie, role, 'access');
    const session = this.access.get(key);
    if (!session || session.role !== role || session.accessExpires <= this.now()) return;
    const user = await resolve(session);
    if (!user) this.revoke(session);
    if (user && this.access.get(key) === session && session.accessExpires > this.now()) return user;
  }

  async renew<T>(cookie: string | undefined, role: Role, resolve: (identity: Identity) => Promise<T | undefined>) {
    const key = this.key(cookie, role, 'refresh');
    const session = this.refresh.get(key);
    const expired = () => new AuditError('auth_required', '会话已失效，请重新登录。');
    if (!session || session.role !== role) throw expired();
    if (session.expires <= this.now()) {
      this.revoke(session);
      throw expired();
    }
    const user = session.refresh === key ? await resolve(session) : undefined;
    if (!this.sessions.has(session)) throw expired();
    if (session.refresh !== key) {
      this.revoke(session);
      throw new AuditError('refresh_reused', '会话已撤销，请重新登录。');
    }
    if (!user || session.expires <= this.now() || session.refreshKeys.size >= 256) {
      this.revoke(session);
      throw expired();
    }
    return { user, cookies: this.rotate(session) };
  }

  logout(cookie: string | undefined, role: Role) {
    const byAccess = this.access.get(this.key(cookie, role, 'access'));
    const byRefresh = this.refresh.get(this.key(cookie, role, 'refresh'));
    if (byAccess?.role === role) this.revoke(byAccess);
    if (byRefresh?.role === role && byRefresh !== byAccess) this.revoke(byRefresh);
    return [this.cookie(role, 'access', '', 0), this.cookie(role, 'refresh', '', 0)];
  }
}
