/**
 * The boot-time split of the single-file database (src/storage/split.ts, docs/UPGRADING.md): lossless, verified,
 * resumable after a kill at any step without duplicates, refusing when the legacy file changed or when both layouts
 * hold data, and the four files survive deleting diag.db / audit.db while stopped.
 */
import { afterAll, describe, expect, it } from '@jest/globals';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_NAMES, DB_SCHEMAS, closeDatabases, schemaVersionOf, type Databases } from '../../src/db.js';
import { createAccountStore } from '../../src/store/accounts.js';
import { createRuleStore } from '../../src/rules/store.js';
import { listAudit } from '../../src/store/audit.js';
import { openStorage } from '../../src/storage/boot.js';
import { SPLIT_MAP, prepareStorage, type PrepareOptions } from '../../src/storage/split.js';
import { makeConfig } from '../diagnose/fixtures.js';
import { buildLegacy } from '../helpers/legacy.js';
import { capturedLogs, clearLogs } from '../helpers/logs.js';

const root = mkdtempSync(join(tmpdir(), 'mm-split-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

let n = 0;
interface Case { dir: string; legacy: string; paths: Record<'config' | 'history' | 'audit' | 'diag', string> }
function newCase(): Case {
  const dir = join(root, `c${++n}`);
  mkdirSync(dir);
  return { dir, legacy: join(dir, 'mailmanager.db'), paths: { config: join(dir, 'config.db'), history: join(dir, 'history.db'), audit: join(dir, 'audit.db'), diag: join(dir, 'diag.db') } };
}
const NOW = new Date('2026-12-16T10:00:00.000Z');
const opts = (o: PrepareOptions = {}): PrepareOptions => ({ freeBytes: () => null, now: () => NOW, ...o });
const count = (db: DatabaseSync, t: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
const kept = (c: Case, suffix = ''): string => `${c.legacy}.migrated-20261216${suffix}`;

function expectAllRows(dbs: Databases, rows: Record<string, number>): void {
  for (const { table, to } of SPLIT_MAP) expect([table, count(dbs[to], table)]).toEqual([table, rows[table] ?? 0]);
}

/** The rows of every legacy table, for "the kept file is what was there" checks. */
function legacyContent(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return JSON.stringify(SPLIT_MAP.map(({ table }) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  } finally { db.close(); }
}

describe('fresh install', () => {
  it('no legacy file: the four files are created at their versions; the next start is `current`', () => {
    const c = newCase();
    const first = prepareStorage(c.legacy, c.paths, opts());
    expect(first.status).toMatchObject({ state: 'fresh', legacy: null, error: null });
    for (const name of DB_NAMES) expect(schemaVersionOf(first.dbs![name], name)).toBe(DB_SCHEMAS[name].version);
    closeDatabases(first.dbs!);
    for (const p of Object.values(c.paths)) expect(existsSync(p)).toBe(true);
    const second = prepareStorage(c.legacy, c.paths, opts());
    expect(second.status.state).toBe('current');
    closeDatabases(second.dbs!);
  });
});

describe('the split', () => {
  it('moves every row (ids, sequences, WAL content) and keeps the legacy file renamed with its content', () => {
    const c = newCase();
    const { db, fill } = buildLegacy(c.legacy, { keepOpen: true }); // left open: its last rows are still in the -wal file
    expect(existsSync(`${c.legacy}-wal`)).toBe(true);
    const before = (() => { const r = new DatabaseSync(c.legacy, { readOnly: true }); try { return JSON.stringify(SPLIT_MAP.map(({ table }) => r.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())); } finally { r.close(); } })();
    db!.close();
    const { dbs, status } = prepareStorage(c.legacy, c.paths, opts());
    expect(status).toMatchObject({ state: 'migrated', error: null, warnings: [], legacy: { kept_as: 'mailmanager.db.migrated-20261216' }, split: { from_version: 5, resumed: 0 } });
    expect(status.split!.tables).toEqual(Object.fromEntries(SPLIT_MAP.map(({ table }) => [table, fill.rows[table] ?? 0])));
    expectAllRows(dbs!, fill.rows);
    expect(existsSync(c.legacy)).toBe(false);
    expect(existsSync(`${c.legacy}-wal`)).toBe(false);
    expect(legacyContent(kept(c))).toBe(before);
    // the stores work on the new files; the AUTOINCREMENT high-water mark came along (rule 4 was deleted)
    const accounts = createAccountStore(dbs!.config, undefined, { history: dbs!.history });
    expect(accounts.list().map(a => a.id)).toEqual(['hr', 'soc']);
    const rules = createRuleStore(dbs!.config, { history: dbs!.history });
    expect(rules.list('soc').map(r => r.id)).toEqual([1, 2, 3]);
    expect(rules.create('soc', { name: 'new', match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'x' }] }, actions: [{ type: 'mark_seen' }] }).id).toBe(5);
    expect(rules.listRuns('soc', { limit: 500 }).runs).toHaveLength(50);
    expect(listAudit(dbs!.audit, { limit: 500 })).toHaveLength(50);
    expect(rules.getProgress(1, 'soc', 'INBOX', 9, 101)).toBe(1);
    closeDatabases(dbs!);
    // the next start: current, the kept file reported
    const again = prepareStorage(c.legacy, c.paths, opts());
    expect(again.status).toMatchObject({ state: 'current', legacy: { kept_as: 'mailmanager.db.migrated-20261216', migrated_at: NOW.toISOString() } });
    expect(again.status.legacy!.bytes).toBeGreaterThan(0);
    expectAllRows(again.dbs!, { ...fill.rows, rules: fill.rows.rules + 1 }); // + the rule created above
    closeDatabases(again.dbs!);
  });

  it('an older legacy schema is upgraded on a private copy; the legacy file itself is not changed', () => {
    const c = newCase();
    buildLegacy(c.legacy, { version: 3 });
    const { dbs, status } = prepareStorage(c.legacy, c.paths, opts());
    expect(status).toMatchObject({ state: 'migrated', split: { from_version: 3 } });
    expect(existsSync(join(c.dir, '.mailmanager.db.upgrade-tmp'))).toBe(false);
    const k = new DatabaseSync(kept(c), { readOnly: true });
    expect((k.prepare('SELECT version FROM schema_version').get() as { version: number }).version).toBe(3);
    k.close();
    closeDatabases(dbs!);
  });

  const STEPS = ['checked', 'source_ready', ...SPLIT_MAP.map(s => `copied:${s.table}`), 'verified', 'marked', 'renamed'];
  it.each(STEPS)('a kill after step %s: the next start finishes, every row once', step => {
    const c = newCase();
    const { fill } = buildLegacy(c.legacy);
    const before = legacyContent(c.legacy);
    const cut = prepareStorage(c.legacy, c.paths, opts({ onStep: s => { if (s === step) throw new Error('killed'); } }));
    expect(cut.status.state).toBe('error');
    expect(cut.dbs).toBeNull();
    if (step !== 'renamed') expect(legacyContent(c.legacy)).toBe(before); // not renamed, not changed
    const { dbs, status } = prepareStorage(c.legacy, c.paths, opts());
    expect(status.error).toBeNull();
    expect(['migrated', 'current']).toContain(status.state);
    expectAllRows(dbs!, fill.rows);
    expect(existsSync(c.legacy)).toBe(false);
    expect(legacyContent(kept(c))).toBe(before);
    closeDatabases(dbs!);
  });

  it.each(SPLIT_MAP.map(s => s.table))('a kill inside the copy transaction of %s leaves nothing behind; the next start copies it', table => {
    const c = newCase();
    const { fill } = buildLegacy(c.legacy);
    const cut = prepareStorage(c.legacy, c.paths, opts({ afterCopy: t => { if (t === table) throw new Error('killed'); } }));
    expect(cut.status.error).toMatchObject({ code: 'copy_failed', table });
    const { dbs, status } = prepareStorage(c.legacy, c.paths, opts());
    expect(status.state).toBe('migrated');
    expectAllRows(dbs!, fill.rows);
    closeDatabases(dbs!);
  });

  it('a copied table that no longer matches (count) is copied again before the split completes', () => {
    const c = newCase();
    const { fill } = buildLegacy(c.legacy);
    prepareStorage(c.legacy, c.paths, opts({ onStep: s => { if (s === 'copied:audit') throw new Error('killed'); } }));
    const a = new DatabaseSync(c.paths.audit);
    a.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, args_digest, outcome) VALUES ('t', 'a', 'a', 'user', 'rest', 'x', 'd', 'ok')`).run();
    a.close();
    clearLogs();
    const { dbs, status } = prepareStorage(c.legacy, c.paths, opts());
    expect(status.state).toBe('migrated');
    expect(capturedLogs().some(l => l.msg.includes('copying it again') && l.table === 'audit')).toBe(true);
    expectAllRows(dbs!, fill.rows);
    closeDatabases(dbs!);
  });

  it('a copy that never matches stops the split (verify_failed); the legacy file stays, unchanged', () => {
    const c = newCase();
    buildLegacy(c.legacy);
    const before = legacyContent(c.legacy);
    const tamper: PrepareOptions['afterCopy'] = (t, dst) => {
      if (t === 'rule_runs') dst.prepare(`DELETE FROM rule_runs WHERE id = (SELECT MAX(id) FROM rule_runs)`).run();
    };
    const res = prepareStorage(c.legacy, c.paths, opts({ afterCopy: tamper }));
    expect(res.status).toMatchObject({ state: 'error', error: { code: 'verify_failed', table: 'rule_runs' } });
    expect(legacyContent(c.legacy)).toBe(before);
  });

  it('a legacy file put back after the split: refused when it differs, renamed again when it is the same', () => {
    const c = newCase();
    buildLegacy(c.legacy);
    closeDatabases(prepareStorage(c.legacy, c.paths, opts()).dbs!);
    copyFileSync(kept(c), c.legacy);
    const same = prepareStorage(c.legacy, c.paths, opts());
    expect(same.status).toMatchObject({ state: 'migrated', legacy: { kept_as: 'mailmanager.db.migrated-20261216-2' } });
    closeDatabases(same.dbs!);
    copyFileSync(kept(c), c.legacy);
    const l = new DatabaseSync(c.legacy);
    l.prepare(`UPDATE accounts SET name = 'changed' WHERE id = 'soc'`).run();
    l.close();
    const changed = prepareStorage(c.legacy, c.paths, opts());
    expect(changed.status).toMatchObject({ state: 'error', error: { code: 'legacy_changed', table: 'accounts' } });
    expect(existsSync(c.legacy)).toBe(true);
  });

  it('both layouts holding data: refused, nothing changed', () => {
    const c = newCase();
    const fresh = prepareStorage(c.legacy, c.paths, opts());
    createAccountStore(fresh.dbs!.config).create({ id: 'new', name: 'n', host: 'imap.example.test', username: 'u' });
    closeDatabases(fresh.dbs!);
    buildLegacy(c.legacy);
    const before = legacyContent(c.legacy);
    const res = prepareStorage(c.legacy, c.paths, opts());
    expect(res.status).toMatchObject({ state: 'error', error: { code: 'both_layouts', table: 'accounts' } });
    expect(legacyContent(c.legacy)).toBe(before);
    const cfg = new DatabaseSync(c.paths.config, { readOnly: true });
    expect((cfg.prepare('SELECT id FROM accounts').all() as Array<{ id: string }>).map(r => r.id)).toEqual(['new']);
    cfg.close();
  });

  it('refuses without free space, a newer legacy schema, a file that is not a legacy database, a path naming the legacy file', () => {
    const c1 = newCase();
    buildLegacy(c1.legacy);
    expect(prepareStorage(c1.legacy, c1.paths, opts({ freeBytes: () => 1024 })).status.error).toMatchObject({ code: 'no_space' });
    for (const p of Object.values(c1.paths)) expect(existsSync(p)).toBe(false);

    const c2 = newCase();
    buildLegacy(c2.legacy, { fill: false });
    const l = new DatabaseSync(c2.legacy);
    l.prepare('UPDATE schema_version SET version = 6').run();
    l.close();
    expect(prepareStorage(c2.legacy, c2.paths, opts()).status.error).toMatchObject({ code: 'legacy_too_new' });

    const c3 = newCase();
    const other = new DatabaseSync(c3.legacy);
    other.exec('CREATE TABLE t (x)');
    other.close();
    expect(prepareStorage(c3.legacy, c3.paths, opts()).status.error).toMatchObject({ code: 'not_legacy' });

    const c4 = newCase();
    writeFileSync(c4.legacy, 'not a database at all, just text that is long enough to be a header');
    expect(prepareStorage(c4.legacy, c4.paths, opts()).status.error).toMatchObject({ code: 'legacy_unreadable' });

    const c5 = newCase();
    buildLegacy(c5.legacy);
    expect(prepareStorage(c5.legacy, { ...c5.paths, audit: c5.legacy }, opts()).status.error).toMatchObject({ code: 'path_conflict' });
    expect(existsSync(c5.legacy)).toBe(true);
  });
});

describe('the files while stopped', () => {
  it('deleting diag.db and audit.db while stopped is safe: they come back empty, the rest is intact', () => {
    const c = newCase();
    const { fill } = buildLegacy(c.legacy);
    closeDatabases(prepareStorage(c.legacy, c.paths, opts()).dbs!);
    for (const f of [c.paths.diag, c.paths.audit]) for (const s of ['', '-wal', '-shm']) rmSync(f + s, { force: true });
    const { dbs, status } = prepareStorage(c.legacy, c.paths, opts());
    expect(status.state).toBe('current');
    expect(count(dbs!.audit, 'audit')).toBe(0);
    expect(schemaVersionOf(dbs!.diag, 'diag')).toBe(DB_SCHEMAS.diag.version);
    expect(count(dbs!.config, 'accounts')).toBe(fill.rows.accounts);
    expect(count(dbs!.history, 'rule_runs')).toBe(fill.rows.rule_runs);
    closeDatabases(dbs!);
  });
});

describe('boot (openStorage)', () => {
  it('logs each file by basename with its schema version, and the split', () => {
    const c = newCase();
    buildLegacy(c.legacy);
    clearLogs();
    const config = makeConfig({ dbPath: c.legacy, dbPaths: c.paths });
    config.errors.length = 0;
    const { dbs, status } = openStorage(config, opts());
    expect(status.state).toBe('migrated');
    expect(config.errors).toEqual([]);
    const opened = capturedLogs().filter(l => l.msg === 'database opened');
    expect(opened.map(l => [l.db, l.file, l.schema])).toEqual(DB_NAMES.map(name => [name, `${name}.db`, DB_SCHEMAS[name].version]));
    expect(capturedLogs().some(l => l.msg.startsWith('legacy database split'))).toBe(true);
    expect(JSON.stringify(capturedLogs())).not.toContain(c.dir); // basenames only
    closeDatabases(dbs);
  });

  it('a failed split: config error (named, fixed text), empty in-memory files, nothing on disk changed', () => {
    const c = newCase();
    buildLegacy(c.legacy);
    const before = legacyContent(c.legacy);
    const config = makeConfig({ dbPath: c.legacy, dbPaths: c.paths });
    config.errors.length = 0;
    const { dbs, status } = openStorage(config, opts({ freeBytes: () => 0 }));
    expect(status.error?.code).toBe('no_space');
    expect(config.errors).toHaveLength(1);
    expect(config.errors[0]).toMatch(/^storage: .*code no_space/);
    expect(count(dbs.config, 'accounts')).toBe(0);
    expect(legacyContent(c.legacy)).toBe(before);
    closeDatabases(dbs);
  });
});
