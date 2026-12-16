/**
 * Deleting an account across files (docs/SCOPE.md §9 "Deletes across files"): config.db commits the delete together
 * with a tombstone; the account's rows in history.db / diag.db go after it. If that second step fails (or the process
 * dies in between) the tombstone stays: the id cannot be created again until the rows are gone (creation retries the
 * cleanup first), the start-up / daily sweep finishes the job, and a remnant is never listed under a re-created id.
 */
import { describe, expect, it } from '@jest/globals';
import { ACCOUNT_ROWS_ELSEWHERE, closeDatabases, memoryDatabases, type Databases, type Db } from '../../src/db.js';
import { createRuleStore } from '../../src/rules/store.js';
import { createAccountStore, TOMBSTONE_PENDING_MESSAGE } from '../../src/store/accounts.js';
import { MailError } from '../../src/types.js';

const ACC = { id: 'soc', name: 'SOC', host: 'imap.example.test', username: 'u' };

/** A connection whose writes fail while `broken.on` (a full disk, a lock held elsewhere, a crash mid-way). */
function flaky(db: Db): { db: Db; broken: { on: boolean } } {
  const broken = { on: false };
  const proxy = new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        if (broken.on && (prop === 'exec' || prop === 'prepare')) throw new Error('disk I/O error');
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { db: proxy, broken };
}

const count = (db: Db, sql: string, ...a: string[]): number => Number((db.prepare(sql).get(...a) as { n: number }).n);

function seed(dbs: Databases): void {
  const rules = createRuleStore(dbs.config, { history: dbs.history });
  rules.recordRun({ rule_id: 1, account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: 1, message_id: null, subject: 'old-account-subject', outcome: 'dry_run', actions: [], code: null });
  dbs.diag.prepare(`INSERT INTO log_lines (at, level, ch, msg, account_id, line, bytes) VALUES ('2026-12-16T00:00:00.000Z', 'warn', 'mail', 'm', 'soc', '{}', 2)`).run();
  dbs.diag.prepare(`INSERT INTO imap_traces (account_id, started_at, expires_at, started_by) VALUES ('soc', 't', 't', 'k')`).run();
}

describe('account tombstones', () => {
  it('the per-account tables outside config.db are exactly the ones with an account_id column (audit excepted)', () => {
    const dbs = memoryDatabases();
    for (const name of ['history', 'diag'] as const) {
      const tables = (dbs[name].prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map(t => t.name);
      const withAccount = tables.filter(t => (dbs[name].prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some(c => c.name === 'account_id'));
      expect(withAccount.sort()).toEqual([...ACCOUNT_ROWS_ELSEWHERE[name]].sort());
    }
    closeDatabases(dbs);
  });

  it('a normal delete removes the rows in every file and leaves no tombstone', () => {
    const dbs = memoryDatabases();
    const accounts = createAccountStore(dbs.config, undefined, { history: dbs.history, diag: dbs.diag });
    accounts.create(ACC);
    seed(dbs);
    expect(accounts.remove('soc')).toBe(true);
    expect(count(dbs.history, 'SELECT COUNT(*) AS n FROM rule_runs')).toBe(0);
    expect(count(dbs.diag, 'SELECT COUNT(*) AS n FROM log_lines')).toBe(0);
    expect(count(dbs.diag, 'SELECT COUNT(*) AS n FROM imap_traces')).toBe(0);
    expect(count(dbs.config, 'SELECT COUNT(*) AS n FROM account_tombstones')).toBe(0);
    closeDatabases(dbs);
  });

  it('the second file failing: tombstone kept, re-create refused (409, retryable) until the cleanup succeeds, then done first', () => {
    const dbs = memoryDatabases();
    const h = flaky(dbs.history);
    const accounts = createAccountStore(dbs.config, undefined, { history: h.db, diag: dbs.diag });
    accounts.create(ACC);
    seed(dbs);
    h.broken.on = true;
    expect(accounts.remove('soc')).toBe(true);
    expect(accounts.get('soc')).toBeNull();
    expect(dbs.config.prepare('SELECT pending FROM account_tombstones WHERE account_id = ?').get('soc')).toEqual({ pending: '["history"]' });
    expect(count(dbs.history, 'SELECT COUNT(*) AS n FROM rule_runs WHERE account_id = ?', 'soc')).toBe(1); // the remnant
    expect(count(dbs.diag, 'SELECT COUNT(*) AS n FROM log_lines')).toBe(0); // the healthy file was cleaned
    let err: unknown;
    try { accounts.create(ACC); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(MailError);
    expect(err).toMatchObject({ code: 'conflict', status: 409, retryable: true, message: TOMBSTONE_PENDING_MESSAGE });
    expect(accounts.get('soc')).toBeNull();
    h.broken.on = false;
    accounts.create(ACC); // runs the cleanup first, then creates
    expect(count(dbs.history, 'SELECT COUNT(*) AS n FROM rule_runs WHERE account_id = ?', 'soc')).toBe(0);
    expect(count(dbs.config, 'SELECT COUNT(*) AS n FROM account_tombstones')).toBe(0);
    expect(createRuleStore(dbs.config, { history: dbs.history }).listRuns('soc', { limit: 50 }).runs).toEqual([]);
    closeDatabases(dbs);
  });

  it('the sweep at the next start finishes a cleanup a crash left pending', () => {
    const dbs = memoryDatabases();
    const h = flaky(dbs.history);
    const before = createAccountStore(dbs.config, undefined, { history: h.db, diag: dbs.diag });
    before.create(ACC);
    seed(dbs);
    h.broken.on = true;
    before.remove('soc');
    // "restart": a new store over the same files, history healthy again
    const after = createAccountStore(dbs.config, undefined, { history: dbs.history, diag: dbs.diag });
    expect(after.sweepTombstones()).toEqual({ cleaned: 1, pending: 0 });
    expect(count(dbs.history, 'SELECT COUNT(*) AS n FROM rule_runs')).toBe(0);
    expect(count(dbs.config, 'SELECT COUNT(*) AS n FROM account_tombstones')).toBe(0);
    expect(after.sweepTombstones()).toEqual({ cleaned: 0, pending: 0 });
    closeDatabases(dbs);
  });

  it('defence in depth: a remnant older than the account is never listed, even without a tombstone', () => {
    const dbs = memoryDatabases();
    dbs.history.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uid, subject, outcome, actions) VALUES ('2020-01-01T00:00:00.000Z', 1, 'soc', 'INBOX', 1, 'old-account-subject', 'dry_run', '[]')`).run();
    const accounts = createAccountStore(dbs.config, undefined, { history: dbs.history, diag: dbs.diag });
    accounts.create(ACC);
    const rules = createRuleStore(dbs.config, { history: dbs.history });
    expect(rules.listRuns('soc', { limit: 50 }).runs).toEqual([]);
    rules.recordRun({ rule_id: 1, account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: 2, message_id: null, subject: 'new', outcome: 'dry_run', actions: [], code: null });
    expect(rules.listRuns('soc', { limit: 50 }).runs.map(r => r.subject)).toEqual(['new']);
    expect(rules.listRuns('nobody', { limit: 50 }).runs).toEqual([]);
    closeDatabases(dbs);
  });
});
