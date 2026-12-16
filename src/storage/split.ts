/**
 * Boot-time storage preparation (docs/UPGRADING.md "Storage: one file → four"): opens the four files of src/db.ts,
 * and — when the single-file database of the first releases is still there — copies its rows into them first.
 *
 * The split, step by step (each step can be cut by a crash or a kill and is resumed on the next boot, never repeated):
 *   1. checks: the legacy file is a single-file database at schema ≤ LEGACY_SCHEMA_VERSION, the new paths differ from
 *      it, the data volume has room (2 × the legacy file + 16 MiB);
 *   2. source: the legacy file's WAL is checkpointed (its content is unchanged), then it is opened READ-ONLY. A file
 *      below the last legacy schema is upgraded on a COPY (VACUUM INTO a temporary file next to it), never in place;
 *   3. copy: per table, ONE transaction in its target file writes every row (same ids, same AUTOINCREMENT sequence)
 *      and a `legacy_import` row with the row count and a checksum of the rows. A table whose marker is present was
 *      copied by an earlier attempt and is skipped; a crash inside a transaction leaves nothing behind;
 *   4. verify: every table is counted and checksummed again on both sides and against its marker;
 *   5. mark: config.db's settings get `legacy_split` (time, legacy schema, per-table counts and checksums);
 *   6. rename: the legacy file (and any -wal / -shm) becomes `<name>.migrated-<YYYYMMDD>` — kept, never deleted.
 * If step 1–4 fails nothing is renamed and the legacy file is unchanged: the result is `error` and the service runs
 * in a `config error` state (/api 503, /healthz answers). Step 6 failing is not fatal (the copy is verified and
 * marked); the next boot retries the rename after checking that the legacy file still equals what was copied.
 * A legacy file found again AFTER a completed split (put back by hand, e.g. after a rollback) that differs from what
 * was copied is refused (`legacy_changed`): one of the two layouts has to be moved aside by the operator.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_NAMES, LegacyDatabaseError, openDb, type Databases, type DbName, type DbPaths } from '../db.js';
import { log } from '../log.js';
import { LEGACY_MIGRATIONS, LEGACY_SCHEMA_VERSION } from './legacy.js';

/** Where each table of the single-file layout goes. */
export const SPLIT_MAP: ReadonlyArray<{ table: string; to: DbName }> = [
  { table: 'accounts', to: 'config' },
  { table: 'rules', to: 'config' },
  { table: 'rule_cursors', to: 'config' },
  { table: 'rule_applied', to: 'config' },
  { table: 'webhooks', to: 'config' },
  { table: 'webhook_cursors', to: 'config' },
  { table: 'webhook_deliveries', to: 'config' },
  { table: 'rule_runs', to: 'history' },
  { table: 'audit', to: 'audit' },
];

export const SPLIT_SETTING = 'legacy_split';
/** Extra room the split wants on the data volume beyond 2 × the legacy file. */
export const SPLIT_FREE_MARGIN_BYTES = 16 * 1024 * 1024;

export type StorageErrorCode =
  | 'no_space' | 'path_conflict' | 'not_legacy' | 'legacy_too_new' | 'legacy_unreadable' | 'copy_failed'
  | 'verify_failed' | 'legacy_changed' | 'both_layouts' | 'open_failed';

/** Fixed operator text per error (no path, no value). */
export const STORAGE_ERROR_TEXT: Record<StorageErrorCode, string> = {
  no_space: 'Not enough free space on the data volume to split the legacy database (needs about twice its size).',
  path_conflict: 'A MAILMANAGER_*_DB_PATH names the legacy database file or another database file: every file needs its own path.',
  not_legacy: 'MAILMANAGER_DB_PATH names a file that is not a single-file MailManager database.',
  legacy_too_new: 'The legacy database has a schema newer than this build knows.',
  legacy_unreadable: 'The legacy database cannot be read.',
  copy_failed: 'Copying the legacy database into the new files failed; the legacy file is unchanged and the copy resumes on the next start.',
  verify_failed: 'The copied rows do not match the legacy database (count or checksum); the legacy file is unchanged.',
  legacy_changed: 'A legacy database file is present although the split was already completed, and it differs from what was copied (put back after a rollback?).',
  both_layouts: 'Both a legacy database file and new database files holding data are present: one of the two layouts has to be moved aside before the start.',
  open_failed: 'A database file cannot be opened.',
};

export interface StorageStatus {
  state: 'fresh' | 'current' | 'migrated' | 'error';
  /** The kept legacy file (basename) and its size; null = none known. */
  legacy: { kept_as: string; bytes: number | null; migrated_at: string | null } | null;
  /** Set when the split ran in this boot. */
  split: { tables: Record<string, number>; ms: number; resumed: number; from_version: number } | null;
  error: { code: StorageErrorCode; message: string; table?: string } | null;
  /** Non-fatal problems (fixed text codes). */
  warnings: Array<'legacy_not_renamed'>;
}

export class StorageError extends Error {
  constructor(readonly code: StorageErrorCode, readonly table?: string, options?: { cause?: unknown }) {
    super(STORAGE_ERROR_TEXT[code], options);
    this.name = 'StorageError';
  }
}

export interface PrepareOptions {
  /** Test hook: called after each step ('checked', 'source_ready', 'copied:<table>', 'verified', 'marked', 'renamed'). */
  onStep?: (step: string) => void;
  now?: () => Date;
  /** Test hook: called inside a table's copy transaction, after its rows are written (a throw = a crash there). */
  afterCopy?: (table: string, dst: DatabaseSync) => void;
  /** Free bytes on the volume holding `dir` (default fs.statfsSync); null = unknown (no check). */
  freeBytes?: (dir: string) => number | null;
}

const exists = (p: string): boolean => { try { fs.statSync(p); return true; } catch { return false; } };
const fileSize = (p: string): number => { try { return fs.statSync(p).size; } catch { return 0; } };

function defaultFreeBytes(dir: string): number | null {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

const tableExists = (db: DatabaseSync, name: string): boolean =>
  !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

interface ColumnInfo { name: string; pk: number }
const columnsOf = (db: DatabaseSync, table: string): ColumnInfo[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>).map(c => ({ name: String(c.name), pk: Number(c.pk) }));

/** The columns copied: the legacy table's columns that the target also has, in the target's order. */
function copiedColumns(src: DatabaseSync, dst: DatabaseSync, table: string): { cols: string[]; order: string } {
  const have = new Set(columnsOf(src, table).map(c => c.name));
  const target = columnsOf(dst, table);
  const cols = target.map(c => c.name).filter(n => have.has(n));
  const pk = target.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name);
  return { cols, order: (pk.length ? pk : ['rowid']).join(', ') };
}

/** Count + sha256 over every copied value of every row, in primary-key order. */
function digestRows(db: DatabaseSync, table: string, cols: string[], order: string): { rows: number; checksum: string } {
  const h = crypto.createHash('sha256');
  let rows = 0;
  for (const r of db.prepare(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY ${order}`).iterate() as Iterable<Record<string, unknown>>) {
    h.update(JSON.stringify(cols.map(c => r[c] ?? null)));
    h.update('\n');
    rows++;
  }
  return { rows, checksum: h.digest('hex') };
}

/** Brings a legacy file (already a private copy) to LEGACY_SCHEMA_VERSION with the frozen steps. */
export function upgradeLegacyCopy(db: DatabaseSync): number {
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version: number } | undefined;
  let current = row ? Number(row.version) : 0;
  while (current < LEGACY_SCHEMA_VERSION) {
    const next = current + 1;
    db.exec('BEGIN');
    try {
      db.exec(LEGACY_MIGRATIONS[next]);
      if (row || current > 0) db.prepare('UPDATE schema_version SET version = ?').run(next);
      else db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(next);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    current = next;
  }
  return current;
}

/** The kept name of the legacy file: `<base>.migrated-<YYYYMMDD>` (then -2, -3, … when taken). */
export function keptName(legacyPath: string, now: Date): string {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  const base = `${legacyPath}.migrated-${d}`;
  if (!exists(base)) return base;
  for (let i = 2; i < 1000; i++) if (!exists(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Where the split record keeps its per-table figures. */
interface SplitRecord { at: string; from_version: number; tables: Record<string, { rows: number; checksum: string }>; kept_as: string | null; legacy_bytes: number }

function readRecord(config: DatabaseSync): SplitRecord | null {
  try {
    const row = config.prepare('SELECT value FROM settings WHERE key = ?').get(SPLIT_SETTING) as { value?: string } | undefined;
    if (!row?.value) return null;
    const v = JSON.parse(row.value) as SplitRecord;
    return v && typeof v === 'object' && v.tables ? v : null;
  } catch { return null; }
}

function writeRecord(config: DatabaseSync, rec: SplitRecord, now: Date): void {
  config.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(SPLIT_SETTING, JSON.stringify(rec), now.toISOString());
}

/**
 * Opens the four files, splitting the legacy file first when there is one. Returns the open files (null on an
 * error: nothing is open then) and the status for the startup line and the diagnose report.
 */
export function prepareStorage(legacyPath: string | null, paths: DbPaths, opts: PrepareOptions = {}): { dbs: Databases | null; status: StorageStatus } {
  const now = opts.now ?? (() => new Date());
  const step = opts.onStep ?? (() => undefined);
  const status: StorageStatus = { state: 'current', legacy: null, split: null, error: null, warnings: [] };
  const opened: Partial<Databases> = {};
  const closeAll = (): void => { for (const d of new Set(Object.values(opened))) { try { d.close(); } catch { /* closing */ } } };
  let source: DatabaseSync | null = null;
  let tmpPath: string | null = null;
  const dropTmp = (): void => {
    try { source?.close(); } catch { /* closing */ }
    source = null;
    if (tmpPath) for (const s of ['', '-wal', '-shm']) { try { fs.rmSync(tmpPath + s, { force: true }); } catch { /* best effort */ } }
  };
  try {
    const onDisk = DB_NAMES.filter(n => paths[n] !== ':memory:');
    const legacy = legacyPath && legacyPath !== ':memory:' && exists(legacyPath) ? legacyPath : null;
    if (legacy) {
      const resolved = path.resolve(legacy);
      const all = onDisk.map(n => path.resolve(paths[n]));
      if (all.includes(resolved) || new Set(all).size !== all.length) throw new StorageError('path_conflict');
    }
    const configExisted = paths.config !== ':memory:' && exists(paths.config);

    if (!legacy) {
      for (const n of DB_NAMES) opened[n] = openDb(paths[n], n);
      const rec = readRecord(opened.config!);
      status.state = configExisted || rec ? 'current' : 'fresh';
      if (rec?.kept_as) {
        const kept = path.join(path.dirname(paths.config), rec.kept_as);
        status.legacy = { kept_as: rec.kept_as, bytes: exists(kept) ? fileSize(kept) : null, migrated_at: rec.at };
      }
      return { dbs: opened as Databases, status };
    }

    // ---- 1. checks
    const t0 = Date.now();
    const legacyBytes = fileSize(legacy) + fileSize(`${legacy}-wal`);
    const free = (opts.freeBytes ?? defaultFreeBytes)(path.dirname(legacy));
    if (free !== null && free < 2 * legacyBytes + SPLIT_FREE_MARGIN_BYTES) throw new StorageError('no_space');
    let fromVersion = 0;
    if (fileSize(legacy) > 0) {
      let probe: DatabaseSync;
      try { probe = new DatabaseSync(legacy); } catch (e) { throw new StorageError('legacy_unreadable', undefined, { cause: e }); }
      try {
        if (!tableExists(probe, 'schema_version')) throw new StorageError(tableExists(probe, 'schema_versions') ? 'path_conflict' : 'not_legacy');
        fromVersion = Number((probe.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined)?.version ?? 0);
        if (fromVersion > LEGACY_SCHEMA_VERSION) throw new StorageError('legacy_too_new');
        // the WAL's pages go into the main file: the content is unchanged, and the kept file is then complete alone
        try { probe.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* a read-only open below still sees the WAL */ }
      } catch (e) {
        throw e instanceof StorageError ? e : new StorageError('legacy_unreadable', undefined, { cause: e });
      } finally { probe.close(); }
    }
    step('checked');

    // ---- 2. source (read-only; a copy when an older legacy schema needs its frozen steps first)
    if (fileSize(legacy) > 0) {
      try {
        if (fromVersion === LEGACY_SCHEMA_VERSION) {
          source = new DatabaseSync(legacy, { readOnly: true });
        } else {
          tmpPath = path.join(path.dirname(legacy), `.${path.basename(legacy)}.upgrade-tmp`);
          dropTmp();
          const ro = new DatabaseSync(legacy, { readOnly: true });
          try { ro.prepare('VACUUM INTO ?').run(tmpPath); } finally { ro.close(); }
          source = new DatabaseSync(tmpPath);
          upgradeLegacyCopy(source);
        }
      } catch (e) { throw new StorageError('legacy_unreadable', undefined, { cause: e }); }
    }
    step('source_ready');

    for (const n of DB_NAMES) {
      try { opened[n] = openDb(paths[n], n); } catch (e) {
        throw e instanceof LegacyDatabaseError ? new StorageError('path_conflict', undefined, { cause: e }) : new StorageError('open_failed', undefined, { cause: e });
      }
    }
    const dbs = opened as Databases;
    const src = source as DatabaseSync | null;
    const existing = readRecord(dbs.config);

    const sourceDigest = (table: string, to: DbName): { rows: number; checksum: string } => {
      if (!src || !tableExists(src, table)) return { rows: 0, checksum: crypto.createHash('sha256').digest('hex') };
      const { cols, order } = copiedColumns(src, dbs[to], table);
      return digestRows(src, table, cols, order);
    };

    if (existing) {
      // a completed split and the legacy file again: only the crash-before-rename case may go on
      for (const { table, to } of SPLIT_MAP) {
        const d = sourceDigest(table, to);
        const was = existing.tables[table];
        if (!was || was.rows !== d.rows || was.checksum !== d.checksum) throw new StorageError('legacy_changed', table);
      }
      status.state = 'migrated';
      status.split = { tables: Object.fromEntries(Object.entries(existing.tables).map(([t, v]) => [t, v.rows])), ms: Date.now() - t0, resumed: SPLIT_MAP.length, from_version: existing.from_version };
    } else {
      const hasMarker = (d: DatabaseSync, table: string): boolean => !!d.prepare('SELECT 1 AS ok FROM legacy_import WHERE table_name = ?').get(table);
      // never over a file in use: rows in a target table without any marker = the new layout already holds data
      if (!SPLIT_MAP.some(({ table, to }) => hasMarker(dbs[to], table))) {
        for (const { table, to } of SPLIT_MAP) {
          if (Number((dbs[to].prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n) > 0) throw new StorageError('both_layouts', table);
        }
      }
      // ---- 3. copy, one transaction per table
      let resumed = 0;
      for (const { table, to } of SPLIT_MAP) {
        if (hasMarker(dbs[to], table)) { resumed++; continue; }
        try {
          copyTable(src, dbs[to], table, now(), opts.afterCopy);
        } catch (e) { throw new StorageError('copy_failed', table, { cause: e }); }
        step(`copied:${table}`);
      }
      // ---- 4. verify every table against the source and its marker. Before step 5 the new files hold nothing but
      // the copy, so a table that does not match (the legacy file changed between two attempts, a damaged page) is
      // copied once more; a second mismatch stops the split
      const verify = (table: string, to: DbName): { rows: number; checksum: string } | null => {
        const dst = dbs[to];
        const s = sourceDigest(table, to);
        const inSource = !!src && tableExists(src, table);
        const t = inSource
          ? (() => { const c = copiedColumns(src, dst, table); return digestRows(dst, table, c.cols, c.order); })()
          : { rows: Number((dst.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n), checksum: s.checksum };
        const m = dst.prepare('SELECT rows, checksum FROM legacy_import WHERE table_name = ?').get(table) as { rows: number; checksum: string } | undefined;
        return m && s.rows === t.rows && s.checksum === t.checksum && Number(m.rows) === s.rows && m.checksum === s.checksum ? s : null;
      };
      const tables: Record<string, { rows: number; checksum: string }> = {};
      for (const { table, to } of SPLIT_MAP) {
        let v = verify(table, to);
        if (!v) {
          log.db.warn('legacy split: a copied table does not match the legacy file; copying it again', { table });
          try {
            copyTable(src, dbs[to], table, now(), opts.afterCopy);
          } catch (e) { throw new StorageError('copy_failed', table, { cause: e }); }
          v = verify(table, to);
        }
        if (!v) throw new StorageError('verify_failed', table);
        tables[table] = v;
      }
      step('verified');
      // ---- 5. mark
      writeRecord(dbs.config, { at: now().toISOString(), from_version: fromVersion, tables, kept_as: null, legacy_bytes: legacyBytes }, now());
      step('marked');
      status.state = 'migrated';
      status.split = { tables: Object.fromEntries(Object.entries(tables).map(([t, v]) => [t, v.rows])), ms: Date.now() - t0, resumed, from_version: fromVersion };
    }

    // ---- 6. rename (kept, never deleted)
    dropTmp();
    const kept = keptName(legacy, now());
    try {
      fs.renameSync(legacy, kept);
      for (const s of ['-wal', '-shm']) if (exists(legacy + s)) fs.renameSync(legacy + s, kept + s);
      const rec = readRecord(dbs.config);
      if (rec) writeRecord(dbs.config, { ...rec, kept_as: path.basename(kept) }, now());
      status.legacy = { kept_as: path.basename(kept), bytes: fileSize(kept), migrated_at: rec?.at ?? null };
    } catch (e) {
      status.warnings.push('legacy_not_renamed');
      log.db.error('legacy database copied and verified but could not be renamed; retried at the next start', { error: e instanceof Error ? e.name : 'error' });
    }
    if (!status.warnings.length) step('renamed');
    return { dbs, status };
  } catch (e) {
    dropTmp();
    closeAll();
    const err = e instanceof StorageError ? e : new StorageError('open_failed', undefined, { cause: e });
    status.state = 'error';
    status.error = { code: err.code, message: err.message, ...(err.table ? { table: err.table } : {}) };
    return { dbs: null, status };
  }
}

/** Copies one table in ONE transaction of the target: the rows, the AUTOINCREMENT sequence, the marker. */
function copyTable(src: DatabaseSync | null, dst: DatabaseSync, table: string, now: Date, hook?: (table: string, dst: DatabaseSync) => void): void {
  // rows are copied as they are (lossless): the legacy file enforced its foreign keys already, and a row the old
  // schema let through must not stop the move. Re-enabled right after.
  dst.exec('PRAGMA foreign_keys = OFF');
  dst.exec('BEGIN');
  try {
    // an earlier attempt cannot have left rows without its marker (same transaction), but never duplicate
    dst.prepare(`DELETE FROM ${table}`).run();
    dst.prepare('DELETE FROM legacy_import WHERE table_name = ?').run(table);
    let digest = { rows: 0, checksum: crypto.createHash('sha256').digest('hex') };
    if (src && tableExists(src, table)) {
      const { cols, order } = copiedColumns(src, dst, table);
      const insert = dst.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
      const h = crypto.createHash('sha256');
      let rows = 0;
      for (const r of src.prepare(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY ${order}`).iterate() as Iterable<Record<string, unknown>>) {
        const values = cols.map(c => (r[c] ?? null) as string | number | null);
        insert.run(...values);
        h.update(JSON.stringify(values));
        h.update('\n');
        rows++;
      }
      digest = { rows, checksum: h.digest('hex') };
      // keep the AUTOINCREMENT high-water mark: ids of deleted rows are never handed out again
      if (tableExists(src, 'sqlite_sequence') && tableExists(dst, 'sqlite_sequence')) {
        const seq = src.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq?: number } | undefined;
        if (seq?.seq !== undefined) {
          const cur = dst.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq?: number } | undefined;
          if (cur) dst.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(seq.seq, table);
          else dst.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, seq.seq);
        }
      }
    }
    dst.prepare('INSERT INTO legacy_import (table_name, rows, checksum, at) VALUES (?, ?, ?, ?)').run(table, digest.rows, digest.checksum, now.toISOString());
    hook?.(table, dst);
    dst.exec('COMMIT');
  } catch (e) {
    try { dst.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  } finally {
    dst.exec('PRAGMA foreign_keys = ON');
  }
}
