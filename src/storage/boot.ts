/**
 * Storage at boot and on the prune timer (src/index.ts): open the four files (splitting the legacy single file
 * first, src/storage/split.ts), log what was opened, fall back to in-memory files in a `config error` state when
 * that fails, and the one prune over all files with its per-file record.
 */
import path from 'node:path';
import { DB_NAMES, memoryDatabases, pruneOld, schemaVersionOf, type Databases, type PruneOptions, type PruneResult } from '../db.js';
import { log } from '../log.js';
import type { Config } from '../types.js';
import { prepareStorage, type PrepareOptions, type StorageStatus } from './split.js';
import { setStorageStatus } from './status.js';

const base = (p: string): string => (p === ':memory:' ? ':memory:' : path.basename(p));

/**
 * Opens the storage for `config`. On an error the problem is added to config.errors (so /api answers 503 while
 * /healthz answers) and four empty in-memory files are returned: nothing on disk is changed.
 */
export function openStorage(config: Config, opts: PrepareOptions = {}): { dbs: Databases; status: StorageStatus } {
  const legacy = config.dbPath === ':memory:' ? null : config.dbPath;
  const t0 = Date.now();
  const { dbs, status } = prepareStorage(legacy, config.dbPaths, opts);
  if (!dbs) {
    const e = status.error!;
    config.errors.push(`storage: ${e.message} (code ${e.code}${e.table ? `, table ${e.table}` : ''}); see docs/UPGRADING.md`);
    log.db.error('storage cannot be opened: running on empty in-memory databases, /api answers 503; nothing on disk was changed', { code: e.code, ...(e.table ? { table: e.table } : {}) });
    const mem = memoryDatabases();
    setStorageStatus(mem, status);
    return { dbs: mem, status };
  }
  setStorageStatus(dbs, status);
  if (status.state === 'migrated' && status.split) {
    log.db.info('legacy database split into config.db, history.db, audit.db and diag.db', {
      from_schema: status.split.from_version, rows: status.split.tables, resumed_tables: status.split.resumed, ms: status.split.ms,
      kept_as: status.legacy?.kept_as ?? null,
    });
  }
  for (const n of DB_NAMES) {
    log.db.info('database opened', { db: n, file: base(config.dbPaths[n]), schema: schemaVersionOf(dbs[n], n), state: status.state });
  }
  if (status.legacy) log.db.info('legacy database kept: delete it when satisfied with the upgrade', { file: status.legacy.kept_as, bytes: status.legacy.bytes });
  log.db.debug('storage ready', { ms: Date.now() - t0 });
  return { dbs, status };
}

/** What the last prune removed, per file (in memory; the diagnose storage route shows it). */
export interface LastPrune { at: string; ms: number; rows: PruneResult; ok: boolean }
let lastPrune: LastPrune | null = null;
export function lastPruneOf(): LastPrune | null { return lastPrune; }

/** The bounds of every pruned table, from the configuration. */
export function pruneBoundsOf(config: Config): PruneOptions {
  return {
    days: config.retentionDays, auditMaxRows: config.auditMaxRows, auditMinKeepHours: config.auditMinKeepHours, auditHardMaxRows: config.auditHardMaxRows,
    ruleRunsMaxRows: config.ruleRunsMaxRows, webhookDeliveriesMaxRows: config.webhooks.deliveriesMaxRows,
    ...(config.logHistory ? { logHistory: { ...config.logHistory } } : {}),
  };
}

/** THE prune of all files (start + daily). Never throws; one info line when rows went. */
export function pruneAll(dbs: Databases, config: Config, now: number = Date.now()): LastPrune {
  const t0 = Date.now();
  try {
    const rows = pruneOld(dbs, pruneBoundsOf(config), now);
    const removed = Object.fromEntries(Object.entries(rows).filter(([, n]) => n > 0));
    if (Object.keys(removed).length) log.db.info('old rows pruned', removed);
    lastPrune = { at: new Date(now).toISOString(), ms: Date.now() - t0, rows, ok: true };
  } catch (e) {
    log.db.error('prune failed', { error: e instanceof Error ? e.name : 'error' });
    lastPrune = { at: new Date(now).toISOString(), ms: Date.now() - t0, rows: lastPrune?.rows ?? ({} as PruneResult), ok: false };
  }
  return lastPrune;
}
