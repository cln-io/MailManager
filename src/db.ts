/**
 * The local SQLite databases (Node's built-in node:sqlite: no native npm dependency). docs/SCOPE.md §9.
 *
 * FOUR files, one per concern (each its own schema version, migrations, prune and size; WAL, the same pragmas):
 *
 *   config.db   what the service is told and the work state that must COMMIT WITH it — back this one up:
 *     accounts            mailbox accounts (src/store/accounts.ts). No password column, ever.
 *     rules               per-account rules; match / actions are JSON text (src/rules/store.ts)
 *     rule_cursors        last UID handled per (account, folder); reset when UIDVALIDITY changes
 *     rule_applied        the engine's idempotency marker: per (account, folder, uidvalidity, uid, rule) how many actions
 *                         of a live rule are done; deleted when the cursor passes the message. NOT a log: never pruned.
 *     webhooks            per-account webhooks: folder, url (query = secret), payload; no signing secret
 *     webhook_cursors     last UID seen per (account, folder) by the webhook watcher
 *     webhook_deliveries  the outbox: one row per (webhook, arrival), ids only. Its OPEN rows (pending / held) are the
 *                         sender's work state, never pruned (bounded per webhook by MAILMANAGER_WEBHOOK_MAX_BACKLOG);
 *                         its TERMINAL rows (delivered / failed) are pruned like a log
 *     settings            a few fixed keys (the install key of the diagnose tokens, the record of the legacy split)
 *   history.db  what rules did — a pruned view, no decision reads it:
 *     rule_runs           one row per (rule, message) match: what was done or would have been done
 *   audit.db    who changed what:
 *     audit               writes, byte downloads, account / rule / webhook changes, refusals; folded per 60 s
 *   diag.db     troubleshooting, disposable (delete it while stopped: recreated empty on boot):
 *     log_lines           persisted log history (bounded by lines, bytes, age)
 *     error_groups        one row per distinct error (fingerprint), with counts, versions, state
 *     error_samples       a few recent occurrences of each group (safe fields only)
 *     imap_traces         time-boxed mailbox command traces (one per start)
 *     imap_trace_events   the traced operations: name, status, bytes, ms, folder as a keyed token — never arguments
 *     process_runs        one row per process start: version, how the run ended (the restart marker)
 *     diag_state          a few fixed keys (last prune per file, …)
 *   + in each file: schema_versions (its own version), and in config / history / audit legacy_import (the record of
 *     the rows copied from the single-file layout, src/storage/split.ts).
 *
 * WHY these tables share a file: SQLite commits atomically only inside ONE file (no atomic commit across WAL databases),
 * so tables written in one transaction, or read together in one decision, live together. config.db therefore holds
 * the cursors, progress markers and the outbox next to the accounts / rules / webhooks they belong to: deleting an
 * account removes its rules, cursors, markers, webhooks and outbox in one transaction; changing a rule's actions clears
 * its progress markers in the same transaction (the engine reads both in one decision); moving a rule cursor clears
 * the markers it passed; recording arrivals writes outbox rows and the webhook cursor together; deleting a webhook
 * removes its deliveries and idle cursors together. rule_runs (history) and audit are views written AFTER the state
 * they describe; losing or duplicating one of their rows on a crash never changes what the service does.
 *
 * Size (docs/SCOPE.md §9): every file is small and HARD-bounded, never a cache of mail. CONFIG_BOUNDED_TABLES are bounded
 * by configuration; PRUNED_TABLES by age AND a row cap (pruneOld, plus inline cap guards; audit has a floor of recent
 * rows the cap never touches; log_lines also by bytes). tests/db-size.test.ts fails on a table in neither list.
 *
 * The PRUNED part of a pruned table (PRUNE_SCOPE) is a VIEW of what happened, never state a decision depends on
 * (tests/db-size.test.ts lists every reader). auto_vacuum = INCREMENTAL + journal_size_limit + a WAL checkpoint after
 * each prune give the space back.
 *
 * Booleans are INTEGER 0/1; times are ISO 8601 UTC text.
 * Schema changes: bump the file's version and add a NEW numbered step to its list. Once released a step is NEVER
 * edited (deployed databases have already run it). The single-file layout's steps are frozen in src/storage/legacy.ts.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { log } from './log.js';
import { DEFAULT_AUDIT_MAX_ROWS, DEFAULT_AUDIT_MIN_KEEP_HOURS, DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS } from './types.js';

export type Db = DatabaseSync;

export const DB_NAMES = ['config', 'history', 'audit', 'diag'] as const;
export type DbName = typeof DB_NAMES[number];

/** The four open files. In tests they may all be the SAME connection (openDb(':memory:'), the 'all' layout). */
export type Databases = Record<DbName, Db>;

const LEGACY_IMPORT_DDL = `
    CREATE TABLE IF NOT EXISTS legacy_import (
      table_name TEXT PRIMARY KEY,
      rows       INTEGER NOT NULL,
      checksum   TEXT NOT NULL,
      at         TEXT NOT NULL
    );`;

/**
 * The schema of each file: its version and numbered steps. Step 1 of each file is the layout of the single-file
 * schema 5 for the tables the file holds (same columns, same indexes), minus the foreign keys that would cross files.
 */
export const DB_SCHEMAS: Readonly<Record<DbName, { readonly version: number; readonly migrations: Readonly<Record<number, string>> }>> = {
  config: {
    version: 2,
    migrations: {
      1: `
    CREATE TABLE IF NOT EXISTS accounts (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      host              TEXT NOT NULL,
      port              INTEGER NOT NULL,
      tls               TEXT NOT NULL,
      tls_verify        INTEGER NOT NULL DEFAULT 1,
      username          TEXT NOT NULL,
      auth_type         TEXT NOT NULL DEFAULT 'password',
      enabled           INTEGER NOT NULL DEFAULT 1,
      allow_writes      INTEGER NOT NULL DEFAULT 0,
      poll_interval_sec INTEGER NOT NULL DEFAULT 60,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL,
      last_ok_at        TEXT,
      last_error        TEXT,
      last_error_at     TEXT
    );

    CREATE TABLE IF NOT EXISTS rules (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      enabled    INTEGER NOT NULL DEFAULT 1,
      priority   INTEGER NOT NULL DEFAULT 100,
      folder     TEXT NOT NULL DEFAULT 'INBOX',
      match      TEXT NOT NULL,
      actions    TEXT NOT NULL,
      stop       INTEGER NOT NULL DEFAULT 0,
      mode       TEXT NOT NULL DEFAULT 'dry_run',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rules_account ON rules(account_id, priority, id);

    CREATE TABLE IF NOT EXISTS rule_cursors (
      account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder      TEXT NOT NULL,
      uidvalidity INTEGER NOT NULL,
      last_uid    INTEGER NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (account_id, folder)
    );

    CREATE TABLE IF NOT EXISTS rule_applied (
      account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder       TEXT NOT NULL,
      uidvalidity  INTEGER NOT NULL,
      uid          INTEGER NOT NULL,
      rule_id      INTEGER NOT NULL REFERENCES rules(id) ON DELETE CASCADE,
      actions_done INTEGER NOT NULL DEFAULT 0,
      at           TEXT NOT NULL,
      PRIMARY KEY (account_id, folder, uidvalidity, uid, rule_id)
    );
    CREATE INDEX IF NOT EXISTS rule_applied_rule ON rule_applied(rule_id);

    CREATE TABLE IF NOT EXISTS webhooks (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id           TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name                 TEXT NOT NULL,
      folder               TEXT NOT NULL DEFAULT 'INBOX',
      url                  TEXT NOT NULL,
      enabled              INTEGER NOT NULL DEFAULT 1,
      payload              TEXT NOT NULL DEFAULT 'ids',
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      last_delivery_at     TEXT,
      last_status_code     INTEGER,
      last_error           TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      UNIQUE (account_id, name)
    );

    CREATE TABLE IF NOT EXISTS webhook_cursors (
      account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder      TEXT NOT NULL,
      uidvalidity INTEGER NOT NULL,
      last_uid    INTEGER NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (account_id, folder)
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      at               TEXT NOT NULL,
      delivery_id      TEXT NOT NULL UNIQUE,
      webhook_id       INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      account_id       TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder           TEXT NOT NULL,
      uidvalidity      INTEGER NOT NULL,
      uid              INTEGER NOT NULL,
      received_at      TEXT,
      size             INTEGER NOT NULL DEFAULT 0,
      status           TEXT NOT NULL,
      attempts         INTEGER NOT NULL DEFAULT 0,
      last_status_code INTEGER,
      last_error       TEXT,
      next_attempt_at  TEXT,
      updated_at       TEXT NOT NULL,
      delivered_at     TEXT,
      UNIQUE (webhook_id, folder, uidvalidity, uid)
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at, id);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_account ON webhook_deliveries(account_id, id);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook ON webhook_deliveries(webhook_id, status);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_at ON webhook_deliveries(at);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_open ON webhook_deliveries(webhook_id, id) WHERE status IN ('pending', 'held');
    CREATE INDEX IF NOT EXISTS webhook_deliveries_terminal ON webhook_deliveries(id) WHERE status IN ('delivered', 'failed');
    CREATE INDEX IF NOT EXISTS webhook_deliveries_terminal_age ON webhook_deliveries(updated_at) WHERE status IN ('delivered', 'failed');

    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
${LEGACY_IMPORT_DDL}
  `,
      // A deleted account whose rows in OTHER files (history.db, diag.db) are not yet removed: written in the same
      // transaction as the account delete, cleared file by file (src/store/accounts.ts). While a row exists the id
      // cannot be created again, so a remnant can never appear under a new account of the same id.
      2: `
    CREATE TABLE IF NOT EXISTS account_tombstones (
      account_id TEXT PRIMARY KEY,
      deleted_at TEXT NOT NULL,
      pending    TEXT NOT NULL
    );
  `,
    },
  },
  history: {
    version: 1,
    migrations: {
      // rule_runs as in the single-file schema 5 (step 2 added uidvalidity), without the cross-file account FK:
      // deleting an account removes its runs here right after the config transaction (src/store/accounts.ts)
      1: `
    CREATE TABLE IF NOT EXISTS rule_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      rule_id     INTEGER NOT NULL,
      account_id  TEXT NOT NULL,
      folder      TEXT NOT NULL,
      uid         INTEGER NOT NULL,
      message_id  TEXT,
      subject     TEXT NOT NULL,
      outcome     TEXT NOT NULL,
      actions     TEXT NOT NULL,
      code        TEXT,
      uidvalidity INTEGER
    );
    CREATE INDEX IF NOT EXISTS rule_runs_account ON rule_runs(account_id, id);
    CREATE INDEX IF NOT EXISTS rule_runs_rule ON rule_runs(rule_id, id);
    CREATE INDEX IF NOT EXISTS rule_runs_at ON rule_runs(at);
${LEGACY_IMPORT_DDL}
  `,
    },
  },
  audit: {
    version: 1,
    migrations: {
      // audit as in the single-file schema 5 (step 4 added count / last_at), plus request_id: the id of the HTTP
      // request (or background run) that caused the event, so the audit row and its log lines can be found together
      1: `
    CREATE TABLE IF NOT EXISTS audit (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      actor       TEXT NOT NULL,
      actor_sub   TEXT NOT NULL,
      actor_kind  TEXT NOT NULL,
      via         TEXT NOT NULL,
      action      TEXT NOT NULL,
      account_id  TEXT,
      args_digest TEXT NOT NULL,
      outcome     TEXT NOT NULL,
      code        TEXT,
      ms          INTEGER,
      count       INTEGER NOT NULL DEFAULT 1,
      last_at     TEXT,
      request_id  TEXT
    );
    CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
    CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor, id);
    CREATE INDEX IF NOT EXISTS audit_action ON audit(action, id);
    CREATE INDEX IF NOT EXISTS audit_account ON audit(account_id, id);
    CREATE INDEX IF NOT EXISTS audit_fold ON audit(actor_sub, action, at);
${LEGACY_IMPORT_DDL}
  `,
    },
  },
  diag: {
    version: 2,
    migrations: {
      1: `
    CREATE TABLE IF NOT EXISTS log_lines (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      at         TEXT NOT NULL,
      level      TEXT NOT NULL,
      ch         TEXT NOT NULL,
      msg        TEXT NOT NULL,
      request_id TEXT,
      run_id     TEXT,
      account_id TEXT,
      code       TEXT,
      line       TEXT NOT NULL,
      bytes      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS log_lines_at ON log_lines(at);
    CREATE INDEX IF NOT EXISTS log_lines_request ON log_lines(request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS log_lines_run ON log_lines(run_id) WHERE run_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS log_lines_account ON log_lines(account_id, id) WHERE account_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS error_groups (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint     TEXT NOT NULL UNIQUE,
      level           TEXT NOT NULL,
      ch              TEXT NOT NULL,
      code            TEXT,
      template        TEXT NOT NULL,
      frame           TEXT,
      count           INTEGER NOT NULL DEFAULT 0,
      first_seen      TEXT NOT NULL,
      last_seen       TEXT NOT NULL,
      versions        TEXT NOT NULL DEFAULT '[]',
      last_request_id TEXT,
      last_run_id     TEXT,
      account_id      TEXT,
      state           TEXT NOT NULL DEFAULT 'open',
      state_at        TEXT,
      state_by        TEXT
    );
    CREATE INDEX IF NOT EXISTS error_groups_seen ON error_groups(last_seen);
    CREATE INDEX IF NOT EXISTS error_groups_account ON error_groups(account_id, id);

    CREATE TABLE IF NOT EXISTS error_samples (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id   INTEGER NOT NULL REFERENCES error_groups(id) ON DELETE CASCADE,
      at         TEXT NOT NULL,
      request_id TEXT,
      run_id     TEXT,
      account_id TEXT,
      fields     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS error_samples_group ON error_samples(group_id, id);
    CREATE INDEX IF NOT EXISTS error_samples_at ON error_samples(at);

    CREATE TABLE IF NOT EXISTS imap_traces (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      ended_at   TEXT,
      started_by TEXT NOT NULL,
      events     INTEGER NOT NULL DEFAULT 0,
      dropped    INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS imap_traces_account ON imap_traces(account_id, id);
    CREATE INDEX IF NOT EXISTS imap_traces_started ON imap_traces(started_at);

    CREATE TABLE IF NOT EXISTS imap_trace_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      trace_id     INTEGER NOT NULL REFERENCES imap_traces(id) ON DELETE CASCADE,
      at           TEXT NOT NULL,
      account_id   TEXT NOT NULL,
      op           TEXT NOT NULL,
      status       TEXT NOT NULL,
      code         TEXT,
      stage        TEXT,
      ms           INTEGER NOT NULL,
      bytes_in     INTEGER,
      bytes_out    INTEGER,
      folder_token TEXT,
      request_id   TEXT,
      run_id       TEXT
    );
    CREATE INDEX IF NOT EXISTS imap_trace_events_trace ON imap_trace_events(trace_id, id);
    CREATE INDEX IF NOT EXISTS imap_trace_events_at ON imap_trace_events(at);

    CREATE TABLE IF NOT EXISTS process_runs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at   TEXT NOT NULL,
      version      TEXT NOT NULL,
      git_sha      TEXT,
      state        TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      ended_at     TEXT,
      end_reason   TEXT
    );
    CREATE INDEX IF NOT EXISTS process_runs_started ON process_runs(started_at);

    CREATE TABLE IF NOT EXISTS diag_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `,
      // step 2: one error group belongs to exactly ONE scope: the unique key is (fingerprint, account_id), where
      // account_id is NOT NULL and '' = an instance-level error (no account). diag.db is disposable: the step drops
      // the step-1 error tables (rows that may mix accounts) and creates them anew (docs/UPGRADING.md).
      2: `
    DROP TABLE IF EXISTS error_samples;
    DROP TABLE IF EXISTS error_groups;
    CREATE TABLE error_groups (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint     TEXT NOT NULL,
      account_id      TEXT NOT NULL DEFAULT '',
      level           TEXT NOT NULL,
      ch              TEXT NOT NULL,
      code            TEXT,
      template        TEXT NOT NULL,
      frame           TEXT,
      count           INTEGER NOT NULL DEFAULT 0,
      first_seen      TEXT NOT NULL,
      last_seen       TEXT NOT NULL,
      versions        TEXT NOT NULL DEFAULT '[]',
      last_request_id TEXT,
      last_run_id     TEXT,
      state           TEXT NOT NULL DEFAULT 'open',
      state_at        TEXT,
      state_by        TEXT,
      UNIQUE (fingerprint, account_id)
    );
    CREATE INDEX IF NOT EXISTS error_groups_seen ON error_groups(last_seen);
    CREATE INDEX IF NOT EXISTS error_groups_account ON error_groups(account_id, id);
    CREATE TABLE error_samples (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id   INTEGER NOT NULL REFERENCES error_groups(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL DEFAULT '',
      at         TEXT NOT NULL,
      request_id TEXT,
      run_id     TEXT,
      fields     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS error_samples_group ON error_samples(group_id, id);
    CREATE INDEX IF NOT EXISTS error_samples_at ON error_samples(at);
  `,
    },
  },
};

/** The tables of each file (besides schema_versions). legacy_import appears in three files. */
export const DB_TABLES: Readonly<Record<DbName, readonly string[]>> = {
  config: ['accounts', 'rules', 'rule_cursors', 'rule_applied', 'webhooks', 'webhook_cursors', 'webhook_deliveries', 'settings', 'account_tombstones', 'legacy_import'],
  history: ['rule_runs', 'legacy_import'],
  audit: ['audit', 'legacy_import'],
  diag: ['log_lines', 'error_groups', 'error_samples', 'imap_traces', 'imap_trace_events', 'process_runs', 'diag_state'],
};

/** The file a table lives in (the first file listing it). */
export function homeOf(table: string): DbName | null {
  for (const n of DB_NAMES) if (DB_TABLES[n].includes(table)) return n;
  return null;
}

/** Tables whose size is bounded by configuration (a few rows per account / rule / key): no prune needed. */
export const CONFIG_BOUNDED_TABLES = [
  'schema_versions', 'accounts', 'rules', 'rule_cursors', 'webhooks', 'webhook_cursors',
  // rule_applied: rows exist only for messages at or above their (account, folder) cursor — the engine deletes them
  // when the cursor passes the uid (and all of a folder's when UIDVALIDITY resets it), the FKs when the rule or
  // the account goes, a change of a rule's actions / folder too. The cursor moves after every handled message, so
  // at rest a folder holds rows for at most the ONE message a poll stopped at: ≤ enabled rules of that folder
  // (≤ MAILMANAGER_RULES_MAX_PER_POLL × rules in any case). Bounded by configuration, not by traffic.
  'rule_applied',
  // settings / diag_state: a fixed set of keys written by the code (SETTINGS_KEYS, DIAG_STATE_KEYS)
  'settings', 'diag_state',
  // legacy_import: one row per table copied from the single-file layout (≤ 9 per file)
  'legacy_import',
  // account_tombstones: one row per deleted account only until its rows in the other files are removed (the
  // delete, a retry at account creation, the start-up and daily sweep); bounded by account deletions, not traffic
  'account_tombstones',
] as const;

/**
 * Tables OUTSIDE config.db that carry an account id and must lose an account's rows when it is deleted (the
 * account delete leaves a tombstone until they are gone, src/store/accounts.ts). audit is deliberately absent: its
 * rows outlive the account (the record of who did what). tests/store/account-tombstones.test.ts holds this equal to
 * every table with an `account_id` column in history.db and diag.db.
 */
export const ACCOUNT_ROWS_ELSEWHERE: Readonly<Record<'history' | 'diag', readonly string[]>> = {
  history: ['rule_runs'],
  diag: ['log_lines', 'error_samples', 'error_groups', 'imap_trace_events', 'imap_traces'],
};

/** The growing logs: pruned by age and by row cap (pruneOld, capTable), within PRUNE_SCOPE. */
export const PRUNED_TABLES = [
  'rule_runs', 'audit', 'webhook_deliveries',
  'log_lines', 'error_groups', 'error_samples', 'imap_traces', 'imap_trace_events', 'process_runs',
] as const;
export type PrunedTable = typeof PRUNED_TABLES[number];

/** webhook_deliveries rows the prune may remove: the terminal ones (text equal to the partial indexes). */
export const WEBHOOK_TERMINAL_SQL = "status IN ('delivered', 'failed')";
/** webhook_deliveries rows the prune never removes: the outbox's work state (pending / held). */
export const WEBHOOK_OPEN_SQL = "status IN ('pending', 'held')";

/**
 * What the age and cap prune of each table may remove: `where` = the rows in reach (null = every row), `ageColumn`
 * = the time the age bound is measured on. Every DELETE of capTable / pruneOld carries `where`.
 */
export const PRUNE_SCOPE: Readonly<Record<PrunedTable, { readonly ageColumn: string; readonly where: string | null }>> = Object.freeze({
  rule_runs: { ageColumn: 'at', where: null },
  audit: { ageColumn: 'at', where: null },
  // open rows (pending / held) are the sender's work state: never pruned, bounded by MAILMANAGER_WEBHOOK_MAX_BACKLOG
  webhook_deliveries: { ageColumn: 'updated_at', where: WEBHOOK_TERMINAL_SQL },
  log_lines: { ageColumn: 'at', where: null },
  // a group is kept while it recurs: its age is the LAST time it was seen
  error_groups: { ageColumn: 'last_seen', where: null },
  error_samples: { ageColumn: 'at', where: null },
  imap_traces: { ageColumn: 'started_at', where: null },
  imap_trace_events: { ageColumn: 'at', where: null },
  process_runs: { ageColumn: 'started_at', where: null },
});
const scopeAnd = (table: PrunedTable): string => (PRUNE_SCOPE[table].where ? ` AND ${PRUNE_SCOPE[table].where}` : '');

export { DEFAULT_AUDIT_MAX_ROWS, DEFAULT_AUDIT_MIN_KEEP_HOURS, DEFAULT_RETENTION_DAYS, DEFAULT_RULE_RUNS_MAX_ROWS, DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS } from './types.js';
/** The stores run the cap prune of their own table after this many inserts (a burst cannot outrun the timer). */
export const CAP_CHECK_EVERY = 500;
/** A database file up to this size gets the one-time VACUUM that switches it to auto_vacuum = INCREMENTAL. */
export const ONE_TIME_VACUUM_MAX_BYTES = 64 * 1024 * 1024;
const JOURNAL_SIZE_LIMIT = 4 * 1024 * 1024;

/** diag.db fixed caps (not configurable: the file is disposable and small by design; SCOPE §9). */
export const ERROR_GROUPS_MAX_ROWS = 500;
export const ERROR_SAMPLES_PER_GROUP = 5;
export const ERROR_SAMPLES_MAX_ROWS = ERROR_GROUPS_MAX_ROWS * ERROR_SAMPLES_PER_GROUP;
export const IMAP_TRACES_MAX_ROWS = 200;
export const IMAP_TRACE_EVENTS_MAX_ROWS = 20_000;
export const PROCESS_RUNS_MAX_ROWS = 200;
/** Log history defaults (MAILMANAGER_LOG_HISTORY_*). */
export const DEFAULT_LOG_HISTORY_MAX_LINES = 20_000;
export const DEFAULT_LOG_HISTORY_DAYS = 7;
export const DEFAULT_LOG_HISTORY_MAX_BYTES = 16 * 1024 * 1024;

const pragmaNumber = (db: DatabaseSync, name: string): number => {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return Number(Object.values(row ?? {})[0] ?? 0);
};

const tableExists = (db: Db, name: string): boolean =>
  !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** A file holding the single-file layout (src/storage/legacy.ts) must never be opened as one of the four. */
export class LegacyDatabaseError extends Error {
  constructor() { super('this file is a single-file (legacy) database; it is split at boot, never opened directly'); this.name = 'LegacyDatabaseError'; }
}

export interface OpenOptions {
  /** Read-only: no pragma that writes, no migration (mailmanager doctor). A missing or too-new schema throws. */
  readOnly?: boolean;
}

/** The schema version a file records for `which` (null = none recorded). */
export function schemaVersionOf(db: Db, which: DbName): number | null {
  try {
    if (!tableExists(db, 'schema_versions')) return null;
    const row = db.prepare('SELECT version FROM schema_versions WHERE file = ?').get(which) as { version?: number | bigint } | undefined;
    return row?.version === undefined ? null : Number(row.version);
  } catch { return null; }
}

/**
 * Opens one file and brings it to its schema (`which`), or — `'all'`, tests only — every file's tables in ONE
 * connection (each file's version recorded under its name). A file with the single-file layout throws
 * LegacyDatabaseError; a schema newer than this build throws.
 */
export function openDb(path: string, which: DbName | 'all' = 'all', opts: OpenOptions = {}): Db {
  const names: readonly DbName[] = which === 'all' ? DB_NAMES : [which];
  if (opts.readOnly) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      if (tableExists(db, 'schema_version')) throw new LegacyDatabaseError();
      for (const n of names) {
        const v = schemaVersionOf(db, n);
        if (v === null) throw new Error(`database file has no ${n} schema`);
        if (v > DB_SCHEMAS[n].version) throw new Error(`database ${n} schema ${v} is newer than this build (${DB_SCHEMAS[n].version})`);
      }
    } catch (e) { db.close(); throw e; }
    return db;
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    // auto_vacuum must be chosen before the first table exists: a NEW file gets it here, before any migration
    const fresh = Number((db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get() as { n: number | bigint }).n) === 0;
    if (fresh) db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT};`);
    if (tableExists(db, 'schema_version')) throw new LegacyDatabaseError();
    if (!fresh && pragmaNumber(db, 'auto_vacuum') === 0) switchToIncrementalVacuum(db);
    db.exec('CREATE TABLE IF NOT EXISTS schema_versions (file TEXT PRIMARY KEY, version INTEGER NOT NULL)');
    for (const n of names) migrate(db, n);
  } catch (e) {
    try { db.close(); } catch { /* already closed */ }
    throw e;
  }
  return db;
}

function migrate(db: Db, which: DbName): void {
  const { version, migrations } = DB_SCHEMAS[which];
  let current = schemaVersionOf(db, which) ?? 0;
  if (current > version) throw new Error(`database ${which} schema ${current} is newer than this build (${version})`);
  while (current < version) {
    const next = current + 1;
    db.exec('BEGIN');
    try {
      db.exec(migrations[next]);
      db.prepare('INSERT INTO schema_versions (file, version) VALUES (?, ?) ON CONFLICT (file) DO UPDATE SET version = excluded.version').run(which, next);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    current = next;
  }
}

/** Paths of the four files (':memory:' allowed per file). */
export type DbPaths = Record<DbName, string>;

/** Opens the four files (each brought to its schema). On a failure the ones already open are closed. */
export function openDatabases(paths: DbPaths): Databases {
  const out: Partial<Databases> = {};
  try {
    for (const n of DB_NAMES) out[n] = openDb(paths[n], n);
  } catch (e) {
    for (const d of Object.values(out)) try { d.close(); } catch { /* closing */ }
    throw e;
  }
  return out as Databases;
}

/** Four separate in-memory databases (the production layout, for tests and for the not-configured fallback). */
export function memoryDatabases(): Databases {
  return openDatabases({ config: ':memory:', history: ':memory:', audit: ':memory:', diag: ':memory:' });
}

/** The same connection for every file (a Db opened with openDb(path) / openDb(path, 'all')). */
export function singleDatabases(db: Db): Databases {
  return { config: db, history: db, audit: db, diag: db };
}

/** The four files of a Deps (deps.dbs, else deps.db for every file). */
export function dbsOf(deps: { db: Db; dbs?: Databases }): Databases {
  return deps.dbs ?? singleDatabases(deps.db);
}

/** Closes each distinct connection once (never throws). */
export function closeDatabases(dbs: Databases): void {
  for (const d of new Set(Object.values(dbs))) { try { d.close(); } catch { /* already closed */ } }
}

/**
 * An existing file created with auto_vacuum = NONE: set INCREMENTAL and run the one VACUUM that makes it take
 * effect — only while the file is small (VACUUM rewrites the whole file and needs as much free space again).
 */
function switchToIncrementalVacuum(db: DatabaseSync): void {
  const pageSize = pragmaNumber(db, 'page_size');
  const before = pragmaNumber(db, 'page_count');
  if (before * pageSize > ONE_TIME_VACUUM_MAX_BYTES) {
    log.db.warn('database left at auto_vacuum NONE: too large for the one-time VACUUM', { pages: before, page_size: pageSize });
    return;
  }
  try {
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    log.db.info('database switched to auto_vacuum INCREMENTAL (one-time VACUUM)', { pages_before: before, pages_after: pragmaNumber(db, 'page_count'), page_size: pageSize });
  } catch (e) {
    log.db.warn('one-time VACUUM failed: database stays at auto_vacuum NONE', { error: e instanceof Error ? e.name : 'error' });
  }
}

export interface CapOptions {
  /** audit only: rows with `at` at or after this ISO time are never removed by the soft cap (the floor). */
  keepAfter?: string | null;
  /** audit only: the hard ceiling — newest rows kept whatever the floor says (≥ 1; absent = no ceiling). */
  hardMaxRows?: number;
}

/** The default hard ceiling of audit: 10 × the soft cap (10 × the default cap when the soft cap is off). */
export function defaultAuditHardMaxRows(softMaxRows: number): number {
  return 10 * (softMaxRows > 0 ? Math.floor(softMaxRows) : DEFAULT_AUDIT_MAX_ROWS);
}

/** The floor of the audit cap as an ISO time (null = no floor). */
export function auditFloorAt(minKeepHours: number, now: number = Date.now()): string | null {
  return minKeepHours > 0 ? new Date(now - minKeepHours * 3_600_000).toISOString() : null;
}

/** Hard-ceiling drops of audit rows younger than the floor since this process started (diagnose: error finding). */
export interface AuditFloorBreach { at: string; rows: number; total_rows: number; from_id: number; to_id: number }
let floorBreach: AuditFloorBreach | null = null;
export function auditFloorBreach(): AuditFloorBreach | null { return floorBreach; }
/** Tests only. */
export function resetAuditFloorBreach(): void { floorBreach = null; }

function cutOffId(db: Db, table: PrunedTable, keep: number): number | bigint | null {
  const where = PRUNE_SCOPE[table].where;
  const row = db.prepare(`SELECT id FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY id DESC LIMIT 1 OFFSET ?`).get(Math.floor(keep) - 1) as { id: number | bigint } | undefined;
  return row ? row.id : null;
}

/**
 * Keeps the newest `maxRows` rows of a log table (0 = no cap) — of the rows in PRUNE_SCOPE (webhook_deliveries:
 * the newest `maxRows` TERMINAL rows; its pending / held rows are not counted and never removed). One indexed lookup of the cut-off id (an OFFSET of
 * at most `maxRows` over the primary key, never over the whole table) and one rowid-range DELETE.
 *
 * audit, in this order: (1) the soft cap `maxRows` respecting the floor `keepAfter` — a row that recent is kept
 * even past the cap (request volume never decides how long audit evidence survives); one warn line per prune with
 * the count and the id range; (2) the hard ceiling `hardMaxRows`, which ignores the floor (newest kept) so the file
 * stays bounded whatever the request rate; when it removes rows younger than the floor it logs ONE error line with
 * the count and the id range and records the breach for the diagnose report.
 */
export function capTable(db: Db, table: PrunedTable, maxRows: number, opts: CapOptions = {}): number {
  if (!PRUNED_TABLES.includes(table)) return 0;
  if (table !== 'audit') {
    if (!(maxRows > 0)) return 0;
    const cut = cutOffId(db, table, maxRows);
    return cut === null ? 0 : Number(db.prepare(`DELETE FROM ${table} WHERE id < ?${scopeAnd(table)}`).run(cut).changes);
  }
  let removed = 0;
  const floor = opts.keepAfter ?? null;
  if (maxRows > 0) {
    const cut = cutOffId(db, 'audit', maxRows);
    if (cut !== null) {
      const where = floor ? 'id < ? AND at < ?' : 'id < ?';
      const args: Array<number | bigint | string> = floor ? [cut, floor] : [cut];
      const span = db.prepare(`SELECT MIN(id) AS lo, MAX(id) AS hi, COUNT(*) AS n FROM audit WHERE ${where}`).get(...args) as { lo: number | null; hi: number | null; n: number | bigint };
      if (Number(span.n)) {
        const n = Number(db.prepare(`DELETE FROM audit WHERE ${where}`).run(...args).changes);
        if (n) log.audit.warn('audit rows removed by the row cap', { rows: n, from_id: Number(span.lo), to_id: Number(span.hi), max_rows: Math.floor(maxRows), floor_at: floor });
        removed += n;
      }
    }
  }
  const hard = opts.hardMaxRows;
  if (hard !== undefined && hard > 0) {
    const cut = cutOffId(db, 'audit', hard);
    if (cut !== null) {
      const span = db.prepare(`SELECT MIN(id) AS lo, MAX(id) AS hi, COUNT(*) AS n,
          SUM(CASE WHEN ? IS NOT NULL AND at >= ? THEN 1 ELSE 0 END) AS young FROM audit WHERE id < ?`).get(floor, floor, cut) as { lo: number | null; hi: number | null; n: number | bigint; young: number | bigint | null };
      if (Number(span.n)) {
        const n = Number(db.prepare('DELETE FROM audit WHERE id < ?').run(cut).changes);
        const young = Number(span.young ?? 0);
        const fields = { rows: n, younger_than_floor: young, from_id: Number(span.lo), to_id: Number(span.hi), hard_max_rows: Math.floor(hard), floor_at: floor };
        if (young > 0) {
          log.audit.error('audit rows younger than the keep floor were dropped by the hard ceiling; the audit log channel is the record', fields);
          floorBreach = { at: new Date().toISOString(), rows: young + (floorBreach?.rows ?? 0), total_rows: n + (floorBreach?.total_rows ?? 0), from_id: floorBreach?.from_id ?? Number(span.lo), to_id: Number(span.hi) };
        } else if (n) {
          log.audit.warn('audit rows removed by the hard ceiling', fields);
        }
        removed += n;
      }
    }
  }
  return removed;
}

/**
 * log_lines only: keeps the newest rows whose `bytes` add up to at most `maxBytes` (0 = no byte cap). One window
 * query finds the newest row past the budget; everything up to it goes.
 */
export function capLogBytes(db: Db, maxBytes: number): number {
  if (!(maxBytes > 0)) return 0;
  const row = db.prepare(`SELECT id FROM (SELECT id, SUM(bytes) OVER (ORDER BY id DESC) AS total FROM log_lines)
    WHERE total > ? ORDER BY id DESC LIMIT 1`).get(Math.floor(maxBytes)) as { id: number | bigint } | undefined;
  return row ? Number(db.prepare('DELETE FROM log_lines WHERE id <= ?').run(row.id).changes) : 0;
}

/** Gives freed pages back to the file system and truncates the -wal file. Never throws. */
export function reclaimSpace(db: Db): void {
  try {
    db.exec('PRAGMA incremental_vacuum');
    if (!(db as { isTransaction?: boolean }).isTransaction) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (e) {
    log.db.warn('space reclaim failed', { error: e instanceof Error ? e.name : 'error' });
  }
}

/**
 * The stores' inline guard: call after every insert into `table`; every CAP_CHECK_EVERY calls it runs the cap
 * prune of that table (and gives the space back when rows went). Never throws (a failed prune is logged).
 */
export function createCapGuard(db: Db, table: PrunedTable, maxRows: number, every: number = CAP_CHECK_EVERY, capOpts: () => CapOptions = () => ({})): () => void {
  let inserts = 0;
  return () => {
    if (!(maxRows > 0) && !(capOpts().hardMaxRows! > 0)) return;
    inserts += 1;
    if (inserts < every) return;
    inserts = 0;
    try {
      const n = capTable(db, table, maxRows, capOpts());
      if (n) {
        reclaimSpace(db);
        log.db.info('row cap pruned', { table, rows: n });
      }
    } catch (e) {
      log.db.error('row cap prune failed', { table, error: e instanceof Error ? e.name : 'error' });
    }
  };
}

export interface LogHistoryBounds {
  /** Newest lines kept (0 = log history off: the table is emptied). */
  maxLines: number;
  /** Days of lines kept (0 = no age bound). Also the age bound of the IMAP traces. */
  days: number;
  /** Sum of the stored line bytes kept (0 = no byte cap). */
  maxBytes: number;
}

export interface PruneOptions {
  /** Rows older than this many days go (0 = no age bound): rule_runs, audit, terminal deliveries, error log, process runs. */
  days: number;
  /** Newest rows of audit kept (0 = no cap). */
  auditMaxRows: number;
  /** Newest rows of rule_runs kept (0 = no cap). */
  ruleRunsMaxRows: number;
  /** Newest TERMINAL rows of webhook_deliveries kept (0 = no cap; absent = DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS). */
  webhookDeliveriesMaxRows?: number;
  /** The audit cap never removes a row younger than this many hours (0 = no floor). Default DEFAULT_AUDIT_MIN_KEEP_HOURS. */
  auditMinKeepHours?: number;
  /** The audit hard ceiling the floor cannot override (≥ 1). Default defaultAuditHardMaxRows(auditMaxRows). */
  auditHardMaxRows?: number;
  /** log_lines and the IMAP traces (absent = the defaults). */
  logHistory?: LogHistoryBounds;
}

export type PruneResult = Record<PrunedTable, number>;

const isDb = (x: unknown): x is Db => !!x && typeof (x as Db).prepare === 'function' && typeof (x as Db).exec === 'function';

/**
 * The connection holding `table`: in a Databases map the table's home file; with a single connection, that
 * connection when it has the table (null otherwise).
 */
export function holderOf(target: Db | Partial<Databases>, table: string): Db | null {
  if (isDb(target)) return tableExists(target, table) ? target : null;
  const home = homeOf(table);
  const db = home ? target[home] : undefined;
  return db && tableExists(db, table) ? db : null;
}

/**
 * THE prune of the log tables (at start and on the timer, src/index.ts), each in the file that holds it and within
 * its PRUNE_SCOPE (never a pending / held webhook delivery): age bound, then row cap (log_lines also a byte cap);
 * then the space is given back in every file touched (incremental vacuum + WAL checkpoint TRUNCATE). `target` is
 * the four files, or one connection holding any of the tables (tests). Returns the rows removed per table.
 */
export function pruneOld(target: Db | Partial<Databases>, opts: PruneOptions, now: number = Date.now()): PruneResult {
  const out = Object.fromEntries(PRUNED_TABLES.map(t => [t, 0])) as PruneResult;
  const lh: LogHistoryBounds = opts.logHistory ?? { maxLines: DEFAULT_LOG_HISTORY_MAX_LINES, days: DEFAULT_LOG_HISTORY_DAYS, maxBytes: DEFAULT_LOG_HISTORY_MAX_BYTES };
  const touched = new Set<Db>();
  const ageDays: Record<PrunedTable, number> = {
    rule_runs: opts.days, audit: opts.days, webhook_deliveries: opts.days, error_groups: opts.days, error_samples: opts.days, process_runs: opts.days,
    log_lines: lh.days, imap_traces: lh.days, imap_trace_events: lh.days,
  };
  for (const t of PRUNED_TABLES) {
    const db = holderOf(target, t);
    if (!db) continue;
    touched.add(db);
    const days = ageDays[t];
    if (days > 0) {
      const cutoff = new Date(now - days * 86_400_000).toISOString();
      out[t] += Number(db.prepare(`DELETE FROM ${t} WHERE ${PRUNE_SCOPE[t].ageColumn} < ?${scopeAnd(t)}`).run(cutoff).changes);
    }
    switch (t) {
      case 'rule_runs': out[t] += capTable(db, t, opts.ruleRunsMaxRows); break;
      // audit: soft cap respecting the floor, then the hard ceiling ignoring it (capTable)
      case 'audit': out[t] += capTable(db, t, opts.auditMaxRows, {
        keepAfter: auditFloorAt(opts.auditMinKeepHours ?? DEFAULT_AUDIT_MIN_KEEP_HOURS, now),
        hardMaxRows: opts.auditHardMaxRows ?? defaultAuditHardMaxRows(opts.auditMaxRows),
      }); break;
      case 'webhook_deliveries': out[t] += capTable(db, t, opts.webhookDeliveriesMaxRows ?? DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS); break;
      case 'log_lines':
        if (!(lh.maxLines > 0)) out[t] += Number(db.prepare('DELETE FROM log_lines').run().changes);
        else out[t] += capTable(db, t, lh.maxLines) + capLogBytes(db, lh.maxBytes);
        break;
      case 'error_groups': out[t] += capTable(db, t, ERROR_GROUPS_MAX_ROWS); break;
      case 'error_samples': out[t] += capTable(db, t, ERROR_SAMPLES_MAX_ROWS); break;
      case 'imap_traces': out[t] += capTable(db, t, IMAP_TRACES_MAX_ROWS); break;
      case 'imap_trace_events': out[t] += capTable(db, t, IMAP_TRACE_EVENTS_MAX_ROWS); break;
      case 'process_runs': out[t] += capTable(db, t, PROCESS_RUNS_MAX_ROWS); break;
    }
  }
  // always (cheap when there is nothing to give back): rows the inline cap guard removed inside a transaction, or a
  // -wal file grown by a burst, are reclaimed here too
  for (const db of touched) reclaimSpace(db);
  return out;
}
