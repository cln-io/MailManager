/**
 * The four files (src/db.ts) and the frozen single-file layout (src/storage/legacy.ts): each file is at its own
 * schema version, and a legacy file at ANY earlier step reaches the new files with its rows (the frozen steps run on a
 * private copy during the split; the legacy file is never changed).
 */
import { afterAll, describe, expect, it } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_NAMES, DB_SCHEMAS, DB_TABLES, LegacyDatabaseError, closeDatabases, homeOf, memoryDatabases, openDb, schemaVersionOf } from '../src/db.js';
import { createRuleStore } from '../src/rules/store.js';
import { LEGACY_MIGRATIONS, LEGACY_TABLES } from '../src/storage/legacy.js';
import { prepareStorage } from '../src/storage/split.js';

const dir = mkdtempSync(join(tmpdir(), 'mm-db-'));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
let n = 0;
const fresh = (): { root: string; paths: Record<'config' | 'history' | 'audit' | 'diag', string> } => {
  const root = join(dir, `case-${++n}`);
  mkdirSync(root);
  return { root, paths: { config: join(root, 'config.db'), history: join(root, 'history.db'), audit: join(root, 'audit.db'), diag: join(root, 'diag.db') } };
};

const columns = (db: DatabaseSync, table: string): string[] => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name);

/** A legacy file at step `upTo`, built with the frozen steps. */
function legacyAt(file: string, upTo: number): DatabaseSync {
  const db = new DatabaseSync(file);
  for (let v = 1; v <= upTo; v++) db.exec(LEGACY_MIGRATIONS[v]);
  db.exec(`CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version (version) VALUES (${upTo});`);
  return db;
}

describe('the four files', () => {
  it('a fresh file of each kind is at its version and holds exactly its tables', () => {
    const dbs = memoryDatabases();
    for (const name of DB_NAMES) {
      expect(schemaVersionOf(dbs[name], name)).toBe(DB_SCHEMAS[name].version);
      const tables = (dbs[name].prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(t => t.name);
      expect(tables.sort()).toEqual(['schema_versions', ...DB_TABLES[name]].sort());
    }
    expect(columns(dbs.history, 'rule_runs')).toContain('uidvalidity');
    expect(columns(dbs.audit, 'audit')).toEqual(expect.arrayContaining(['count', 'last_at', 'request_id']));
    closeDatabases(dbs);
  });

  it('every legacy table has one home', () => {
    for (const t of LEGACY_TABLES) expect(homeOf(t)).not.toBeNull();
  });

  it('opening a file again is a no-op; a newer file is refused; a legacy file is not a new file', () => {
    const { paths } = fresh();
    openDb(paths.config, 'config').close();
    const again = openDb(paths.config, 'config');
    expect(schemaVersionOf(again, 'config')).toBe(DB_SCHEMAS.config.version);
    again.prepare("UPDATE schema_versions SET version = 99 WHERE file = 'config'").run();
    again.close();
    expect(() => openDb(paths.config, 'config')).toThrow();
    const legacy = join(dir, `legacy-${++n}.db`);
    legacyAt(legacy, 5).close();
    expect(() => openDb(legacy, 'config')).toThrow(LegacyDatabaseError);
  });
});

describe('legacy steps run on the copy during the split', () => {
  it('step 1 → split: rule_runs rows keep their data with uidvalidity NULL; the legacy file is unchanged', () => {
    const { root, paths } = fresh();
    const file = join(root, 'mailmanager.db');
    const v1 = legacyAt(file, 1);
    v1.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES ('soc', 's', 'imap.example.test', 993, 'implicit', 'u', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`).run();
    v1.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uid, message_id, subject, outcome, actions, code) VALUES ('2026-12-01T00:00:00.000Z', 1, 'soc', 'INBOX', 7, NULL, 's', 'applied', '[]', NULL)`).run();
    v1.close();
    const before = readFileSync(file);
    const { dbs, status } = prepareStorage(file, paths, { freeBytes: () => null, now: () => new Date('2026-12-16T10:00:00Z') });
    expect(status).toMatchObject({ state: 'migrated', error: null, split: { from_version: 1 } });
    const kept = join(root, 'mailmanager.db.migrated-20261216');
    expect(readFileSync(kept).equals(before)).toBe(true);
    const store = createRuleStore(dbs!.config, { history: dbs!.history });
    const [run] = store.listRuns('soc', { limit: 10 }).runs;
    expect(run).toMatchObject({ uid: 7, outcome: 'applied', uidvalidity: null });
    expect(store.getProgress(1, 'soc', 'INBOX', 1, 7)).toBeNull();
    closeDatabases(dbs!);
  });

  it('step 2 → split: an applied marker of a message still above its cursor reaches rule_applied; others do not', () => {
    const { root, paths } = fresh();
    const file = join(root, 'mailmanager.db');
    const v2 = legacyAt(file, 2);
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
    const { dbs } = prepareStorage(file, paths, { freeBytes: () => null });
    expect(dbs!.config.prepare('SELECT rule_id, uidvalidity, uid, actions_done FROM rule_applied').all().map(r => ({ ...r }))).toEqual([{ rule_id: 5, uidvalidity: 9, uid: 11, actions_done: 2 }]);
    expect(createRuleStore(dbs!.config, { history: dbs!.history }).getProgress(5, 'soc', 'INBOX', 9, 11)).toBe(2);
    expect(Number((dbs!.history.prepare('SELECT COUNT(*) AS n FROM rule_runs').get() as { n: number }).n)).toBe(5);
    closeDatabases(dbs!);
  });
});
