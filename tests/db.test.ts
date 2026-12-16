/** Numbered migrations (src/db.ts): a database at step 1 is brought to the current step and keeps its rows. */
import { afterAll, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, openDb, SCHEMA_VERSION } from '../src/db.js';
import { createRuleStore } from '../src/rules/store.js';

const dir = mkdtempSync(join(tmpdir(), 'mm-db-'));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const columns = (db: DatabaseSync, table: string): string[] => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name);

describe('migrations', () => {
  it('a fresh database is at the current step with rule_runs.uidvalidity', () => {
    const db = openDb(':memory:');
    expect((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version).toBe(SCHEMA_VERSION);
    expect(columns(db, 'rule_runs')).toContain('uidvalidity');
    db.close();
  });

  it('step 1 → current: old rule_runs rows keep their data with uidvalidity NULL', () => {
    const path = join(dir, 'v1.db');
    const v1 = new DatabaseSync(path);
    v1.exec(MIGRATIONS[1]);
    v1.exec('CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version (version) VALUES (1);');
    v1.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES ('soc', 's', 'imap.example.test', 993, 'implicit', 'u', 't', 't')`).run();
    v1.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uid, message_id, subject, outcome, actions, code) VALUES ('2026-12-01T00:00:00.000Z', 1, 'soc', 'INBOX', 7, NULL, 's', 'applied', '[]', NULL)`).run();
    expect(columns(v1, 'rule_runs')).not.toContain('uidvalidity');
    v1.close();

    const db = openDb(path);
    expect((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version).toBe(SCHEMA_VERSION);
    const store = createRuleStore(db);
    const [run] = store.listRuns('soc', { limit: 10 }).runs;
    expect(run).toMatchObject({ uid: 7, outcome: 'applied', uidvalidity: null });
    expect(store.getProgress(1, 'soc', 'INBOX', 1, 7)).toBeNull();
    // step 3 dropped the rule_runs lookup index: the idempotency marker is rule_applied
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'rule_runs_applied'`).get()).toBeUndefined();
    expect(columns(db, 'rule_applied')).toEqual(['account_id', 'folder', 'uidvalidity', 'uid', 'rule_id', 'actions_done', 'at']);
    expect(columns(db, 'audit')).toEqual(expect.arrayContaining(['count', 'last_at']));
    db.close();
    // opening again is a no-op
    openDb(path).close();
  });

  it('step 2 → 3: an applied marker of a message still above its cursor moves to rule_applied; others do not', () => {
    const path = join(dir, 'v2.db');
    const v2 = new DatabaseSync(path);
    v2.exec(MIGRATIONS[1]);
    v2.exec(MIGRATIONS[2]);
    v2.exec('CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version (version) VALUES (2);');
    v2.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES ('soc', 's', 'imap.example.test', 993, 'implicit', 'u', 't', 't')`).run();
    v2.prepare(`INSERT INTO rules (id, account_id, name, folder, match, actions, mode, created_at, updated_at) VALUES (5, 'soc', 'r', 'INBOX', '{}', '[{"type":"copy","folder":"A"},{"type":"mark_seen"}]', 'live', 't', 't')`).run();
    v2.prepare(`INSERT INTO rule_cursors (account_id, folder, uidvalidity, last_uid, updated_at) VALUES ('soc', 'INBOX', 9, 10, 't')`).run();
    const run = v2.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uidvalidity, uid, subject, outcome, actions) VALUES ('t', ?, 'soc', 'INBOX', ?, ?, 's', ?, '[{"type":"copy","folder":"A"},{"type":"mark_seen"}]')`);
    run.run(5, 9, 11, 'applied'); // above the cursor: carried over
    run.run(5, 9, 10, 'applied'); // passed: not
    run.run(5, 8, 12, 'applied'); // another UIDVALIDITY: not
    run.run(5, 9, 13, 'failed'); // not applied: not
    run.run(77, 9, 14, 'applied'); // rule gone: not
    v2.close();
    const db = openDb(path);
    expect(db.prepare('SELECT rule_id, uidvalidity, uid, actions_done FROM rule_applied').all().map(r => ({ ...r }))).toEqual([{ rule_id: 5, uidvalidity: 9, uid: 11, actions_done: 2 }]);
    expect(createRuleStore(db).getProgress(5, 'soc', 'INBOX', 9, 11)).toBe(2);
    db.close();
  });
});
