/**
 * Per-file storage facts and maintenance (docs/DIAGNOSE.md "Storage"), behind
 *   GET  /api/v1/diagnose/storage                    the facts of every file (+ PRAGMA quick_check)
 *   POST /api/v1/diagnose/storage/:db/vacuum         rebuild the file (gives back all free pages)
 *   POST /api/v1/diagnose/storage/:db/checkpoint     move the -wal content into the file, truncate the -wal
 *   POST /api/v1/diagnose/storage/:db/backup         VACUUM INTO a new file in the data directory
 * Nothing here returns a row's content: names, counts, sizes, times, versions.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DB_NAMES, DB_TABLES, dbsOf, ERROR_GROUPS_MAX_ROWS, ERROR_SAMPLES_MAX_ROWS, IMAP_TRACE_EVENTS_MAX_ROWS, IMAP_TRACES_MAX_ROWS,
  PROCESS_RUNS_MAX_ROWS, PRUNE_SCOPE, PRUNED_TABLES, schemaVersionOf, DB_SCHEMAS, DEFAULT_LOG_HISTORY_MAX_LINES, DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS,
  type Db, type DbName, type PrunedTable,
} from '../db.js';
import { MailError, type Deps } from '../types.js';
import { lastPruneOf, type LastPrune } from './boot.js';
import { storageStatusOf } from './status.js';

/** Backups kept per file before a new one is refused (the operator deletes old ones). */
export const MAX_BACKUPS_PER_FILE = 5;
const BACKUP_RE = (name: DbName): RegExp => new RegExp(`^${name}\\.backup-\\d{8}T\\d{6}Z\\.db$`);

export interface TableFacts {
  rows: number | null;
  /** Pruned tables: the oldest / newest row time (its age column), the cap and how full it is. */
  oldest_at?: string | null;
  newest_at?: string | null;
  cap?: number | null;
  cap_used_pct?: number | null;
}

export interface FileFacts {
  name: DbName;
  file: string;
  schema_version: number | null;
  schema_current: number;
  page_size: number | null;
  page_count: number | null;
  freelist_count: number | null;
  size_bytes: number | null;
  file_bytes: number | null;
  wal_bytes: number | null;
  /** PRAGMA quick_check: 'ok', or the first problem found (fixed text), null = not run. */
  quick_check: string | null;
  tables: Record<string, TableFacts>;
  backups: Array<{ file: string; bytes: number }>;
}

export interface StorageReport {
  state: string;
  files: FileFacts[];
  legacy: { kept_as: string; bytes: number | null; migrated_at: string | null } | null;
  last_prune: LastPrune | null;
  findings: Array<{ level: 'info' | 'warn' | 'error'; code: string; db?: DbName; message: string; next_step: string }>;
}

const num = (db: Db, pragma: string): number | null => {
  try {
    const n = Number(Object.values(db.prepare(`PRAGMA ${pragma}`).get() as object)[0]);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
};

const memory = (p: string): boolean => !p || p === ':memory:';
const sizeOf = (p: string): number | null => { try { return fs.statSync(p).size; } catch { return null; } };

/** The cap of a pruned table under this configuration (null = no cap). */
function capOf(deps: Deps, t: PrunedTable): number | null {
  const c = deps.config;
  const v: Record<PrunedTable, number> = {
    rule_runs: c.ruleRunsMaxRows, audit: c.auditMaxRows, webhook_deliveries: c.webhooks?.deliveriesMaxRows ?? DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS,
    log_lines: c.logHistory?.maxLines ?? DEFAULT_LOG_HISTORY_MAX_LINES, error_groups: ERROR_GROUPS_MAX_ROWS, error_samples: ERROR_SAMPLES_MAX_ROWS,
    imap_traces: IMAP_TRACES_MAX_ROWS, imap_trace_events: IMAP_TRACE_EVENTS_MAX_ROWS, process_runs: PROCESS_RUNS_MAX_ROWS,
  };
  return v[t] > 0 ? v[t] : null;
}

function pathsOf(deps: Deps): Record<DbName, string> {
  return deps.config.dbPaths ?? { config: deps.config.dbPath, history: deps.config.dbPath, audit: deps.config.dbPath, diag: deps.config.dbPath };
}

function backupsOf(name: DbName, filePath: string): Array<{ file: string; bytes: number }> {
  if (memory(filePath)) return [];
  try {
    return fs.readdirSync(path.dirname(filePath)).filter(f => BACKUP_RE(name).test(f)).sort()
      .map(f => ({ file: f, bytes: sizeOf(path.join(path.dirname(filePath), f)) ?? 0 }));
  } catch { return []; }
}

/** Facts of one file (quickCheck: run PRAGMA quick_check — reads every page). */
export function fileStorageFacts(deps: Deps, name: DbName, opts: { quickCheck?: boolean; shared?: boolean } = {}): FileFacts {
  const db = dbsOf(deps)[name];
  const p = pathsOf(deps)[name];
  const shared = opts.shared === true;
  const tables: Record<string, TableFacts> = {};
  for (const t of DB_TABLES[name]) {
    const facts: TableFacts = { rows: null };
    try { facts.rows = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n); } catch { /* unreadable */ }
    if ((PRUNED_TABLES as readonly string[]).includes(t)) {
      const pt = t as PrunedTable;
      const col = PRUNE_SCOPE[pt].ageColumn;
      try {
        facts.oldest_at = ((db.prepare(`SELECT ${col} AS at FROM ${t} ORDER BY id LIMIT 1`).get() as { at?: string } | undefined)?.at) ?? null;
        facts.newest_at = ((db.prepare(`SELECT ${col} AS at FROM ${t} ORDER BY id DESC LIMIT 1`).get() as { at?: string } | undefined)?.at) ?? null;
      } catch { facts.oldest_at = null; facts.newest_at = null; }
      facts.cap = capOf(deps, pt);
      facts.cap_used_pct = facts.cap && facts.rows !== null ? Math.round((facts.rows / facts.cap) * 1000) / 10 : null;
    }
    tables[t] = facts;
  }
  let quick: string | null = null;
  if (opts.quickCheck) {
    try {
      const r = db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined;
      const v = String(Object.values(r ?? {})[0] ?? '');
      quick = v === 'ok' ? 'ok' : 'problems found';
    } catch { quick = 'could not run'; }
  }
  const pageSize = num(db, 'page_size');
  const pageCount = num(db, 'page_count');
  return {
    name, file: memory(p) || shared ? ':memory:' : path.basename(p), schema_version: schemaVersionOf(db, name), schema_current: DB_SCHEMAS[name].version,
    page_size: pageSize, page_count: pageCount, freelist_count: num(db, 'freelist_count'),
    size_bytes: pageSize !== null && pageCount !== null ? pageSize * pageCount : null,
    file_bytes: memory(p) || shared ? null : sizeOf(p), wal_bytes: memory(p) || shared ? null : (sizeOf(`${p}-wal`) ?? 0),
    quick_check: quick, tables, backups: shared ? [] : backupsOf(name, p),
  };
}

export function storageReport(deps: Deps, opts: { quickCheck?: boolean } = {}): StorageReport {
  const dbs = dbsOf(deps);
  const seen = new Set<Db>();
  const files: FileFacts[] = [];
  for (const n of DB_NAMES) {
    files.push(fileStorageFacts(deps, n, { quickCheck: opts.quickCheck && !seen.has(dbs[n]), shared: seen.has(dbs[n]) }));
    seen.add(dbs[n]);
  }
  const status = storageStatusOf(deps);
  const findings: StorageReport['findings'] = [];
  for (const f of files) {
    if (f.quick_check && f.quick_check !== 'ok') {
      findings.push({ level: 'error', code: 'storage_quick_check', db: f.name, message: `PRAGMA quick_check on ${f.name}.db: ${f.quick_check}.`, next_step: `Stop the service, take a copy of ${f.name}.db, and restore it from a backup (docs/UPGRADING.md "Backup and restore"); diag.db and audit.db may simply be deleted while stopped.` });
    }
    if (f.size_bytes && f.freelist_count && f.page_size && f.freelist_count * f.page_size > 32 * 1024 * 1024 && f.freelist_count * 2 > (f.page_count ?? 0)) {
      findings.push({ level: 'info', code: 'storage_free_pages', db: f.name, message: `${f.name}.db holds ${Math.round((f.freelist_count * f.page_size) / 1_048_576)} MiB of free pages.`, next_step: `POST /api/v1/diagnose/storage/${f.name}/vacuum gives them back (the file is locked while it runs).` });
    }
    for (const [t, tf] of Object.entries(f.tables)) {
      if (tf.cap_used_pct !== undefined && tf.cap_used_pct !== null && tf.cap_used_pct > 110) {
        findings.push({ level: 'warn', code: 'storage_over_cap', db: f.name, message: `${t} holds ${tf.rows} rows, over its cap of ${tf.cap} (${tf.cap_used_pct} %).`, next_step: 'The next prune (daily and at start) cuts it; if it stays over, read the channel db lines for a failing prune.' });
      }
    }
    if (f.backups.length >= MAX_BACKUPS_PER_FILE) {
      findings.push({ level: 'info', code: 'storage_backups_full', db: f.name, message: `${f.backups.length} backups of ${f.name}.db are in the data directory; a new one is refused.`, next_step: 'Move or delete old backup files from the data volume.' });
    }
  }
  const tomb = files.find(f => f.name === 'config')?.tables.account_tombstones?.rows ?? 0;
  if (tomb && tomb > 0) {
    findings.push({ level: 'warn', code: 'storage_account_cleanup_pending', db: 'config', message: `${tomb} deleted account(s) still have rows in history.db or diag.db; their ids cannot be created again until these are removed.`, next_step: 'The cleanup is retried when the id is created again and by the daily sweep; read the channel db warn lines for the failing file (disk full, permissions).' });
  }
  if (status?.legacy && status.legacy.bytes !== null) {
    findings.push({ level: 'info', code: 'storage_legacy_kept', message: `legacy database kept as ${status.legacy.kept_as} (${status.legacy.bytes} bytes) — delete when satisfied.`, next_step: 'Delete it from the data volume once the upgrade is confirmed; until then it is the way back (docs/UPGRADING.md).' });
  }
  if (status?.state === 'error' && status.error) {
    findings.push({ level: 'error', code: 'storage_split_failed', message: `${status.error.message} (code ${status.error.code})`, next_step: 'docs/UPGRADING.md "Storage" lists every code; fix the cause and restart.' });
  }
  return { state: status?.state ?? 'unknown', files, legacy: status?.legacy ?? null, last_prune: lastPruneOf(), findings };
}

/** One maintenance operation at a time per file; a file inside a transaction is busy too. */
const busy = new Set<DbName>();

export function parseDbName(raw: unknown): DbName {
  const s = String(raw ?? '');
  if (!(DB_NAMES as readonly string[]).includes(s)) throw new MailError('invalid_argument', 'unknown database (one of config, history, audit, diag)');
  return s as DbName;
}

function exclusive<T>(deps: Deps, name: DbName, fn: (db: Db) => T): T {
  const db = dbsOf(deps)[name];
  if (busy.has(name) || (db as { isTransaction?: boolean }).isTransaction) throw new MailError('conflict', 'the database is busy; try again in a moment');
  busy.add(name);
  try {
    return fn(db);
  } catch (e) {
    if (e instanceof MailError) throw e;
    if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String((e as Error)?.message))) throw new MailError('conflict', 'the database is busy; try again in a moment');
    throw new MailError('internal', 'the maintenance operation failed');
  } finally { busy.delete(name); }
}

export function vacuumDb(deps: Deps, name: DbName): { db: DbName; ms: number; bytes_before: number | null; bytes_after: number | null } {
  return exclusive(deps, name, db => {
    const t0 = Date.now();
    const before = fileStorageFacts(deps, name).size_bytes;
    db.exec('VACUUM');
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* a reader holds the WAL: the next prune truncates it */ }
    return { db: name, ms: Date.now() - t0, bytes_before: before, bytes_after: fileStorageFacts(deps, name).size_bytes };
  });
}

export function checkpointDb(deps: Deps, name: DbName): { db: DbName; ms: number; busy: number; log_frames: number; checkpointed: number } {
  return exclusive(deps, name, db => {
    const t0 = Date.now();
    const r = (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? {}) as Record<string, unknown>;
    return { db: name, ms: Date.now() - t0, busy: Number(r.busy ?? 0), log_frames: Number(r.log ?? 0), checkpointed: Number(r.checkpointed ?? 0) };
  });
}

/** VACUUM INTO `<data dir>/<name>.backup-<UTC stamp>.db` (a consistent copy while the service runs). */
export function backupDb(deps: Deps, name: DbName, now: Date = new Date()): { db: DbName; file: string; bytes: number | null; ms: number } {
  const p = pathsOf(deps)[name];
  if (memory(p)) throw new MailError('conflict', 'the database is in memory; there is nothing to back up');
  if (backupsOf(name, p).length >= MAX_BACKUPS_PER_FILE) throw new MailError('conflict', 'too many backups of this database in the data directory; delete old ones first');
  return exclusive(deps, name, db => {
    const t0 = Date.now();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const file = `${name}.backup-${stamp}.db`;
    const target = path.join(path.dirname(p), file);
    if (fs.existsSync(target)) throw new MailError('conflict', 'a backup with this time stamp exists; try again in a second');
    db.prepare('VACUUM INTO ?').run(target);
    return { db: name, file, bytes: sizeOf(target), ms: Date.now() - t0 };
  });
}
