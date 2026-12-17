/**
 * The four SQLite files are small and HARD-bounded (docs/SCOPE.md §9):
 *   - every table is either bounded by configuration or pruned by age + row cap (DDL guard below), and lives in
 *     exactly the file src/db.ts names for it;
 *   - a stored row has a byte bound (worst-case rows through the stores);
 *   - filled to twice the caps and pruned, the tables hold exactly the caps and the file stays under the ceiling;
 *   - auto_vacuum INCREMENTAL on a new file, the one-time switch of an old file, space given back after a prune.
 */
import { createTokenizer } from '../src/diagnose/tokens.js';
import { createTraceStore, MAX_EVENTS_TOTAL, MAX_TRACE_EVENTS, MAX_TRACES } from '../src/diagnose/trace.js';
import { afterAll, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  CAP_CHECK_EVERY, capTable, CONFIG_BOUNDED_TABLES, createCapGuard, DEFAULT_AUDIT_MAX_ROWS, defaultAuditHardMaxRows, DEFAULT_RULE_RUNS_MAX_ROWS, DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS,
  closeDatabases, DB_NAMES, DB_SCHEMAS, DB_TABLES, ERROR_GROUPS_MAX_ROWS, ERROR_SAMPLES_MAX_ROWS, IMAP_TRACE_EVENTS_MAX_ROWS, IMAP_TRACES_MAX_ROWS,
  DEFAULT_LOG_HISTORY_DAYS, DEFAULT_LOG_HISTORY_MAX_BYTES, DEFAULT_LOG_HISTORY_MAX_LINES, ERROR_SAMPLES_PER_GROUP,
  openDatabases, openDb, PROCESS_RUNS_MAX_ROWS, PRUNE_SCOPE, PRUNED_TABLES, pruneOld, resetAuditFloorBreach, WEBHOOK_OPEN_SQL, WEBHOOK_TERMINAL_SQL,
  type PrunedTable,
} from '../src/db.js';
import { createRuleStore, RUN_MESSAGE_ID_MAX, RUN_SUBJECT_MAX } from '../src/rules/store.js';
import { MAX_ACTIONS } from '../src/rules/schema.js';
import { ACTOR_MAX, AUDIT_ACTIONS, createAuditLog } from '../src/store/audit.js';
import { buildDiagnoseReport } from '../src/diagnose/report.js';
import { createLogStore } from '../src/diagnose/log-store.js';
import { createErrorLog } from '../src/diagnose/error-log.js';
import { startProcessRun } from '../src/diagnose/process-runs.js';
import { createWebhookStore, MAX_WEBHOOKS_PER_ACCOUNT } from '../src/webhooks/store.js';
import { WEBHOOK_URL_MAX } from '../src/webhooks/url.js';
import { makeConfig, makeDeps } from './diagnose/fixtures.js';
import { DEFAULT_WEBHOOK_MAX_BACKLOG, type Db, type Principal, type RuleAction } from '../src/types.js';

const dir = mkdtempSync(join(tmpdir(), 'mm-dbsize-'));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** The default-cap ceiling stated in docs/SCOPE.md §9 (both tables at 5000 rows of full-length typical text). */
const CEILING_BYTES = 5 * 1024 * 1024; // measured 4.03 MiB (2026-12-16) with every subject at the 200-char clip
/** The same at the default caps, per file (docs/SCOPE.md §9). */
const HISTORY_CEILING_BYTES = 3.5 * 1024 * 1024; // measured 2.55 MiB (2026-12-16)
const AUDIT_CEILING_BYTES = 2.5 * 1024 * 1024; // measured 1.82 MiB (2026-12-16)
/** diag.db filled to every cap with every row at its maximum (log lines at the 8 KiB cut, error samples at 2 KiB). */
const DIAG_CEILING_BYTES = 32 * 1024 * 1024;
/** Hard per-row bounds (payload bytes of every column), from the clips and the rule schema's limits. */
const AUDIT_ROW_MAX_BYTES = 2 * 1024;
const RULE_RUN_ROW_MAX_BYTES = 24 * 1024;
const WEBHOOK_ROW_MAX_BYTES = 6 * 1024;
const WEBHOOK_DELIVERY_ROW_MAX_BYTES = 4 * 1024;
/**
 * On-disk cost of one worst-case webhook_deliveries row (1000-character 3-byte folder) incl. its indexes — the folder
 * is stored twice (row + the unique key) and spills to overflow pages. × DEFAULT_WEBHOOK_MAX_BACKLOG = one webhook's worst backlog (SCOPE §9).
 */
const WEBHOOK_DELIVERY_ROW_FILE_MAX_BYTES = 12 * 1024; // measured 9 056 bytes (2026-12-16)
/** On-disk cost of one typical audit row incl. its four indexes (stated in docs/SCOPE.md §9). */
const AUDIT_ROW_FILE_BYTES = 400;
/** The audit table's true ceiling: the default hard ceiling (50 000 rows) × the worst-case row on disk (SCOPE §9). */
const AUDIT_HARD_CEILING_BYTES = 160 * 1024 * 1024; // measured 137.0 MiB (2 874 bytes a worst-case row, 2026-12-16)

const pragma = (db: Db, name: string): number => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as object)[0]);
const fileBytes = (db: Db): number => pragma(db, 'page_count') * pragma(db, 'page_size');
const ACCOUNT = { id: 'soc', name: 's', host: 'imap.example.test', port: 993, tls: 'implicit' as const, username: 'u' };

function seedAccount(db: Db): void {
  db.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 't', 't')`)
    .run(ACCOUNT.id, ACCOUNT.name, ACCOUNT.host, ACCOUNT.port, ACCOUNT.tls, ACCOUNT.username);
  db.prepare(`INSERT INTO webhooks (id, account_id, name, url, created_at, updated_at) VALUES (1, 'soc', 'w', 'https://hooks.example.test/', 't', 't')`).run();
}

let deliverySeq = 0;
function insertDelivery(db: Db, at: string, status: 'pending' | 'held' | 'delivered' | 'failed' = 'delivered'): void {
  deliverySeq++;
  db.prepare(`INSERT INTO webhook_deliveries (at, delivery_id, webhook_id, account_id, folder, uidvalidity, uid, status, updated_at) VALUES (?, ?, 1, 'soc', 'INBOX', 1, ?, ?, ?)`)
    .run(at, `d-${deliverySeq}`, deliverySeq, status, at);
}
const countOf = (db: Db, where = '1 = 1'): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE ${where}`).get() as { n: number }).n);

const rowBytes = (db: Db, table: string): number => {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name);
  const sql = `SELECT MAX(${cols.map(c => `COALESCE(length(CAST(${c} AS BLOB)), 0)`).join(' + ')}) AS n FROM ${table}`;
  return Number((db.prepare(sql).get() as { n: number }).n);
};

describe('DDL guard: no table grows unbounded', () => {
  it('every table in src/db.ts is bounded by configuration or covered by the prune', () => {
    const src = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8');
    const ddl = [src, ...DB_NAMES.flatMap(n => Object.values(DB_SCHEMAS[n].migrations))].join('\n');
    const created = new Set([...ddl.matchAll(/CREATE\s+(?:VIRTUAL\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)/gi)].map(m => m[1].toLowerCase()));
    for (const m of ddl.matchAll(/ALTER\s+TABLE\s+\w+\s+RENAME\s+TO\s+(\w+)/gi)) created.add(m[1].toLowerCase());
    expect(created.size).toBeGreaterThan(0);
    const known = new Set<string>([...CONFIG_BOUNDED_TABLES, ...PRUNED_TABLES]);
    const unbounded = [...created].filter(t => !known.has(t));
    expect(unbounded).toEqual([]); // a new table: add a row cap to pruneOld (PRUNED_TABLES) or list it as bounded by configuration
    // and the live schema agrees with the parse: each file holds exactly its own tables (+ its schema record)
    for (const n of DB_NAMES) {
      const db = openDb(':memory:', n);
      const live = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map(r => r.name);
      expect(live.filter(t => !known.has(t))).toEqual([]);
      expect(live.sort()).toEqual(['schema_versions', ...DB_TABLES[n]].sort());
      db.close();
    }
    // a table lives in one file only (legacy_import: each file's own record of the split)
    const homes = DB_NAMES.flatMap(n => DB_TABLES[n]).filter(t => t !== 'legacy_import');
    expect(homes.length).toBe(new Set(homes).size);
  });

  it('pruneOld has a row cap for every pruned table', () => {
    const src = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('export function pruneOld('));
    for (const t of PRUNED_TABLES) expect(body).toContain(`case '${t}':`);
  });

  /** One row of `table` dated `at` (its age column); parents of child rows are fresh (they must survive the age bound). */
  function insertAged(db: Db, table: PrunedTable, at: string, i: number): void {
    const now = new Date().toISOString();
    switch (table) {
      case 'rule_runs': db.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uid, subject, outcome, actions) VALUES (?, 1, 'soc', 'INBOX', ?, 's', 'dry_run', '[]')`).run(at, i); break;
      case 'audit': db.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, args_digest, outcome) VALUES (?, 'a', 'a', 'user', 'rest', 'x', 'd', 'ok')`).run(at); break;
      case 'webhook_deliveries': insertDelivery(db, at); break;
      case 'log_lines': db.prepare(`INSERT INTO log_lines (at, level, ch, msg, line, bytes) VALUES (?, 'warn', 'app', 'm', '{}', 2)`).run(at); break;
      case 'error_groups': db.prepare(`INSERT INTO error_groups (fingerprint, level, ch, template, count, first_seen, last_seen) VALUES (?, 'error', 'app', 'm', 1, ?, ?)`).run(`fp-${at}-${i}`, at, at); break;
      case 'error_samples': {
        db.prepare(`INSERT INTO error_groups (fingerprint, level, ch, template, count, first_seen, last_seen) VALUES ('fp-live', 'error', 'app', 'm', 1, ?, ?) ON CONFLICT (fingerprint, account_id) DO NOTHING`).run(now, now);
        db.prepare(`INSERT INTO error_samples (group_id, at, fields) VALUES ((SELECT id FROM error_groups WHERE fingerprint = 'fp-live'), ?, '{}')`).run(at);
        break;
      }
      case 'imap_traces': db.prepare(`INSERT INTO imap_traces (account_id, started_at, expires_at, started_by) VALUES ('soc', ?, ?, 'k')`).run(at, at); break;
      case 'imap_trace_events': {
        db.prepare(`INSERT INTO imap_traces (id, account_id, started_at, expires_at, started_by) VALUES (999999, 'soc', ?, ?, 'k') ON CONFLICT (id) DO NOTHING`).run(now, now);
        db.prepare(`INSERT INTO imap_trace_events (trace_id, at, account_id, op, status, ms) VALUES (999999, ?, 'soc', 'select', 'ok', 1)`).run(at);
        break;
      }
      case 'process_runs': db.prepare(`INSERT INTO process_runs (started_at, version, state, last_seen_at) VALUES (?, 'v', 'ended', ?)`).run(at, at); break;
    }
  }

  it('every pruned table is cut by age in pruneOld, in the file that holds it', () => {
    const dbs = openDatabases({ config: ':memory:', history: ':memory:', audit: ':memory:', diag: ':memory:' });
    seedAccount(dbs.config);
    const old = '2020-01-01T00:00:00.000Z';
    const at = (t: PrunedTable): Db => dbs[DB_NAMES.find(n => DB_TABLES[n].includes(t))!];
    for (const t of PRUNED_TABLES) for (let i = 0; i < 3; i++) insertAged(at(t), t, old, i);
    const res = pruneOld(dbs, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, webhookDeliveriesMaxRows: 0, auditMinKeepHours: 0, logHistory: { maxLines: 1000, days: 30, maxBytes: 0 } });
    for (const t of PRUNED_TABLES) expect([t, res[t]]).toEqual([t, 3]);
    closeDatabases(dbs);
  });

  it('the configurable caps cut in pruneOld; the fixed caps of the diagnostics tables are what capTable enforces', () => {
    const db = openDb(':memory:');
    seedAccount(db);
    for (let i = 0; i < 5; i++) {
      for (const t of ['rule_runs', 'audit', 'webhook_deliveries', 'log_lines'] as const) insertAged(db, t, new Date().toISOString(), i);
    }
    expect(pruneOld(db, { days: 30, auditMaxRows: 2, ruleRunsMaxRows: 2, webhookDeliveriesMaxRows: 2, auditMinKeepHours: 0, logHistory: { maxLines: 2, days: 30, maxBytes: 0 } }))
      .toMatchObject({ rule_runs: 3, audit: 3, webhook_deliveries: 3, log_lines: 3 });
    // log history off (0 lines): the table is emptied by the prune
    expect(pruneOld(db, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, logHistory: { maxLines: 0, days: 30, maxBytes: 0 } }).log_lines).toBe(2);
    // the byte cap keeps the newest lines whose bytes fit
    for (let i = 0; i < 10; i++) db.prepare(`INSERT INTO log_lines (at, level, ch, msg, line, bytes) VALUES (?, 'warn', 'app', 'm', '{}', 100)`).run(new Date().toISOString());
    expect(pruneOld(db, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, logHistory: { maxLines: 1000, days: 30, maxBytes: 350 } }).log_lines).toBe(7);
    expect([ERROR_GROUPS_MAX_ROWS, ERROR_SAMPLES_MAX_ROWS, IMAP_TRACES_MAX_ROWS, IMAP_TRACE_EVENTS_MAX_ROWS, PROCESS_RUNS_MAX_ROWS].every(n => n > 0)).toBe(true);
    db.close();
  });

  it('webhook_deliveries: the prune scope is the terminal rows; pending / held rows survive the age bound and the cap', () => {
    expect(PRUNE_SCOPE.webhook_deliveries.where).toBe(WEBHOOK_TERMINAL_SQL);
    expect(PRUNE_SCOPE.rule_runs.where).toBeNull();
    expect(PRUNE_SCOPE.audit.where).toBeNull();
    // the partial indexes of step 5 carry the same predicate text (so the prune's statements can use them)
    expect(DB_SCHEMAS.config.migrations[1]).toContain(`WHERE ${WEBHOOK_TERMINAL_SQL};`);
    expect(DB_SCHEMAS.config.migrations[1]).toContain(`WHERE ${WEBHOOK_OPEN_SQL};`);
    // every generic DELETE of the prune (`DELETE FROM ${table}`) appends the scope
    const src = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8');
    const generic = src.split('\n').filter(l => /DELETE FROM \$\{/.test(l));
    expect(generic.length).toBe(2);
    for (const l of generic) expect(l).toContain('scopeAnd(');

    const db = openDb(':memory:');
    seedAccount(db);
    const old = '2020-01-01T00:00:00.000Z';
    for (const st of ['pending', 'held', 'delivered', 'failed'] as const) for (let i = 0; i < 4; i++) insertDelivery(db, old, st);
    const res = pruneOld(db, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, webhookDeliveriesMaxRows: 0, auditMinKeepHours: 0 });
    expect(res.webhook_deliveries).toBe(8);
    expect(countOf(db, WEBHOOK_OPEN_SQL)).toBe(8);
    expect(countOf(db, WEBHOOK_TERMINAL_SQL)).toBe(0);
    // the cap counts terminal rows only and never removes an open one, however old or many
    const now = new Date().toISOString();
    for (let i = 0; i < 6; i++) insertDelivery(db, now, i % 2 ? 'failed' : 'delivered');
    for (let i = 0; i < 6; i++) insertDelivery(db, now, 'pending');
    expect(capTable(db, 'webhook_deliveries', 2)).toBe(4);
    expect(countOf(db, WEBHOOK_TERMINAL_SQL)).toBe(2);
    expect(countOf(db, WEBHOOK_OPEN_SQL)).toBe(14);
    // the age of a terminal row is when it became terminal (updated_at), not when the event arrived
    db.prepare(`UPDATE webhook_deliveries SET status = 'failed', updated_at = ? WHERE id = (SELECT MIN(id) FROM webhook_deliveries WHERE status = 'held')`).run(now);
    expect(pruneOld(db, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, webhookDeliveriesMaxRows: 0, auditMinKeepHours: 0 }).webhook_deliveries).toBe(0);
    db.close();
  });
});

/**
 * The pruned part of a pruned table is a view of what happened; the cap or the retention may delete any row of it at
 * any time. So no code path decides anything on what it reads there (an idempotency or cursor marker never lives in
 * one). Every SELECT / JOIN on a PRUNED_TABLES table (or on a table named at run time) under src/ is either
 *   - a webhook_deliveries read whose statement selects OPEN rows only (pending / held: outside PRUNE_SCOPE, never
 *     pruned) — OPEN_READERS; the part of the statement after the table name must carry the open predicate and name
 *     no terminal status and no OR (fail closed: a statement the scan cannot read is not open), or
 *   - a listing / reporting / prune function — READERS.
 * Both are exact-match lists by file#enclosing function with a count: a new reader fails, a stale entry fails.
 */
const OPEN_PREDICATE = /\$\{WEBHOOK_OPEN_SQL\}|status\s*=\s*'(?:pending|held)'|status\s+IN\s*\(\s*'pending'\s*,\s*'held'\s*\)/i;
const TERMINAL_PREDICATE = /\$\{WEBHOOK_TERMINAL_SQL\}|status\s+IN\s*\(\s*'delivered'\s*,\s*'failed'\s*\)/i;

/** The string literal of `text` that contains `idx` (from idx to its end), or null when the scan cannot tell. */
function statementTail(text: string, idx: number): string | null {
  const lineStart = text.lastIndexOf('\n', idx) + 1;
  const before = text.slice(lineStart, idx);
  for (const q of ["'", '"']) {
    const n = before.split(q).length - 1;
    if (n % 2 === 1 && before.lastIndexOf(q) > before.lastIndexOf('`')) {
      const end = text.indexOf(q, idx);
      const eol = text.indexOf('\n', idx);
      return end < 0 || (eol >= 0 && end > eol) ? null : text.slice(idx, end);
    }
  }
  if ((text.slice(0, idx).split('`').length - 1) % 2 !== 1) return null; // not inside a template literal
  const end = text.indexOf('`', idx);
  return end < 0 ? null : text.slice(idx, end);
}

const isOpenOnly = (tail: string | null): boolean =>
  tail !== null && OPEN_PREDICATE.test(tail) && !/'(?:delivered|failed)'/i.test(tail) && !/\bOR\s+status\b/i.test(tail);

function srcFiles(): { root: string; files: string[] } {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else if (/\.(ts|js|mjs)$/.test(e.name)) files.push(p);
    }
  };
  walk(join(root, 'src'));
  return { root, files };
}

const ENCLOSING = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)|^ {4}(\w+)\([^)]*\)\s*\{/;
function enclosingName(lines: string[], i: number): string {
  for (let j = i; j >= 0; j--) {
    const e = ENCLOSING.exec(lines[j]);
    if (e) return e[1] ?? e[2] ?? e[3];
  }
  return '?';
}

describe('guard: no decision reads a pruned table', () => {
  const READERS: Record<string, { n: number; why: string }> = {
    'src/storage/legacy.ts#LEGACY_MIGRATIONS': { n: 1, why: 'legacy step 4 carries the old applied markers over to rule_applied, once, on the private copy of the split' },
    'src/storage/split.ts#copyTable': { n: 1, why: 'the legacy split: copies every row of a legacy table once' },
    'src/storage/split.ts#digestRows': { n: 1, why: 'the legacy split: count + checksum of the rows copied (verify)' },
    'src/storage/split.ts#prepareStorage': { n: 2, why: 'the legacy split: "no target table holds rows yet" (refuse over a file in use) and the row count of a table the legacy file did not have' },
    'src/db.ts#capLogBytes': { n: 1, why: 'the prune itself: the byte window of log_lines' },
    'src/db.ts#cutOffId': { n: 1, why: 'the prune itself: the cut-off id of a cap (within PRUNE_SCOPE)' },
    'src/db.ts#capTable': { n: 2, why: 'the prune itself: the id ranges (and rows inside the floor) it logs' },
    'src/diagnose/report.ts#fileFacts': { n: 1, why: 'reporting: row counts per file' },
    'src/diagnose/report.ts#dbFacts': { n: 1, why: 'reporting: oldest_at' },
    'src/storage/ops.ts#fileStorageFacts': { n: 3, why: 'reporting (GET /diagnose/storage): row count, oldest and newest row time per table' },
    'src/diagnose/report.ts#auditTopSubs': { n: 1, why: 'reporting: the top actor subs of the last hour in the db_cap_audit finding' },
    'src/diagnose/bundle.ts#auditCounts': { n: 1, why: 'reporting (bundle): audit events by action / outcome / actor kind' },
    'src/diagnose/bundle.ts#collectKnownValues': { n: 2, why: 'the scrubber\'s list of private values: the folders of the cursors (config tables, not pruned; read through a variable) and the callers named in audit (a pruned caller is simply not in the list, and the generic shapes still apply)' },
    'src/diagnose/doctor.ts#runDoctor': { n: 4, why: 'reporting (offline doctor, read-only): the outbox by status, the newest stored times for the clock check (log_lines, process_runs, audit)' },
    'src/diagnose/trace.ts#createTraceStore': { n: 2, why: 'the trace view itself: running traces on start (a pruned trace row simply ends that trace early: nothing is recorded, nothing else is decided) and one trace by id for a reply' },
    'src/diagnose/trace.ts#events': { n: 1, why: 'listing (GET /diagnose/accounts/:id/trace)' },
    'src/diagnose/trace.ts#latest': { n: 1, why: 'listing (the latest trace of an account)' },
    'src/rules/store.ts#listRuns': { n: 1, why: 'listing (REST / MCP / CLI / UI rule runs)' },
    'src/store/audit.ts#listAudit': { n: 1, why: 'listing (REST / MCP / CLI / UI audit)' },
    'src/store/audit.ts#createAuditLog': { n: 2, why: 'the two fold lookups: compact the view itself, decide nothing else' },
    'src/webhooks/store.ts#listDeliveries': { n: 1, why: 'listing (webhook deliveries)' },
    'src/diagnose/log-store.ts#queryLogHistory': { n: 1, why: 'listing (GET /diagnose/logs/history, doctor, bundle)' },
    'src/diagnose/error-log.ts#createErrorLog': { n: 2, why: 'compacts the view itself: the group of a fingerprint (a pruned group is simply started again) and the sample trim' },
    'src/diagnose/error-log.ts#listErrorGroups': { n: 1, why: 'listing (errors list / export)' },
    'src/diagnose/error-log.ts#getErrorGroup': { n: 2, why: 'listing (one group + its samples)' },
    'src/diagnose/error-log.ts#setErrorState': { n: 1, why: 'reads back the group it just changed for the reply' },
    'src/diagnose/error-log.ts#errorCounts': { n: 1, why: 'reporting: groups per state' },
    'src/diagnose/process-runs.ts#startProcessRun': { n: 1, why: 'reporting: how the previous run ended, for the boot line' },
    'src/diagnose/process-runs.ts#listProcessRuns': { n: 1, why: 'listing (state, bundle, doctor)' },
    'src/webhooks/store.ts#createWebhookStore': { n: 3, why: 'REST: one delivery by id (show; retry of a FAILED row — gone = 404 / conflict); reporting: counts by status, dropped rows per webhook (diagnose)' },
  };
  /** webhook_deliveries reads that select open rows only: the sender's / watcher's decisions. */
  const OPEN_READERS: Record<string, { n: number; why: string }> = {
    'src/webhooks/store.ts#createWebhookStore': { n: 7, why: 'due rows, one open row by id, the per-webhook backlog count and its oldest-first overflow, held rows to expire, webhooks with held rows, oldest open row (reporting)' },
  };

  it('every reader of a pruned table selects only rows outside the prune, or is a listing, reporting or prune function', () => {
    const { root, files } = srcFiles();
    const tables = PRUNED_TABLES.join('|');
    const read = new RegExp(`\\b(?:FROM|JOIN)\\s+(${tables}|\\$\\{)`, 'g');
    const found: Record<string, number> = {};
    const foundOpen: Record<string, number> = {};
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      const lines = text.split('\n');
      let offset = 0;
      lines.forEach((line, i) => {
        for (const m of line.matchAll(read)) {
          if (/DELETE\s+$/i.test(line.slice(0, m.index))) continue; // a prune, not a read (checked below)
          const key = `${relative(root, f).split('\\').join('/')}#${enclosingName(lines, i)}`;
          const open = m[1] === 'webhook_deliveries' && isOpenOnly(statementTail(text, offset + m.index!));
          const into = open ? foundOpen : found;
          into[key] = (into[key] ?? 0) + 1;
        }
        offset += line.length + 1;
      });
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(READERS).map(([k, v]) => [k, v.n])));
    expect(foundOpen).toEqual(Object.fromEntries(Object.entries(OPEN_READERS).map(([k, v]) => [k, v.n])));
  });

  it('a DELETE of webhook_deliveries outside the prune removes terminal rows only, or the rows of a deleted owner', () => {
    const OWNER_GONE: Record<string, number> = {
      'src/store/accounts.ts#createAccountStore': 1, // the account is deleted (its webhooks and their deliveries with it)
      'src/webhooks/store.ts#createWebhookStore': 1, // the webhook is deleted
    };
    const { root, files } = srcFiles();
    const found: Record<string, number> = {};
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      const lines = text.split('\n');
      let offset = 0;
      lines.forEach((line, i) => {
        for (const m of line.matchAll(/DELETE\s+FROM\s+webhook_deliveries\b/g)) {
          const tail = statementTail(text, offset + m.index!);
          if (tail !== null && TERMINAL_PREDICATE.test(tail) && !/\bOR\s+status\b|'(?:pending|held)'/i.test(tail)) continue;
          const key = `${relative(root, f).split('\\').join('/')}#${enclosingName(lines, i)}`;
          found[key] = (found[key] ?? 0) + 1;
        }
        offset += line.length + 1;
      });
    }
    expect(found).toEqual(OWNER_GONE);
  });

  it('the scan classifies statements as intended (fail closed)', () => {
    const t = (src: string): boolean => isOpenOnly(statementTail(src, src.indexOf('FROM')));
    expect(t("db.prepare(`SELECT * FROM webhook_deliveries WHERE id = ? AND ${WEBHOOK_OPEN_SQL}`)")).toBe(true);
    expect(t("db.prepare(`SELECT * FROM webhook_deliveries\n  WHERE status = 'pending' AND x = ?`)")).toBe(true);
    expect(t("db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?')")).toBe(false);
    expect(t("db.prepare(`SELECT * FROM webhook_deliveries WHERE status = 'pending' OR status = 'failed'`)")).toBe(false);
    expect(t("db.prepare(`SELECT * FROM webhook_deliveries WHERE status = 'held' OR status <> 'x'`)")).toBe(false);
    expect(t("db.prepare(`SELECT * FROM webhook_deliveries WHERE status = 'pending' AND (n IS NULL OR n <= ?)`)")).toBe(true);
    expect(t("db.prepare(`SELECT * FROM webhook_deliveries WHERE status IN ('pending', 'held', 'failed')`)")).toBe(false);
    expect(t("db.prepare(`UPDATE x SET status = 'failed' WHERE id IN (SELECT id FROM webhook_deliveries WHERE ${WEBHOOK_OPEN_SQL})`)")).toBe(true);
    expect(t("// a comment: SELECT FROM webhook_deliveries WHERE status = 'held'")).toBe(false);
  });
});

describe('row caps', () => {
  it('capTable keeps the newest rows; 0 = no cap', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 10; i++) db.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, args_digest, outcome) VALUES ('t', 'a', 'a', 'user', 'rest', ?, 'd', 'ok')`).run(`a${i}`);
    expect(capTable(db, 'audit', 0)).toBe(0);
    expect(capTable(db, 'audit', 4)).toBe(6);
    expect((db.prepare('SELECT id FROM audit ORDER BY id').all() as Array<{ id: number }>).map(r => Number(r.id))).toEqual([7, 8, 9, 10]);
    expect(capTable(db, 'audit', 4)).toBe(0);
    expect(capTable(db, 'audit', 100)).toBe(0);
    db.close();
  });

  it('the inline guard runs the cap prune every CAP_CHECK_EVERY inserts', () => {
    const db = openDb(':memory:');
    const audit = createAuditLog(db, Date.now, { maxRows: 10, minKeepHours: 0 });
    const P: Principal = { kind: 'user', name: 'alice', sub: 'u1', role: 'admin', groups: [], scopes: [], clientId: 'c', accounts: null };
    for (let i = 0; i < CAP_CHECK_EVERY - 1; i++) audit.begin({ principal: P, via: 'rest', action: 'rule.update', accountId: null, args: { i } }).done('ok');
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n)).toBe(CAP_CHECK_EVERY - 1);
    audit.begin({ principal: P, via: 'rest', action: 'rule.update', accountId: null, args: {} }).done('ok');
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n)).toBe(10);
    const guard = createCapGuard(db, 'audit', 0, 1);
    guard(); // no cap: nothing happens
    db.close();
  });
});

describe('bytes per row', () => {
  it('worst-case rows stay under the hard per-row bounds', () => {
    const db = openDb(':memory:');
    seedAccount(db);
    const astral = '\u{1F600}';
    const P: Principal = { kind: 'user', name: astral.repeat(5000), sub: 'x'.repeat(16_000), role: 'admin', groups: [], scopes: [], clientId: 'c', accounts: null };
    const audit = createAuditLog(db);
    audit.begin({ principal: P, via: 'rest', action: 'message.attachment', accountId: 'a'.repeat(40), args: { folder: 'f'.repeat(100_000) } }).done('error', 'mailbox_auth_failed');
    const a = db.prepare('SELECT actor, actor_sub, args_digest FROM audit').get() as { actor: string; actor_sub: string; args_digest: string };
    expect(Array.from(a.actor).length).toBeLessThanOrEqual(ACTOR_MAX);
    expect(a.actor_sub.length).toBeLessThanOrEqual(ACTOR_MAX);
    expect(a.args_digest).toMatch(/^[0-9a-f]{16}$/); // a digest, never the arguments
    expect(rowBytes(db, 'audit')).toBeLessThanOrEqual(AUDIT_ROW_MAX_BYTES);

    // rule_runs: every text at its limit — 10 copy actions with 500-unit 3-byte-char folders (the largest JSON the
    // schema allows), a 200-code-point astral subject, a hostile Message-ID
    const folder = '€'.repeat(500);
    const actions: RuleAction[] = Array.from({ length: MAX_ACTIONS }, () => ({ type: 'copy', folder }));
    const flagActions: RuleAction[] = Array.from({ length: MAX_ACTIONS }, () => ({ type: 'add_flags', flags: Array.from({ length: 20 }, (_, i) => `${'k'.repeat(62)}${String(i).padStart(2, '0')}`) }));
    const rules = createRuleStore(db);
    for (const acts of [actions, flagActions]) {
      rules.recordRun({ rule_id: 1, account_id: 'soc', folder, uidvalidity: 4_294_967_295, uid: 4_294_967_295, message_id: `<${astral.repeat(100_000)}@x>`,
        subject: astral.repeat(10_000), outcome: 'failed', actions: acts, code: 'mailbox_unavailable' });
    }
    const r = db.prepare('SELECT subject, message_id FROM rule_runs').get() as { subject: string; message_id: string };
    expect(Array.from(r.subject).length).toBe(RUN_SUBJECT_MAX);
    expect(Array.from(r.message_id).length).toBe(RUN_MESSAGE_ID_MAX);
    const worst = rowBytes(db, 'rule_runs');
    process.stdout.write(`db-size: worst rule_runs row ${worst} bytes, worst audit row ${rowBytes(db, 'audit')} bytes\n`);
    expect(worst).toBeLessThanOrEqual(RULE_RUN_ROW_MAX_BYTES);

    // webhooks / webhook_deliveries: the longest URL and folder the validator accepts (no mail content is stored)
    const hooks = createWebhookStore(db);
    const longFolder = '€'.repeat(1000);
    const w = hooks.create('soc', { name: 'w'.repeat(40), url: `https://hooks.example.test/${'p'.repeat(WEBHOOK_URL_MAX - 40)}`, folder: longFolder, payload: 'envelope' });
    hooks.recordArrivals('soc', longFolder, [w.id], [{ uidvalidity: 4_294_967_295, uid: 4_294_967_295, received_at: new Date().toISOString(), size: 2 ** 40 }], 4_294_967_295, 4_294_967_295);
    const d = hooks.due(new Date(Date.now() + 1000).toISOString(), 1)[0];
    hooks.markFailed(d.id, 'too_many_attempts', 599, null, new Date().toISOString(), 'redirect_refused');
    expect(rowBytes(db, 'webhooks')).toBeLessThanOrEqual(WEBHOOK_ROW_MAX_BYTES);
    expect(rowBytes(db, 'webhook_deliveries')).toBeLessThanOrEqual(WEBHOOK_DELIVERY_ROW_MAX_BYTES);
    db.close();
  });

  it('webhook_deliveries filled to twice the cap through the store (receiver down): cap terminal rows + the backlog open rows', () => {
    const db = openDb(':memory:');
    seedAccount(db);
    const hooks = createWebhookStore(db, { maxDeliveries: DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS });
    for (let batch = 0; batch < (2 * DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS) / 200; batch++) {
      const arrivals = Array.from({ length: 200 }, (_, i) => ({ uidvalidity: 1, uid: batch * 200 + i + 1, received_at: null, size: 1000 }));
      hooks.recordArrivals('soc', 'INBOX', [1], arrivals, 1, (batch + 1) * 200);
    }
    // nothing was ever sent: the newest DEFAULT_WEBHOOK_MAX_BACKLOG are pending, the older ones failed (backlog_overflow)
    // and capped as history
    expect(countOf(db, WEBHOOK_OPEN_SQL)).toBe(DEFAULT_WEBHOOK_MAX_BACKLOG);
    expect(countOf(db, WEBHOOK_TERMINAL_SQL)).toBe(DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS);
    expect(countOf(db)).toBe(DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS + DEFAULT_WEBHOOK_MAX_BACKLOG);
    expect(Number((db.prepare(`SELECT MIN(uid) AS u FROM webhook_deliveries WHERE ${WEBHOOK_OPEN_SQL}`).get() as { u: number }).u)).toBe(2 * DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS - DEFAULT_WEBHOOK_MAX_BACKLOG + 1);
    db.close();
  });

  it('one webhook\'s worst-case backlog on disk: DEFAULT_WEBHOOK_MAX_BACKLOG worst rows, each under WEBHOOK_DELIVERY_ROW_FILE_MAX_BYTES (SCOPE §9)', () => {
    const path = join(dir, 'backlog.db');
    const db = openDb(path);
    seedAccount(db);
    const hooks = createWebhookStore(db);
    const folder = '€'.repeat(1000); // the longest folder the webhook validator accepts, in 3-byte characters
    const w = hooks.create('soc', { name: 'w'.repeat(40), url: 'https://hooks.example.test/x', folder });
    const before = fileBytes(db);
    const N = 2 * DEFAULT_WEBHOOK_MAX_BACKLOG;
    for (let batch = 0; batch < N / 200; batch++) {
      const arrivals = Array.from({ length: 200 }, (_, i) => ({ uidvalidity: 4_294_967_295, uid: 4_000_000_000 + batch * 200 + i, received_at: new Date().toISOString(), size: 2 ** 40 }));
      hooks.recordArrivals('soc', folder, [w.id], arrivals, 4_294_967_295, 4_000_000_000 + (batch + 1) * 200);
    }
    db.prepare(`DELETE FROM webhook_deliveries WHERE ${WEBHOOK_TERMINAL_SQL}`).run(); // keep the backlog alone
    expect(countOf(db, WEBHOOK_OPEN_SQL)).toBe(DEFAULT_WEBHOOK_MAX_BACKLOG);
    db.exec('PRAGMA incremental_vacuum');
    const perRow = (fileBytes(db) - before) / DEFAULT_WEBHOOK_MAX_BACKLOG;
    process.stdout.write(`db-size: worst webhook_deliveries row ${rowBytes(db, 'webhook_deliveries')} bytes, ${perRow.toFixed(0)} bytes on disk; one webhook's worst backlog ${((perRow * DEFAULT_WEBHOOK_MAX_BACKLOG) / 1_048_576).toFixed(1)} MiB, an account at ${MAX_WEBHOOKS_PER_ACCOUNT} webhooks ${((perRow * DEFAULT_WEBHOOK_MAX_BACKLOG * MAX_WEBHOOKS_PER_ACCOUNT) / 1_048_576).toFixed(0)} MiB\n`);
    expect(rowBytes(db, 'webhook_deliveries')).toBeLessThanOrEqual(WEBHOOK_DELIVERY_ROW_MAX_BYTES);
    expect(perRow).toBeLessThan(WEBHOOK_DELIVERY_ROW_FILE_MAX_BYTES);
    db.close();
  });
});

describe('file size', () => {
  it('a new file is auto_vacuum INCREMENTAL, WAL, journal_size_limit 4 MiB', () => {
    const db = openDb(join(dir, 'new.db'));
    expect(pragma(db, 'auto_vacuum')).toBe(2);
    expect(String(Object.values(db.prepare('PRAGMA journal_mode').get() as object)[0])).toBe('wal');
    expect(pragma(db, 'journal_size_limit')).toBe(4 * 1024 * 1024);
    db.close();
  });

  it('an existing auto_vacuum NONE file is switched once (VACUUM) and keeps its rows', () => {
    const path = join(dir, 'old.db');
    const old = new DatabaseSync(path);
    old.exec(DB_SCHEMAS.audit.migrations[1]);
    old.exec("CREATE TABLE schema_versions (file TEXT PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO schema_versions (file, version) VALUES ('audit', 1);");
    old.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, args_digest, outcome) VALUES ('t', 'a', 'a', 'user', 'rest', 'x', 'd', 'ok')`).run();
    expect(pragma(old, 'auto_vacuum')).toBe(0);
    old.close();
    const db = openDb(path, 'audit');
    expect(pragma(db, 'auto_vacuum')).toBe(2);
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n)).toBe(1);
    db.close();
    openDb(path, 'audit').close(); // a second open does nothing more
  });

  it('filled to twice the caps through the stores and pruned: rows = caps, history.db + audit.db under the stated ceiling', () => {
    const paths = { config: join(dir, 'fill-config.db'), history: join(dir, 'fill-history.db'), audit: join(dir, 'fill-audit.db'), diag: join(dir, 'fill-diag.db') };
    const dbs = openDatabases(paths);
    seedAccount(dbs.config);
    // the cap alone (no floor): what the caps give; the floor's own bound is measured below
    const audit = createAuditLog(dbs.audit, Date.now, { minKeepHours: 0 });
    const rules = createRuleStore(dbs.config, { history: dbs.history });
    const P: Principal = { kind: 'user', name: 'analyst.name@example.test', sub: '3f1c9a7e-5b2d-4e8f-9a6b-1c2d3e4f5a6b', role: 'write', groups: [], scopes: [], clientId: 'c', accounts: null };
    const subject = 'S'.repeat(RUN_SUBJECT_MAX); // every subject at the clip
    const actions: RuleAction[] = [{ type: 'add_flags', flags: ['\\Seen', 'Phishing-Reported'] }, { type: 'move', folder: 'Archive/Phishing/Reported/2026' }];
    dbs.audit.exec('BEGIN'); // speed only: the stores' inserts are the same statements
    dbs.history.exec('BEGIN');
    for (let i = 0; i < 2 * DEFAULT_AUDIT_MAX_ROWS; i++) audit.begin({ principal: P, via: 'rest', action: 'message.move', accountId: 'soc', args: { i } }).done('ok');
    for (let i = 0; i < 2 * DEFAULT_RULE_RUNS_MAX_ROWS; i++) {
      rules.recordRun({ rule_id: 1 + (i % 20), account_id: 'soc', folder: 'INBOX', uidvalidity: 1_700_000_000, uid: 100_000 + i,
        message_id: `<${i}.CAFE1234567890@mail.example.test>`, subject, outcome: 'applied', actions, code: null });
    }
    dbs.history.exec('COMMIT');
    dbs.audit.exec('COMMIT');
    const res = pruneOld(dbs, { days: 30, auditMaxRows: DEFAULT_AUDIT_MAX_ROWS, ruleRunsMaxRows: DEFAULT_RULE_RUNS_MAX_ROWS, auditMinKeepHours: 0 });
    expect(res.audit + res.rule_runs).toBeGreaterThanOrEqual(0); // the inline guard already did most of it
    expect(Number((dbs.audit.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n)).toBe(DEFAULT_AUDIT_MAX_ROWS);
    expect(Number((dbs.history.prepare('SELECT COUNT(*) AS n FROM rule_runs').get() as { n: number }).n)).toBe(DEFAULT_RULE_RUNS_MAX_ROWS);
    const sizes: Record<string, number> = {};
    for (const n of DB_NAMES) {
      expect(pragma(dbs[n], 'freelist_count')).toBe(0); // incremental vacuum gave the space back
      expect(statSync(`${paths[n]}-wal`).size).toBe(0); // checkpoint(TRUNCATE) after the prune
      sizes[n] = fileBytes(dbs[n]);
    }
    process.stdout.write(`db-size: at the default caps ${DB_NAMES.map(n => `${n}.db ${sizes[n]} bytes (${(sizes[n] / 1_048_576).toFixed(2)} MiB)`).join(', ')}\n`);
    expect(sizes.history + sizes.audit).toBeLessThan(CEILING_BYTES);
    expect(sizes.history).toBeLessThan(HISTORY_CEILING_BYTES);
    expect(sizes.audit).toBeLessThan(AUDIT_CEILING_BYTES);
    closeDatabases(dbs);
  });
});

describe('diag.db: the true worst case (docs/SCOPE.md §9)', () => {
  it('log lines, error groups + samples and process runs filled past every cap with maximal rows stay under DIAG_CEILING_BYTES', () => {
    const path = join(dir, 'diag-worst.db');
    const db = openDb(path, 'diag');
    const bounds = { maxLines: DEFAULT_LOG_HISTORY_MAX_LINES, days: DEFAULT_LOG_HISTORY_DAYS, maxBytes: DEFAULT_LOG_HISTORY_MAX_BYTES };
    const lines = createLogStore(db, bounds, { flushMs: 3_600_000, maxQueue: 1_000_000 });
    const big = 'x'.repeat(7800); // just under the 8 KiB cut: stored whole
    for (let i = 0; i < 2 * DEFAULT_LOG_HISTORY_MAX_LINES; i++) {
      lines.push({ t: new Date().toISOString(), level: 'warn', ch: 'mail', msg: 'mailbox call failed', account: 'soc', request_id: `req-${String(i).padStart(16, '0')}`, run_id: 'run-aaaaaaaaaaaa', code: 'mailbox_unavailable', pad: big });
      if (i % 2000 === 1999) lines.flush();
    }
    lines.flush();
    const errors = createErrorLog(db, { version: 'v'.repeat(60), flushMs: 3_600_000 });
    for (let g = 0; g < ERROR_GROUPS_MAX_ROWS + 100; g++) {
      for (let k = 0; k < ERROR_SAMPLES_PER_GROUP + 3; k++) {
        errors.push({ t: new Date().toISOString(), level: 'error', ch: 'mail', msg: `distinct failure ${'z'.repeat(250)} kind-${String.fromCharCode(97 + (g % 26))}${String.fromCharCode(97 + Math.floor(g / 26) % 26)}`, account: 'soc', code: 'internal', pad: 'p'.repeat(4000) });
      }
      if (g % 100 === 99) errors.flush();
    }
    errors.flush();
    for (let i = 0; i < PROCESS_RUNS_MAX_ROWS + 50; i++) startProcessRun(db, { version: 'v'.repeat(60), git_sha: 'f'.repeat(40) }).end('stopped', 'SIGTERM');
    // mailbox traces: more traces and events than the caps, every field at its longest
    const tk = createTokenizer({ key: Buffer.alloc(32), stable: true });
    const traces = createTraceStore(db, () => tk);
    for (let t = 0; t < 8; t++) {
      const acct = `a${String(t).padStart(39, 'b')}`;
      traces.start(acct, 30, 'k'.repeat(200));
      for (let i = 0; i < MAX_TRACE_EVENTS; i++) traces.record({ account_id: acct, op: `o${'p'.repeat(39)}`, ok: false, code: `c${'d'.repeat(39)}`, ms: 2_000_000_000, folder: `f${i}`, bytes_in: 2 ** 40 });
      traces.stop(acct);
    }
    pruneOld(db, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, logHistory: bounds });
    const count = (t: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const logBytes = Number((db.prepare('SELECT SUM(bytes) AS n FROM log_lines').get() as { n: number }).n);
    expect(logBytes).toBeLessThanOrEqual(DEFAULT_LOG_HISTORY_MAX_BYTES);
    expect(count('log_lines')).toBeLessThanOrEqual(DEFAULT_LOG_HISTORY_MAX_LINES);
    expect(count('error_groups')).toBeLessThanOrEqual(ERROR_GROUPS_MAX_ROWS);
    expect(count('error_samples')).toBeLessThanOrEqual(ERROR_SAMPLES_MAX_ROWS);
    expect(count('process_runs')).toBeLessThanOrEqual(PROCESS_RUNS_MAX_ROWS);
    expect(count('imap_trace_events')).toBeLessThanOrEqual(MAX_EVENTS_TOTAL + 500);
    expect(count('imap_traces')).toBeLessThanOrEqual(MAX_TRACES);
    const bytes = fileBytes(db);
    process.stdout.write(`db-size: diag.db at every cap with maximal rows: ${bytes} bytes (${(bytes / 1_048_576).toFixed(1)} MiB; log_lines ${count('log_lines')} rows / ${logBytes} line bytes, error_groups ${count('error_groups')}, error_samples ${count('error_samples')}, imap_trace_events ${count('imap_trace_events')})\n`);
    expect(bytes).toBeLessThan(DIAG_CEILING_BYTES);
    db.close();
  });
});

describe('audit hard ceiling: the true worst case (docs/SCOPE.md §9)', () => {
  it('at the default hard ceiling with every row at its maximum, the audit table stays under AUDIT_HARD_CEILING_BYTES', () => {
    const path = join(dir, 'hard.db');
    const db = openDb(path);
    let t = Date.parse('2026-12-16T00:00:00.000Z');
    const hard = defaultAuditHardMaxRows(DEFAULT_AUDIT_MAX_ROWS);
    expect(hard).toBe(50_000);
    const audit = createAuditLog(db, () => t, { maxRows: DEFAULT_AUDIT_MAX_ROWS, minKeepHours: 24, hardMaxRows: hard });
    // every text column at its clip with 3-byte characters (the largest bytes per clipped code unit)
    const P: Principal = { kind: 'user', name: '€'.repeat(5000), sub: '€'.repeat(5000), role: 'write', groups: [], scopes: [], clientId: 'c', accounts: null };
    const account = `a${'b'.repeat(39)}`;
    // the longest action that changes state: successful events with distinct arguments never fold
    const action = Object.keys(AUDIT_ACTIONS).filter(a => AUDIT_ACTIONS[a].changes).reduce((a, b) => (b.length > a.length ? b : a));
    const before = fileBytes(db);
    db.exec('BEGIN');
    for (let i = 0; i < hard + 2 * CAP_CHECK_EVERY; i++) {
      t += 1000; // one a second (an identical-repeat lookup scans the key's rows of the last 60 s): all inside the floor
      audit.begin({ principal: P, via: 'rest', action, accountId: account, args: { i } }).done('ok');
    }
    db.exec('COMMIT');
    pruneOld(db, { days: 30, auditMaxRows: DEFAULT_AUDIT_MAX_ROWS, auditMinKeepHours: 100_000, auditHardMaxRows: hard, ruleRunsMaxRows: 0 }, t);
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n)).toBe(hard);
    const bytes = fileBytes(db) - before;
    process.stdout.write(`db-size: audit at the hard ceiling (${hard} worst-case rows): ${bytes} bytes (${(bytes / 1_048_576).toFixed(1)} MiB, ${(bytes / hard).toFixed(0)} bytes a row)\n`);
    expect(bytes).toBeLessThan(AUDIT_HARD_CEILING_BYTES);
    resetAuditFloorBreach();
    db.close();
  });
});

describe('audit floor: on-disk cost per row (docs/SCOPE.md §9 arithmetic)', () => {
  it('rows held by the floor cost under AUDIT_ROW_FILE_BYTES each on disk; one key flooded for 24 h is at most 1440 rows', () => {
    const path = join(dir, 'floor.db');
    const db = openDb(path);
    let t = Date.parse('2026-12-16T00:00:00.000Z');
    const audit = createAuditLog(db, () => t, { maxRows: DEFAULT_AUDIT_MAX_ROWS, minKeepHours: 24 });
    const P: Principal = { kind: 'user', name: 'analyst.name@example.test', sub: '3f1c9a7e-5b2d-4e8f-9a6b-1c2d3e4f5a6b', role: 'write', groups: [], scopes: [], clientId: 'c', accounts: null };
    const before = fileBytes(db);
    const N = 4 * DEFAULT_AUDIT_MAX_ROWS; // non-foldable writes inside the floor: all kept
    db.exec('BEGIN');
    for (let i = 0; i < N; i++) { t += 1; audit.begin({ principal: P, via: 'rest', action: 'message.flags', accountId: 'soc', args: { i } }).done('ok'); }
    db.exec('COMMIT');
    pruneOld(db, { days: 30, auditMaxRows: DEFAULT_AUDIT_MAX_ROWS, ruleRunsMaxRows: 0, auditMinKeepHours: 24 }, t);
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n)).toBe(N); // the floor held every row
    const perRow = (fileBytes(db) - before) / N;
    process.stdout.write(`db-size: audit rows held by the floor cost ${perRow.toFixed(0)} bytes each on disk (${N} rows)\n`);
    expect(perRow).toBeLessThan(AUDIT_ROW_FILE_BYTES);
    // one foldable key flooded for 24 h (an event every second): one row per minute
    db.exec('DELETE FROM audit');
    db.exec('BEGIN');
    for (let i = 0; i < 86_400; i++) { t += 1000; audit.record({ principal: P, via: 'rest', action: 'message.move', accountId: 'soc', args: { i } }, 'refused', 'forbidden'); }
    db.exec('COMMIT');
    const rows = Number((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n);
    expect(rows).toBeLessThanOrEqual(1441);
    expect(Number((db.prepare('SELECT SUM(count) AS n FROM audit').get() as { n: number }).n)).toBe(86_400);
    db.close();
  });
});

describe('diagnose report', () => {
  const insert = (db: Db, at: string, sub: string, n = 1): void => {
    db.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, args_digest, outcome, count) VALUES (?, 'Display Name', ?, 'user', 'rest', 'x', 'd', 'refused', ?)`).run(at, sub, n);
  };

  it('no floor: shows rows, bounds, sizes; warns when the cap cuts into the last 24 hours', () => {
    resetAuditFloorBreach(); // the hard-ceiling measurement above recorded one in this process
    const deps = makeDeps({ config: makeConfig({ auditMaxRows: 3, ruleRunsMaxRows: 0, retentionDays: 30, auditMinKeepHours: 0 }) });
    for (let i = 0; i < 3; i++) insert(deps.db, '2026-12-16T09:00:00.000Z', 'u-1');
    const now = new Date('2026-12-16T10:00:00.000Z');
    const r = buildDiagnoseReport(deps, null, { now, env: {} });
    expect(r.db.tables.audit).toBe(3);
    expect(r.db.tables.rule_applied).toBe(0);
    expect(r.db.bounds).toEqual({ retention_days: 30, audit_max_rows: 3, rule_runs_max_rows: 0, audit_min_keep_hours: 0, audit_hard_max_rows: 50000 });
    expect(r.db.audit_floor_breach).toBeNull();
    expect(r.db.oldest_at).toEqual({ audit: '2026-12-16T09:00:00.000Z', rule_runs: null });
    expect(r.db.file_bytes).toBeNull(); // in memory
    expect(r.db.wal_bytes).toBeNull();
    expect(r.findings.map(f => f.code)).toContain('db_cap_audit');
    expect(r.findings.map(f => f.code)).not.toContain('db_cap_rule_runs'); // no cap
    // an oldest row older than a day: the cap is fine
    const later = buildDiagnoseReport(deps, null, { now: new Date('2026-12-18T10:00:00.000Z'), env: {} });
    expect(later.findings.map(f => f.code)).not.toContain('db_cap_audit');
    deps.db.close();
  });

  it('with the floor: warns when the floor holds rows above the cap, naming the top actor SUBs of the last hour (never names)', () => {
    const deps = makeDeps({ config: makeConfig({ auditMaxRows: 3, ruleRunsMaxRows: 0, retentionDays: 30, auditMinKeepHours: 24 }) });
    const now = new Date('2026-12-16T10:00:00.000Z');
    for (let i = 0; i < 3; i++) insert(deps.db, '2026-12-16T09:30:00.000Z', 'u-flood', 400);
    // at the cap, not over it: nothing held by the floor yet
    expect(buildDiagnoseReport(deps, null, { now, env: {} }).findings.map(f => f.code)).not.toContain('db_cap_audit');
    insert(deps.db, '2026-12-16T09:40:00.000Z', 'key:ops');
    insert(deps.db, '2026-12-16T08:00:00.000Z', 'u-old'); // outside the last hour
    const r = buildDiagnoseReport(deps, null, { now, env: {} });
    expect(r.db.audit_top_subs_last_hour).toEqual([{ actor_sub: 'u-flood', rows: 3, events: 1200 }, { actor_sub: 'key:ops', rows: 1, events: 1 }]);
    const f = r.findings.find(x => x.code === 'db_cap_audit');
    expect(f?.message).toContain('u-flood (3 rows, 1200 events)');
    expect(f?.message).toContain('MAILMANAGER_AUDIT_MIN_KEEP_HOURS');
    expect(JSON.stringify(r)).not.toContain('Display Name');
    deps.db.close();
  });

  it('the hard ceiling dropped rows younger than the floor: error finding db_audit_floor_breached', () => {
    resetAuditFloorBreach();
    const deps = makeDeps({ config: makeConfig({ auditMaxRows: 2, auditMinKeepHours: 24, auditHardMaxRows: 3 }) });
    for (let i = 0; i < 5; i++) insert(deps.db, new Date().toISOString(), `u-${i}`);
    expect(buildDiagnoseReport(deps, null, { env: {} }).findings.map(f => f.code)).not.toContain('db_audit_floor_breached');
    capTable(deps.db, 'audit', 2, { keepAfter: new Date(Date.now() - 86_400_000).toISOString(), hardMaxRows: 3 });
    const r = buildDiagnoseReport(deps, null, { env: {} });
    expect(r.db.audit_floor_breach).toMatchObject({ rows: 2, from_id: 1, to_id: 2 });
    const f = r.findings.find(x => x.code === 'db_audit_floor_breached');
    expect(f).toMatchObject({ level: 'error' });
    expect(f?.message).toMatch(/younger than the keep floor were dropped.*`audit` log channel is the record/);
    resetAuditFloorBreach();
    deps.db.close();
  });
});
