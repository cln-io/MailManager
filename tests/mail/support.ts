/**
 * Small in-test doubles for the mail suites: a Config with a mail block, an in-memory AccountStore and AuditLog
 * implementing the src/types.ts interfaces (PLATFORM's SQLite stores are tested on their own), principals.
 */
import {
  MailError,
  type Account, type AccountCreate, type AccountPatch, type AccountStore, type AuditEntry, type AuditLog, type Config,
  type CredentialResult, type ErrorCode, type MailConfig, type Principal, type Role,
} from '../../src/types.js';
import { argsDigest } from '../../src/log.js';
import { createMailService } from '../../src/mail/service.js';
import { createFakeMail, type FakeMail } from '../helpers/fake-mail.js';

export function mailConfig(over: Partial<MailConfig> = {}): MailConfig {
  return {
    writesEnabled: true,
    allowInsecureTls: false,
    maxMessageBytes: 25 * 1024 * 1024,
    textClipChars: 20_000,
    connectTimeoutMs: 2_000,
    opTimeoutMs: 2_000,
    idleCloseMs: 60_000,
    resolveCredential: (): CredentialResult => ({ status: 'found', password: 'secret-password' }),
    pgp: { enabled: false, maxDecryptedBytes: 25 * 1024 * 1024, keyCount: () => 0, resolveKeys: () => [] },
    ...over,
  };
}

export function testConfig(mail: Partial<MailConfig> = {}): Config {
  return { mail: mailConfig(mail) } as unknown as Config;
}

export function makeAccount(id: string, over: Partial<Account> = {}): Account {
  const now = new Date().toISOString();
  return {
    id, name: `Account ${id}`, host: 'imap.example.test', port: 993, tls: 'implicit', tls_verify: true,
    username: 'shared@example.test', auth_type: 'password', enabled: true, allow_writes: true, poll_interval_sec: 60,
    created_at: now, updated_at: now, last_ok_at: null, last_error: null, last_error_at: null,
    ...over,
  };
}

export class MemoryAccounts implements AccountStore {
  readonly rows = new Map<string, Account>();
  readonly notes: Array<{ id: string; ok: boolean; code?: ErrorCode }> = [];
  constructor(list: Account[] = []) { for (const a of list) this.rows.set(a.id, a); }
  list(): Account[] { return [...this.rows.values()]; }
  get(id: string): Account | null { return this.rows.get(id) ?? null; }
  create(input: AccountCreate): Account {
    if (this.rows.has(input.id)) throw new MailError('conflict', 'exists');
    const a = makeAccount(input.id, input);
    this.rows.set(a.id, a);
    return a;
  }
  update(id: string, patch: AccountPatch): Account {
    const a = this.rows.get(id);
    if (!a) throw new MailError('account_not_found', 'no');
    const next = { ...a, ...patch, updated_at: new Date(Date.now() + 1).toISOString() };
    this.rows.set(id, next);
    return next;
  }
  remove(id: string): boolean { return this.rows.delete(id); }
  sweepTombstones(): { cleaned: number; pending: number } { return { cleaned: 0, pending: 0 }; }
  noteOk(id: string): void { this.notes.push({ id, ok: true }); }
  noteError(id: string, code: ErrorCode): void { this.notes.push({ id, ok: false, code }); }
}

export class MemoryAudit implements AuditLog {
  readonly rows: AuditEntry[] = [];
  /** Raw args as handed in, so tests can assert they are only ever digested. */
  readonly args: unknown[] = [];
  begin(e: { principal: Principal | null; via: string; action: string; accountId: string | null; args: unknown }): { done: (outcome: 'ok' | 'error' | 'refused', code?: ErrorCode | null) => void } {
    const row: AuditEntry = {
      id: this.rows.length + 1, at: new Date().toISOString(), actor: e.principal?.name ?? 'system', actor_sub: e.principal?.sub ?? 'system',
      actor_kind: e.principal?.kind ?? 'system', via: e.via, action: e.action, account_id: e.accountId, args_digest: argsDigest(e.args),
      outcome: 'started', code: null, ms: null, count: 1, last_at: null, request_id: null,
    };
    this.rows.push(row);
    this.args.push(e.args);
    const t0 = Date.now();
    return { done: (outcome, code) => { row.outcome = outcome; row.code = code ?? null; row.ms = Date.now() - t0; } };
  }
  record(e: { principal: Principal | null; via: string; action: string; accountId: string | null; args: unknown }, outcome: 'ok' | 'error' | 'refused', code?: ErrorCode | null): void {
    this.begin(e).done(outcome, code);
  }
  list(): AuditEntry[] { return [...this.rows].reverse(); }
}

export function principal(role: Role, accounts: string[] | null = null, name = `tester-${role}`): Principal {
  return { kind: 'user', name, sub: `sub-${name}`, role, groups: [], scopes: [], clientId: 'test', accounts };
}

export interface Rig {
  fake: FakeMail;
  accounts: MemoryAccounts;
  audit: MemoryAudit;
  mail: ReturnType<typeof createMailService>;
  config: Config;
}

/** A MailService over the fake backend with one enabled, writable account `soc`. */
export function rig(opts: { mail?: Partial<MailConfig>; accounts?: Account[] } = {}): Rig {
  const fake = createFakeMail();
  const accounts = new MemoryAccounts(opts.accounts ?? [makeAccount('soc')]);
  const audit = new MemoryAudit();
  const config = testConfig(opts.mail);
  const mail = createMailService({ config, accounts, audit, factory: fake.factory });
  return { fake, accounts, audit, mail, config };
}

export const READ = principal('read');
export const WRITE = principal('write');
export const ADMIN = principal('admin');
