/**
 * Request volume never decides how long audit evidence survives (docs/SCOPE.md §9 / §10):
 *   - the `audit` log channel carries one line per event (the record; the table is a capped view);
 *   - reads and refusals of one caller are folded per 60 s (count, last_at); writes that ran never are;
 *   - the row cap never removes a row younger than the floor (MAILMANAGER_AUDIT_MIN_KEEP_HOURS);
 *   - a cap prune that removes audit rows logs one warn line with the count and the id range.
 * On the real SQLite store + MailService over the fake mailboxes.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { auditFloorBreach, capTable, CAP_CHECK_EVERY, openDb, pruneOld, resetAuditFloorBreach } from '../../src/db.js';
import { addLogTap, setLogLevel, type LogRecord } from '../../src/log.js';
import { createMailService } from '../../src/mail/service.js';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { AUDIT_ACTIONS, createAuditLog, FOLD_WINDOW_MS, foldPolicy } from '../../src/store/audit.js';
import type { AuditLog, Db, Principal } from '../../src/types.js';
import { createFakeMail } from '../helpers/fake-mail.js';
import { makeAccount, MemoryAccounts, principal, testConfig } from '../mail/support.js';

const count = (db: Db, where = '1 = 1', ...args: string[]): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM audit WHERE ${where}`).get(...args) as { n: number }).n);

describe('audit under a flood', () => {
  let db: Db;
  let t: number;
  let lines: LogRecord[];
  let untap: () => void;

  beforeEach(() => {
    db = openDb(':memory:');
    t = Date.parse('2026-12-16T10:00:00.000Z');
    lines = [];
    untap = addLogTap(rec => { if (rec.ch === 'audit') lines.push(rec); });
  });
  afterEach(() => { untap(); db.close(); setLogLevel('info'); });

  function service(audit: AuditLog) {
    const fake = createFakeMail();
    const mail = createMailService({ config: testConfig(), accounts: new MemoryAccounts([makeAccount('soc')]), audit, factory: fake.factory });
    return { fake, mail };
  }

  it('20 000 refused / download requests from one caller after a genuine write by another: the write row stays, folded counts add up, one log line per event', async () => {
    // a small cap and NO floor: folding alone must keep the table small enough that the write survives
    const audit = createAuditLog(db, () => t, { maxRows: 100, minKeepHours: 0 });
    const { fake, mail } = service(audit);
    const writer = principal('write', null, 'writer');
    const flooder: Principal = { ...principal('read'), name: 'Flooder Display Name', sub: 'u-7f3a' };
    const victim = encodeMessageId(fake.addMessage('soc', 'INBOX', { from: 'a@sender.test', subject: 'evidence' }));
    const other = encodeMessageId(fake.addMessage('soc', 'INBOX', { from: 'b@sender.test', subject: 'other' }));
    await mail.setFlags(writer, 'soc', victim, ['\\Flagged'], []);
    const writeRow = db.prepare(`SELECT id FROM audit WHERE action = 'message.flags' AND outcome = 'ok'`).get() as { id: number };
    expect(writeRow).toBeDefined();

    const N = 10_000;
    for (let i = 0; i < N; i++) {
      t += 50; // 20 000 events over ~17 minutes
      await mail.getRaw(flooder, 'soc', other);
      await expect(mail.move(flooder, 'soc', other, 'Archive')).rejects.toMatchObject({ code: 'forbidden' });
    }

    // the genuine write is still in the table (and was never folded)
    expect(db.prepare('SELECT id, count, outcome FROM audit WHERE id = ?').get(writeRow.id)).toEqual({ id: writeRow.id, count: 1, outcome: 'ok' });
    // folded: one row per key per minute at most, and the counts add up to every event
    const rows = db.prepare(`SELECT action, outcome, code, count, at, last_at FROM audit WHERE actor_sub = ? ORDER BY id`).all(flooder.sub) as Array<{ action: string; outcome: string; code: string | null; count: number; at: string; last_at: string | null }>;
    const minutes = Math.ceil((2 * N * 50) / FOLD_WINDOW_MS);
    expect(rows.length).toBeLessThanOrEqual(2 * (minutes + 1));
    expect(rows.filter(r => r.action === 'message.raw').reduce((n, r) => n + r.count, 0)).toBe(N);
    expect(rows.filter(r => r.action === 'message.move').reduce((n, r) => n + r.count, 0)).toBe(N);
    expect(rows.every(r => r.action === 'message.raw' ? r.outcome === 'ok' : r.outcome === 'refused' && r.code === 'forbidden')).toBe(true);
    for (const r of rows) {
      if (r.count > 1) {
        expect(r.last_at).not.toBeNull();
        expect(Date.parse(r.last_at!) - Date.parse(r.at)).toBeLessThan(FOLD_WINDOW_MS);
      }
    }
    expect(count(db)).toBeLessThan(100); // the cap never had to cut

    // the record: one `audit event` line per event (+ begin + event of the write), every one by sub, never by name
    const events = lines.filter(l => l.msg === 'audit event');
    expect(events.filter(l => l.actor_sub === flooder.sub)).toHaveLength(2 * N);
    expect(events.filter(l => l.actor_sub === writer.sub)).toHaveLength(1);
    expect(lines.filter(l => l.msg === 'audit begin' && l.actor_sub === writer.sub)).toHaveLength(1);
    expect(lines.filter(l => l.msg === 'audit begin' && l.actor_sub === flooder.sub)).toHaveLength(0); // reads / refusals: one line
    expect(JSON.stringify(lines)).not.toContain('Flooder Display Name');
    const sample = events.find(l => l.actor_sub === flooder.sub && l.action === 'message.move')!;
    expect(Object.keys(sample).sort()).toEqual(['account_id', 'action', 'actor_kind', 'actor_sub', 'args_digest', 'at', 'ch', 'code', 'count', 'folded', 'id', 'level', 'ms', 'msg', 'outcome', 't', 'via'].sort());
    expect(sample).toMatchObject({ account_id: 'soc', via: 'rest', outcome: 'refused', code: 'forbidden', actor_kind: 'user' });
  });

  it('a folded row keeps its first time, takes the latest args digest, and the line names the row it went into', () => {
    const audit = createAuditLog(db, () => t, { maxRows: 0 });
    const p = principal('read');
    const ev = (args: unknown) => audit.record({ principal: p, via: 'mcp', action: 'message.copy', accountId: 'soc', args }, 'refused', 'forbidden');
    ev({ a: 1 });
    t += 10_000;
    ev({ a: 2 });
    t += 10_000;
    ev({ a: 3 });
    const rows = audit.list({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 3, at: '2026-12-16T10:00:00.000Z', last_at: '2026-12-16T10:00:20.000Z', outcome: 'refused', code: 'forbidden' });
    const events = lines.filter(l => l.msg === 'audit event');
    expect(events.map(l => [l.id, l.count, l.folded])).toEqual([[rows[0].id, 1, false], [rows[0].id, 2, true], [rows[0].id, 3, true]]);
    expect(rows[0].args_digest).toBe(events[2].args_digest);
    // the window is anchored on the row's FIRST event: 60 s after it, a new row starts
    t += 40_001;
    ev({ a: 4 });
    expect(audit.list({ limit: 10 }).map(r => r.count)).toEqual([1, 3]);
  });

  it('alternating two actions does not defeat folding; another key is another row', () => {
    const audit = createAuditLog(db, () => t, { maxRows: 0 });
    const p = principal('read');
    for (let i = 0; i < 100; i++) {
      t += 100;
      audit.begin({ principal: p, via: 'rest', action: i % 2 ? 'message.raw' : 'message.attachment', accountId: 'soc', args: { i } }).done('ok');
    }
    audit.begin({ principal: p, via: 'rest', action: 'message.raw', accountId: 'soc', args: {} }).done('error', 'message_not_found');
    audit.begin({ principal: p, via: 'mcp', action: 'message.raw', accountId: 'soc', args: {} }).done('ok');
    audit.begin({ principal: principal('read', null, 'someone-else'), via: 'rest', action: 'message.raw', accountId: 'soc', args: {} }).done('ok');
    expect(audit.list({ limit: 50 }).map(r => [r.action, r.via, r.outcome, r.count]).reverse()).toEqual([
      ['message.attachment', 'rest', 'ok', 50], ['message.raw', 'rest', 'ok', 50], ['message.raw', 'rest', 'error', 1], ['message.raw', 'mcp', 'ok', 1], ['message.raw', 'rest', 'ok', 1],
    ]);
    expect(count(db, `outcome = 'started'`)).toBe(0); // a folded event's own 'started' row is gone
  });

  it('a successful change folds only as an IDENTICAL repeat (same args digest); other arguments never fold; failed changes fold', async () => {
    const audit = createAuditLog(db, () => t, { maxRows: 0 });
    const { fake, mail } = service(audit);
    const w = principal('write');
    const id = encodeMessageId(fake.addMessage('soc', 'INBOX', { from: 'a@sender.test', subject: 's' }));
    for (let i = 0; i < 5; i++) { t += 10; await mail.setFlags(w, 'soc', id, ['\\Seen'], []); } // identical toggle x5
    for (let i = 0; i < 3; i++) { t += 10; await mail.setFlags(w, 'soc', id, [`$K${i}`], []); } // three different changes
    expect(audit.list({ limit: 10 }).map(r => [r.outcome, r.count]).reverse()).toEqual([['ok', 5], ['ok', 1], ['ok', 1], ['ok', 1]]);
    const changes = Object.entries(AUDIT_ACTIONS).filter(([, d]) => d.changes).map(([a]) => a);
    for (const action of changes) {
      expect(foldPolicy(action, 'ok')).toBe('identical');
      expect(foldPolicy(action, 'error')).toBe('any');
      expect(foldPolicy(action, 'refused')).toBe('any');
      for (let i = 0; i < 3; i++) { t += 10; audit.begin({ principal: w, via: 'rest', action, accountId: 'soc', args: { i } }).done('ok'); }
      for (let i = 0; i < 2; i++) { t += 10; audit.begin({ principal: w, via: 'rest', action, accountId: 'soc', args: { i } }).done('error', 'mailbox_unavailable'); }
    }
    // each change: 3 distinct ok rows + 1 folded error row
    expect(count(db, `action <> 'message.flags'`)).toBe((changes.length - 1) * 4);
    expect(count(db, `outcome = 'error' AND count = 2`)).toBe(changes.length);
    for (const a of ['message.raw', 'message.attachment', 'message.decrypt', 'webhook.test']) expect(foldPolicy(a, 'ok')).toBe('any');
    expect(foldPolicy('message.raw', 'started')).toBe('never');
    // the log line exists for every event, folded or not
    expect(lines.filter(l => l.msg === 'audit event')).toHaveLength(8 + changes.length * 5);
  });

  it('an action missing from the registry is folded (fail towards bounded) with one warn line', () => {
    const audit = createAuditLog(db, () => t, { maxRows: 0 });
    const w = principal('write');
    for (let i = 0; i < 4; i++) { t += 10; audit.begin({ principal: w, via: 'rest', action: 'thing.unlisted', accountId: 'soc', args: { i } }).done('ok'); }
    expect(audit.list({ limit: 10 }).map(r => r.count)).toEqual([4]);
    expect(lines.filter(l => l.msg === 'audit action not in AUDIT_ACTIONS: treated as foldable')).toHaveLength(1);
  });

  it('a read-role flood of decrypt / download / refused requests stays within the soft cap through folding', async () => {
    const audit = createAuditLog(db, () => t, { maxRows: 200, minKeepHours: 24 });
    const r = principal('read');
    for (let i = 0; i < 30_000; i++) {
      t += 20; // 10 minutes
      const action = ['message.decrypt', 'message.raw', 'message.attachment'][i % 3];
      if (i % 2) audit.begin({ principal: r, via: i % 4 === 1 ? 'mcp' : 'rest', action, accountId: 'soc', args: { i } }).done('ok');
      else audit.record({ principal: r, via: 'rest', action, accountId: 'soc', args: { i } }, 'refused', 'forbidden');
    }
    expect(count(db)).toBeLessThanOrEqual(200);
    expect(Number((db.prepare('SELECT SUM(count) AS n FROM audit').get() as { n: number }).n)).toBe(30_000);
    expect(lines.filter(l => l.msg === 'audit event')).toHaveLength(30_000);
    expect(lines.some(l => l.level === 'warn' || l.level === 'error')).toBe(false); // the cap never had to cut
  });

  it('a write-role flood of DISTINCT changes is stopped by the hard ceiling: newest kept, one error line per prune, diagnose finding', () => {
    resetAuditFloorBreach();
    const audit = createAuditLog(db, () => t, { maxRows: 100, minKeepHours: 24, hardMaxRows: 300 });
    const w = principal('write');
    for (let i = 0; i < 2 * CAP_CHECK_EVERY; i++) { t += 10; audit.begin({ principal: w, via: 'rest', action: 'message.flags', accountId: 'soc', args: { i } }).done('ok'); }
    expect(count(db)).toBe(300); // the floor (24 h) wanted all 1000; the ceiling won
    expect(Number((db.prepare('SELECT MAX(id) AS n FROM audit').get() as { n: number }).n)).toBe(2 * CAP_CHECK_EVERY); // newest kept
    const errors = lines.filter(l => l.level === 'error' && l.ch === 'audit');
    expect(errors).toHaveLength(2); // one per prune (the inline guard ran twice)
    expect(errors[0]).toMatchObject({ rows: 200, younger_than_floor: 200, from_id: 1, to_id: 200, hard_max_rows: 300 });
    expect(errors[1]).toMatchObject({ rows: 500, younger_than_floor: 500, from_id: 201, to_id: 700 });
    expect(auditFloorBreach()).toMatchObject({ rows: 700, from_id: 1, to_id: 700 });
    // pruneOld enforces it too
    for (let i = 0; i < 50; i++) { t += 10; audit.begin({ principal: w, via: 'rest', action: 'message.flags', accountId: 'soc', args: { x: i } }).done('ok'); }
    expect(pruneOld(db, { days: 30, auditMaxRows: 100, auditMinKeepHours: 24, auditHardMaxRows: 300, ruleRunsMaxRows: 0 }, t).audit).toBe(50);
    expect(count(db)).toBe(300);
    resetAuditFloorBreach();
  });

  it('the floor: the cap never removes a row younger than MAILMANAGER_AUDIT_MIN_KEEP_HOURS; older rows go; one warn line with the id range', () => {
    const audit = createAuditLog(db, () => t, { maxRows: 10, minKeepHours: 24, hardMaxRows: 1_000_000 });
    const w = principal('write');
    // 30 rows two days ago, then 2 * CAP_CHECK_EVERY fresh ones (the inline guard runs twice)
    t -= 2 * 86_400_000;
    for (let i = 0; i < 30; i++) audit.begin({ principal: w, via: 'rest', action: 'message.flags', accountId: 'soc', args: { i } }).done('ok');
    t += 2 * 86_400_000;
    for (let i = 0; i < 2 * CAP_CHECK_EVERY; i++) { t += 1; audit.begin({ principal: w, via: 'rest', action: 'message.flags', accountId: 'soc', args: { i } }).done('ok'); }
    expect(count(db)).toBe(2 * CAP_CHECK_EVERY); // every fresh row kept although the cap is 10; the old ones went
    const warns = lines.filter(l => l.msg === 'audit rows removed by the row cap');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: 'warn', rows: 30, from_id: 1, to_id: 30, max_rows: 10 });
    // pruneOld with the same floor: nothing to remove; with no floor: the cap holds
    expect(pruneOld(db, { days: 30, auditMaxRows: 10, ruleRunsMaxRows: 0, auditMinKeepHours: 24, auditHardMaxRows: 1_000_000 }, t).audit).toBe(0);
    expect(pruneOld(db, { days: 30, auditMaxRows: 10, ruleRunsMaxRows: 0, auditMinKeepHours: 0 }, t).audit).toBe(2 * CAP_CHECK_EVERY - 10);
    expect(count(db)).toBe(10);
    expect(lines.filter(l => l.msg === 'audit rows removed by the row cap')).toHaveLength(2);
    expect(capTable(db, 'audit', 10)).toBe(0);
  });

  it('the audit channel is written whatever LOG_LEVEL says, and even when the table write fails', () => {
    setLogLevel('error');
    const audit = createAuditLog(db, () => t, { maxRows: 0 });
    const p: Principal = principal('read');
    audit.record({ principal: p, via: 'rest', action: 'message.move', accountId: 'soc', args: {} }, 'refused', 'forbidden');
    expect(lines.filter(l => l.msg === 'audit event')).toHaveLength(1);
    db.exec('DROP TABLE audit');
    expect(() => audit.record({ principal: p, via: 'rest', action: 'message.copy', accountId: 'soc', args: {} }, 'refused', 'forbidden')).toThrow();
    expect(lines.filter(l => l.msg === 'audit event').at(-1)).toMatchObject({ id: null, action: 'message.copy', outcome: 'refused' });
  });
});
