import { beforeEach, describe, expect, it } from '@jest/globals';
import { openDb, pruneOld } from '../../src/db.js';
import { createAccountStore } from '../../src/store/accounts.js';
import { createAuditLog, listAudit } from '../../src/store/audit.js';
import { MailError, type AccountStore, type AuditLog, type Db, type Principal } from '../../src/types.js';

const P: Principal = { kind: 'user', name: 'alice', sub: 'u1', role: 'admin', groups: [], scopes: [], clientId: 'c', accounts: null };

let db: Db;
let accounts: AccountStore;
let audit: AuditLog;
let clock = Date.parse('2026-12-01T00:00:00Z');

beforeEach(() => {
  db = openDb(':memory:');
  accounts = createAccountStore(db);
  audit = createAuditLog(db, () => clock);
});

describe('account store', () => {
  it('creates with safe defaults and lists by id', () => {
    const a = accounts.create({ id: 'soc', name: 'SOC', host: 'IMAP.example.test', username: 'soc@example.test' });
    expect(a).toMatchObject({ id: 'soc', host: 'imap.example.test', port: 993, tls: 'implicit', tls_verify: true, enabled: true, allow_writes: false, poll_interval_sec: 60, auth_type: 'password', last_error: null });
    accounts.create({ id: 'abc', name: 'A', host: 'imap.example.test', username: 'a', tls: 'starttls' });
    expect(accounts.list().map(x => x.id)).toEqual(['abc', 'soc']);
    expect(accounts.get('abc')!.port).toBe(143);
  });

  it('refuses duplicate ids and bad fields', () => {
    accounts.create({ id: 'soc', name: 'SOC', host: 'imap.example.test', username: 'u' });
    expect(() => accounts.create({ id: 'soc', name: 'x', host: 'imap.example.test', username: 'u' })).toThrow(expect.objectContaining({ code: 'conflict' }) as unknown as Error);
    expect(() => accounts.create({ id: 'Bad Id', name: 'x', host: 'imap.example.test', username: 'u' })).toThrow(MailError);
    expect(() => accounts.create({ id: 'ok2', name: 'x', host: 'bad host', username: 'u' })).toThrow(MailError);
  });

  it('updates, notes ok / error, removes with rules and runs', () => {
    accounts.create({ id: 'soc', name: 'SOC', host: 'imap.example.test', username: 'u' });
    expect(accounts.update('soc', { allow_writes: true, tls: 'starttls' })).toMatchObject({ allow_writes: true, port: 143 });
    expect(() => accounts.update('nope', { name: 'x' })).toThrow(expect.objectContaining({ code: 'account_not_found' }) as unknown as Error);
    accounts.noteError('soc', 'mailbox_auth_failed');
    expect(accounts.get('soc')!.last_error).toBe('mailbox_auth_failed');
    accounts.noteOk('soc');
    expect(accounts.get('soc')).toMatchObject({ last_error: null, last_error_at: null });
    db.prepare("INSERT INTO rules (account_id, name, match, actions, created_at, updated_at) VALUES ('soc', 'r', '{}', '[]', 't', 't')").run();
    expect(accounts.remove('soc')).toBe(true);
    expect(accounts.remove('soc')).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM rules').get() as { n: number }).n).toBe(0);
  });
});

describe('audit log', () => {
  it('writes started, completes once with outcome, code and ms; digests arguments', () => {
    const h = audit.begin({ principal: P, via: 'rest', action: 'message.move', accountId: 'soc', args: { destination: 'Secret Folder' } });
    expect(audit.list({ limit: 10 })[0]).toMatchObject({ outcome: 'started', actor: 'alice', actor_kind: 'user' });
    clock += 25;
    h.done('error', 'writes_disabled');
    h.done('ok');
    const row = audit.list({ limit: 10 })[0];
    expect(row).toMatchObject({ outcome: 'error', code: 'writes_disabled', ms: 25, account_id: 'soc' });
    expect(row.args_digest).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(row)).not.toContain('Secret Folder');
  });

  it('a null principal or the rules engine is actor_kind system', () => {
    audit.begin({ principal: null, via: 'rules', action: 'x', accountId: null, args: {} }).done('ok');
    audit.begin({ principal: { ...P, sub: 'system:rules', name: 'rules' }, via: 'rules', action: 'y', accountId: null, args: {} }).done('ok');
    expect(audit.list({ limit: 10 }).map(r => r.actor_kind)).toEqual(['system', 'system']);
  });

  it('lists newest first with keyset and filters, the account-set filter, and prunes', () => {
    for (let i = 0; i < 5; i++) audit.begin({ principal: P, via: 'rest', action: i % 2 ? 'rule.update' : 'account.update', accountId: i < 3 ? 'soc' : null, args: { i } }).done('ok');
    const all = audit.list({ limit: 10 });
    expect(all.map(r => r.id)).toEqual([5, 4, 3, 2, 1]);
    expect(audit.list({ limit: 2, before_id: 4 }).map(r => r.id)).toEqual([3, 2]);
    expect(audit.list({ limit: 10, action: 'rule.update' })).toHaveLength(2);
    expect(listAudit(db, { limit: 10, account_ids: ['soc'] }).map(r => r.id)).toEqual([3, 2, 1]);
    expect(listAudit(db, { limit: 10, account_ids: [] })).toEqual([]);
    expect(pruneOld(db, { days: 5, auditMaxRows: 0, ruleRunsMaxRows: 0 }, clock + 10 * 86_400_000)).toMatchObject({ rule_runs: 0, audit: 5, webhook_deliveries: 0 });
  });
});
