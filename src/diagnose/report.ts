/**
 * The diagnose report (GET /api/v1/diagnose, docs/DIAGNOSE.md).
 *
 * PASTE-SAFE BY CONSTRUCTION: every field below is copied one by one from an allow-listed source — account ids,
 * booleans, counts, ERROR_STATUS codes, ISO times, env var NAMES with set / unset / secret source, group names of
 * the MCP gate table, and host tokens (redact.ts). Nothing is spread from a row or a config object, so a field added
 * to Account or Config later cannot leak into the report. Never a host, user name, address, subject, folder name,
 * URL, token or password; config problem lines are reduced to the variable names they mention.
 *
 * Findings carry fixed text only: `{ level, code, message, fix }` (+ `account` = an account id when it is about one).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildInfo } from '../build-info.js';
import { ENV_VARS, mcpGroupVarNames, unknownServerVars } from '../env-vars.js';
import { auditFloorBreach, DB_NAMES, DB_TABLES, dbsOf, schemaVersionOf, type Db, type DbName } from '../db.js';
import { storageStatusOf } from '../storage/status.js';
import type { StorageStatus } from '../storage/split.js';
import { safe } from '../log.js';
import { ERROR_STATUS, WEBHOOK_ERROR_CODES, type Account, type Deps, type ErrorCode, type Principal, type Rule, type Webhook } from '../types.js';
import { webhooksOf } from '../webhooks/index.js';
import { webhookState } from '../webhooks/state.js';
import { hostOfUrl } from '../webhooks/url.js';
import { pgpCounts, type PgpSection } from './pgp.js';
import { getLogRing, type RingStats } from './ring.js';
import { hostToken, variableNames } from './redact.js';

export type FindingLevel = 'error' | 'warn' | 'info';

export interface Finding {
  level: FindingLevel;
  code: string;
  message: string;
  fix: string;
  account?: string;
}

export type EnvState = 'set' | 'unset';
/** Where a secret comes from: inline value, a file path in the variable, the file of the same name in SECRETS_DIR. */
export type SecretSource = 'inline' | 'file' | 'secrets_dir' | 'none';

export interface EnvRow {
  name: string;
  state: EnvState;
  secret: boolean;
  /** Secrets only. */
  source?: SecretSource;
  /** Secrets read from a file only: can this process read it. */
  file_readable?: boolean;
}

export interface AccountView {
  id: string;
  enabled: boolean;
  allow_writes: boolean;
  host: string;
  port: number;
  tls: string;
  tls_verify: boolean;
  credential: 'found' | 'missing' | 'unreadable' | 'error';
  connected: boolean;
  last_used_at: string | null;
  last_ok_at: string | null;
  last_error: ErrorCode | null;
  last_error_at: string | null;
  poll_interval_sec: number;
  rules: { total: number; enabled: number; live: number };
  engine: { last_poll_at: string | null; last_code: ErrorCode | null } | null;
}

export interface WebhookAccountView {
  account: string;
  /** Webhooks by state (active / disabled / blocked_host / no_secret / engine_off). */
  by_state: Record<string, number>;
  /** Destination hosts as hostToken() tokens (sorted, distinct). */
  hosts: string[];
  deliveries: Record<string, number>;
  /** Age of the oldest pending or held delivery, seconds (null: none). */
  oldest_pending_age_sec: number | null;
  /** Webhooks whose last 5 or more attempts all failed: id, consecutive_failures, last_error (closed list). */
  failing: Array<{ webhook: number; consecutive_failures: number; last_error: string | null }>;
  /**
   * Events dropped without a delivery, per webhook, as long as those failed rows are still in the history: oldest
   * undelivered rows over MAILMANAGER_WEBHOOK_MAX_BACKLOG (`backlog_overflow`) and held rows past the retention days
   * (`expired_held`); last_at = when the newest of them was dropped.
   */
  dropped: Array<{ webhook: number; backlog_overflow: number; expired_held: number; last_at: string | null }>;
}

export interface DbFileView {
  name: DbName;
  /** The file's basename (never a directory); ':memory:' in memory. */
  file: string;
  schema_version: number | null;
  size_bytes: number | null;
  file_bytes: number | null;
  wal_bytes: number | null;
  writable: boolean | null;
  tables: Record<string, number | null>;
}

export interface StorageView {
  state: StorageStatus['state'] | 'unknown';
  legacy: StorageStatus['legacy'];
  split: StorageStatus['split'];
  error: StorageStatus['error'];
  warnings: string[];
}

export interface DiagnoseReport {
  generated_at: string;
  build: { version: string; git_sha: string | null; build_date: string | null; node: string; uptime_sec: number; platform: string };
  config: {
    ok: boolean;
    errors: number;
    warnings: number;
    mcp_errors: number;
    ui_errors: number;
    /** Variable names mentioned by the problem lines (the lines themselves may quote values and are not shown). */
    variables_in_errors: string[];
    variables_in_warnings: string[];
    variables_in_mcp_errors: string[];
    variables_in_ui_errors: string[];
  };
  env: EnvRow[];
  /** MAILMANAGER_* variables set in the environment that the server does not know (a configuration error). */
  unknown_variables: string[];
  switches: {
    writes_enabled: boolean;
    rules_enabled: boolean;
    mcp_enabled: boolean;
    ui_enabled: boolean;
    webhooks_enabled: boolean;
    pgp_enabled: boolean;
    allow_insecure_tls: boolean;
    oidc_configured: boolean;
    api_keys: number;
    groups_configured: { read: boolean; write: boolean; admin: boolean };
    public_url_set: boolean;
    allowed_hosts: number;
    mcp_groups: Record<string, boolean>;
  };
  limits: { max_message_bytes: number; text_clip_chars: number; rate_limit_per_min: number; retention_days: number; rules_min_poll_sec: number; rules_max_per_poll: number };
  db: {
    /** Every table of every file could be read. */
    ok: boolean;
    /** Every file can be written (a lock is taken and released per file; nothing is written). */
    writable: boolean | null;
    /** config.db's schema version (per file: `files`). */
    schema_version: number | null;
    /** Sums over the four files: pages in use, bytes on disk, -wal bytes (null: in memory). */
    size_bytes: number | null;
    file_bytes: number | null;
    wal_bytes: number | null;
    /** Rows per table (all files). */
    tables: Record<string, number | null>;
    /** Per file: basename, schema version, sizes, writable, its tables. */
    files: DbFileView[];
    /** Storage layout: fresh / current / migrated / error, the kept legacy file, this boot's split, errors. */
    storage: StorageView;
    /** The bounds of the log tables (docs/SCOPE.md §9): age, row caps, the audit floor (0 = off). */
    bounds: { retention_days: number; audit_max_rows: number; rule_runs_max_rows: number; audit_min_keep_hours: number; audit_hard_max_rows: number };
    /** Since this process started: audit rows younger than the floor dropped by the hard ceiling (null = none). */
    audit_floor_breach: { at: string; rows: number; total_rows: number; from_id: number; to_id: number } | null;
    /** Time of the oldest row of each log table (null: empty or unreadable). */
    oldest_at: { audit: string | null; rule_runs: string | null };
    /** Audit rows of the last hour by actor `sub` (never the name): the five with the most rows; events = folded total. */
    audit_top_subs_last_hour: Array<{ actor_sub: string; rows: number; events: number }>;
  };
  accounts: AccountView[];
  rule_engine: { enabled: boolean; running: boolean; accounts_with_enabled_rules: number };
  /** Webhooks (docs/WEBHOOKS.md): never a URL, path, query, folder or secret; hosts as tokens only. */
  webhooks: {
    enabled: boolean;
    watcher_running: boolean;
    /** Entries in MAILMANAGER_WEBHOOK_ALLOWED_HOSTS (count only). */
    allowed_hosts: number;
    accounts: WebhookAccountView[];
  };
  /** PGP decryption (SCOPE §17): counts and reason codes only, never a fingerprint or key id. */
  pgp: PgpSection;
  log_ring: RingStats | null;
  findings: Finding[];
}

interface EnvVarLike { name: string; secret?: boolean }

/** The server's variables: ENV_VARS rows minus the CLI-only ones, plus the per-group MCP variables (names only). */
function envVarList(): EnvVarLike[] {
  const list = ENV_VARS as unknown as readonly unknown[];
  const rows: EnvVarLike[] = !Array.isArray(list) ? [] : list.flatMap(v => (v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string' && (v as { cliOnly?: unknown }).cliOnly !== true
    ? [{ name: (v as { name: string }).name, secret: (v as { secret?: unknown }).secret === true }]
    : []));
  const seen = new Set(rows.map(r => r.name));
  try { for (const n of mcpGroupVarNames()) if (!seen.has(n)) { rows.push({ name: n, secret: false }); seen.add(n); } } catch { /* table only */ }
  return rows;
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,99}$/;
function unknownNames(env: NodeJS.ProcessEnv): string[] {
  try { return unknownServerVars(env).filter(n => NAME_RE.test(n)).sort(); } catch { return []; }
}

function readable(file: string): boolean {
  try { fs.accessSync(file, fs.constants.R_OK); return true; } catch { return false; }
}

export function envRows(env: NodeJS.ProcessEnv): EnvRow[] {
  const secretsDir = (env.SECRETS_DIR ?? '').trim() || '/run/secrets';
  return envVarList().map(v => {
    const raw = env[v.name];
    const state: EnvState = raw !== undefined && raw.trim() !== '' ? 'set' : 'unset';
    if (!v.secret) return { name: v.name, state, secret: false };
    if (state === 'set') {
      const val = raw!.trim();
      return val.startsWith('/')
        ? { name: v.name, state, secret: true, source: 'file' as const, file_readable: readable(val) }
        : { name: v.name, state, secret: true, source: 'inline' as const };
    }
    for (const candidate of [v.name, v.name.toLowerCase()]) {
      const file = path.join(secretsDir, candidate);
      if (fs.existsSync(file)) return { name: v.name, state, secret: true, source: 'secrets_dir' as const, file_readable: readable(file) };
    }
    return { name: v.name, state, secret: true, source: 'none' as const };
  });
}

/** Reporting only: the actor subs with the most audit rows since `since` (top 5). */
function auditTopSubs(db: Db, since: string): DiagnoseReport['db']['audit_top_subs_last_hour'] {
  try {
    const rows = db.prepare(`SELECT actor_sub, COUNT(*) AS n, SUM(count) AS events FROM audit WHERE at >= ?
      GROUP BY actor_sub ORDER BY n DESC, actor_sub LIMIT 5`).all(since) as Array<{ actor_sub: unknown; n: number | bigint; events: number | bigint | null }>;
    return rows.map(r => ({ actor_sub: safe(r.actor_sub, 100), rows: Number(r.n), events: Number(r.events ?? r.n) }));
  } catch { return []; }
}

const pragmaOf = (db: Db, name: string): number | null => {
  try {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    const n = Number(Object.values(row ?? {})[0]);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
};

/** Facts of one file: tables, version, sizes, writable (a reserved lock taken and released; nothing is written). */
export function fileFacts(db: Db, name: DbName, filePath: string): { view: DbFileView; ok: boolean } {
  let ok = true;
  const tables: Record<string, number | null> = {};
  for (const t of DB_TABLES[name]) {
    if (t === 'legacy_import' || t === 'settings' || t === 'diag_state') continue;
    try {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n?: number | bigint } | undefined;
      tables[t] = row?.n === undefined ? null : Number(row.n);
    } catch { tables[t] = null; ok = false; }
  }
  const version = schemaVersionOf(db, name);
  if (version === null) ok = false;
  const pc = pragmaOf(db, 'page_count');
  const ps = pragmaOf(db, 'page_size');
  let writable: boolean | null = null;
  try {
    if (!(db as { isTransaction?: boolean }).isTransaction) {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      writable = true;
    }
  } catch { writable = false; }
  const memory = typeof filePath !== 'string' || !filePath || filePath === ':memory:';
  const size = (suffix: string): number | null => {
    if (memory) return null;
    try { return fs.statSync(filePath + suffix).size; } catch { return suffix ? 0 : null; }
  };
  return {
    ok,
    view: {
      name, file: memory ? ':memory:' : path.basename(filePath), schema_version: version,
      size_bytes: pc !== null && ps !== null ? pc * ps : null, file_bytes: size(''), wal_bytes: size('-wal'), writable, tables,
    },
  };
}

const sumOrNull = (xs: Array<number | null>): number | null => (xs.every(x => x === null) ? null : xs.reduce<number>((a, x) => a + (x ?? 0), 0));

function storageView(deps: Deps): StorageView {
  const s = storageStatusOf(deps);
  if (!s) return { state: 'unknown', legacy: null, split: null, error: null, warnings: [] };
  return {
    state: s.state,
    legacy: s.legacy ? { kept_as: safe(s.legacy.kept_as, 200), bytes: s.legacy.bytes, migrated_at: isoOrNull(s.legacy.migrated_at) } : null,
    split: s.split ? { tables: { ...s.split.tables }, ms: s.split.ms, resumed: s.split.resumed, from_version: s.split.from_version } : null,
    error: s.error ? { code: s.error.code, message: s.error.message, ...(s.error.table ? { table: s.error.table } : {}) } : null,
    warnings: [...s.warnings],
  };
}

function dbFacts(deps: Deps, nowMs: number): DiagnoseReport['db'] {
  const dbs = dbsOf(deps);
  const paths = deps.config.dbPaths ?? { config: deps.config.dbPath, history: deps.config.dbPath, audit: deps.config.dbPath, diag: deps.config.dbPath };
  const files: DbFileView[] = [];
  let ok = true;
  const seen = new Set<Db>();
  for (const n of DB_NAMES) {
    const f = fileFacts(dbs[n], n, seen.has(dbs[n]) ? ':memory:' : paths[n]);
    // one connection for every file (tests): its sizes are counted once
    if (seen.has(dbs[n])) { f.view.size_bytes = null; f.view.file_bytes = null; f.view.wal_bytes = null; }
    seen.add(dbs[n]);
    files.push(f.view);
    if (!f.ok) ok = false;
  }
  const tables: Record<string, number | null> = {};
  for (const f of files) Object.assign(tables, f.tables);
  const oldest = (db: Db, t: 'audit' | 'rule_runs'): string | null => {
    try {
      const row = db.prepare(`SELECT at FROM ${t} ORDER BY id LIMIT 1`).get() as { at?: unknown } | undefined;
      return isoOrNull(row?.at);
    } catch { return null; }
  };
  const cfg = deps.config;
  return {
    ok,
    writable: files.some(f => f.writable === false) ? false : files.every(f => f.writable === true) ? true : null,
    schema_version: files[0].schema_version,
    size_bytes: sumOrNull(files.map(f => f.size_bytes)),
    file_bytes: sumOrNull(files.map(f => f.file_bytes)),
    wal_bytes: sumOrNull(files.map(f => f.wal_bytes)),
    tables,
    files,
    storage: storageView(deps),
    bounds: {
      retention_days: Number(cfg.retentionDays) || 0, audit_max_rows: Number(cfg.auditMaxRows) || 0, rule_runs_max_rows: Number(cfg.ruleRunsMaxRows) || 0,
      audit_min_keep_hours: Number(cfg.auditMinKeepHours) || 0, audit_hard_max_rows: Number(cfg.auditHardMaxRows) || 0,
    },
    audit_floor_breach: auditFloorBreach(),
    oldest_at: { audit: oldest(dbs.audit, 'audit'), rule_runs: oldest(dbs.history, 'rule_runs') },
    audit_top_subs_last_hour: auditTopSubs(dbs.audit, new Date(nowMs - 3_600_000).toISOString()),
  };
}

const isCode = (v: unknown): v is ErrorCode => typeof v === 'string' && Object.hasOwn(ERROR_STATUS, v);
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);

function credentialOf(deps: Deps, a: Account): AccountView['credential'] {
  try {
    const r = deps.config.mail.resolveCredential(a.username, a.host, a.port);
    return r.status === 'found' || r.status === 'missing' || r.status === 'unreadable' ? r.status : 'error';
  } catch { return 'error'; }
}

function rulesOf(deps: Deps, id: string): Rule[] {
  try { return deps.rules.list(id); } catch { return []; }
}

function finding(level: FindingLevel, code: string, message: string, fix: string, account?: string): Finding {
  return account === undefined ? { level, code, message, fix } : { level, code, message, fix, account };
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const VERSION_RE = /^[0-9A-Za-z.+_-]{1,40}$/;
function safeBuild(env: NodeJS.ProcessEnv): { version: string; git_sha: string | null; build_date: string | null } {
  try {
    const b = buildInfo(env);
    return {
      version: VERSION_RE.test(b.version) ? b.version : 'unknown',
      git_sha: b.git_sha && SHA_RE.test(b.git_sha) ? b.git_sha : null,
      build_date: isoOrNull(b.build_date),
    };
  } catch { return { version: 'unknown', git_sha: null, build_date: null }; }
}

/** Consecutive failed attempts of one webhook from which diagnose reports it as failing. */
export const WEBHOOK_FAILING_AFTER = 5;
const WEBHOOK_STATES = ['active', 'disabled', 'blocked_host', 'no_secret', 'engine_off'] as const;

function webhookFacts(deps: Deps, visible: Account[], nowMs: number, findings: Finding[]): DiagnoseReport['webhooks'] {
  const cfg = deps.config;
  const wcfg = cfg.webhooks;
  let rt: ReturnType<typeof webhooksOf> | null;
  try { rt = webhooksOf(deps); } catch { rt = null; }
  let running: boolean;
  try { running = rt?.watcher?.state().running === true; } catch { running = false; }
  const allowed = Array.isArray(wcfg?.allowedHosts) ? wcfg.allowedHosts.length : 0;
  const accounts: WebhookAccountView[] = [];
  let total = 0;
  let enabledTotal = 0;
  // enabled webhooks per secret digest (in memory only; never logged or returned) for the shared-secret finding
  const bySecret = new Map<string, number>();
  for (const a of visible) {
    let hooks: Webhook[];
    try { hooks = rt?.store.list(a.id) ?? []; } catch { hooks = []; }
    if (!hooks.length) continue;
    total += hooks.length;
    const byState: Record<string, number> = Object.fromEntries(WEBHOOK_STATES.map(s => [s, 0]));
    const hosts = new Set<string>();
    const failing: WebhookAccountView['failing'] = [];
    for (const w of hooks) {
      let state: string;
      try { state = wcfg ? webhookState(w, wcfg) : 'disabled'; } catch { state = 'disabled'; }
      if (state in byState) byState[state]++;
      if (w.enabled) {
        enabledTotal++;
        try {
          const sec = wcfg?.resolveSecret(w.account_id, w.name);
          if (sec?.status === 'found') {
            const digest = crypto.createHash('sha256').update(sec.secret).digest('hex');
            bySecret.set(digest, (bySecret.get(digest) ?? 0) + 1);
          }
        } catch { /* no digest */ }
      }
      const host = hostOfUrl(w.url);
      if (host) hosts.add(hostToken(host));
      const n = Number(w.consecutive_failures) || 0;
      if (n >= WEBHOOK_FAILING_AFTER) failing.push({ webhook: Number(w.id), consecutive_failures: n, last_error: WEBHOOK_ERROR_SET.has(String(w.last_error)) ? String(w.last_error) : null });
    }
    let deliveries: Record<string, number> = { pending: 0, delivered: 0, failed: 0, held: 0 };
    let oldestAge: number | null = null;
    let dropped: WebhookAccountView['dropped'] = [];
    try {
      const c = rt!.store.counts(a.id);
      deliveries = { ...c.by_status };
      const at = isoOrNull(c.oldest_pending_at);
      oldestAge = at ? Math.max(0, Math.round((nowMs - Date.parse(at)) / 1000)) : null;
      dropped = (Array.isArray(c.dropped) ? c.dropped : []).map(d => ({
        webhook: Number(d.webhook), backlog_overflow: Number(d.backlog_overflow) || 0, expired_held: Number(d.expired_held) || 0, last_at: isoOrNull(d.last_at),
      }));
    } catch { /* counts stay 0 */ }
    accounts.push({ account: a.id, by_state: byState, hosts: [...hosts].sort(), deliveries, oldest_pending_age_sec: oldestAge, failing, dropped });
    const overflow = dropped.filter(d => d.backlog_overflow > 0);
    if (overflow.length) {
      const named = overflow.map(d => `webhook ${d.webhook}: ${d.backlog_overflow} dropped`).join(', ');
      findings.push(finding('warn', 'webhook_backlog_overflow', `Undelivered webhook events were dropped because a webhook's backlog reached MAILMANAGER_WEBHOOK_MAX_BACKLOG (${named}; deliveries failed with backlog_overflow, still in the history).`, 'Fix the receiver (see webhook_failing / last_error), then retry the dropped deliveries if they still matter (webhook-deliveries --status failed); raise MAILMANAGER_WEBHOOK_MAX_BACKLOG only if the receiver is slow rather than down (docs/WEBHOOKS.md).', a.id));
    }
    const expired = dropped.filter(d => d.expired_held > 0);
    if (expired.length) {
      const named = expired.map(d => `webhook ${d.webhook}: ${d.expired_held} expired`).join(', ');
      findings.push(finding('warn', 'webhook_held_expired', `Held webhook deliveries expired because their webhook stayed disabled, blocked or without a secret past MAILMANAGER_RETENTION_DAYS (${named}; failed with expired_held).`, 'Re-enable the webhook or fix its host / secret; retry the expired deliveries if they still matter, or delete the webhook (docs/WEBHOOKS.md).', a.id));
    }
    if (byState.blocked_host) findings.push(finding('warn', 'webhook_blocked_host', 'A webhook points to a host that is not in MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: nothing is sent to it and its deliveries are held.', 'Add the host (host, host:port or http://host:port) to MAILMANAGER_WEBHOOK_ALLOWED_HOSTS, or change the webhook URL (docs/WEBHOOKS.md).', a.id));
    if (byState.no_secret) findings.push(finding('warn', 'webhook_no_secret', 'An enabled webhook has no signing secret in MAILMANAGER_WEBHOOK_SECRETS: nothing is sent and its deliveries are held.', 'Add an "<account>/<webhook name>" or "*" entry (at least 32 characters) to MAILMANAGER_WEBHOOK_SECRETS (docs/WEBHOOKS.md).', a.id));
    if (failing.length) findings.push(finding('warn', 'webhook_failing', `A webhook failed its last ${WEBHOOK_FAILING_AFTER} or more attempts in a row (see webhooks.accounts[].failing).`, 'Check the receiver (status code / last_error), then use "Send test" and retry the failed deliveries (docs/WEBHOOKS.md).', a.id));
  }
  if ([...bySecret.values()].some(n => n > 1)) findings.push(finding('info', 'webhook_shared_secret', 'Two or more enabled webhooks sign with the same secret (for example the "*" default): a receiver of one could replay its events to another that shares the secret.', 'Give each webhook its own "<account>/<webhook name>" entry in MAILMANAGER_WEBHOOK_SECRETS; receivers should also check the signed "destination" and "webhook" fields (docs/WEBHOOKS.md).'));
  bySecret.clear();
  if (!wcfg?.enabled && enabledTotal > 0) findings.push(finding('warn', 'webhooks_engine_off', 'Enabled webhooks exist but MAILMANAGER_WEBHOOKS_ENABLED is false: no arrival is detected and nothing is sent.', 'Set MAILMANAGER_WEBHOOKS_ENABLED=true (docs/WEBHOOKS.md).'));
  if (total > 0 && allowed === 0) findings.push(finding('warn', 'webhook_allow_list_empty', 'Webhooks exist but MAILMANAGER_WEBHOOK_ALLOWED_HOSTS is empty: no webhook can be delivered.', 'Set MAILMANAGER_WEBHOOK_ALLOWED_HOSTS to the receiver hosts (docs/WEBHOOKS.md).'));
  return { enabled: wcfg?.enabled === true, watcher_running: running, allowed_hosts: allowed, accounts };
}

const WEBHOOK_ERROR_SET = new Set<string>(WEBHOOK_ERROR_CODES);

export interface ReportOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

/**
 * Builds the report. `principal` narrows the account list to the accounts the caller may see (an admin API key
 * restricted to some accounts sees only those).
 */
export function buildDiagnoseReport(deps: Deps, principal: Principal | null, opts: ReportOptions = {}): DiagnoseReport {
  const env = opts.env ?? process.env;
  const cfg = deps.config;
  const findings: Finding[] = [];

  // ---- config
  const errors = Array.isArray(cfg.errors) ? cfg.errors : [];
  const warnings = Array.isArray(cfg.warnings) ? cfg.warnings : [];
  const mcpErrors = Array.isArray(cfg.mcpErrors) ? cfg.mcpErrors : [];
  const uiErrors = Array.isArray(cfg.uiErrors) ? cfg.uiErrors : [];
  if (errors.length) findings.push(finding('error', 'config_errors', 'The configuration has errors; /api and /mcp answer 503 until they are fixed.', 'Read the startup line "configuration problems" in the container log and correct the variables listed in config.variables_in_errors.'));
  if (warnings.length) findings.push(finding('info', 'config_warnings', 'The configuration has warnings.', 'Check the variables listed in config.variables_in_warnings.'));
  if (cfg.mcp?.enabled && mcpErrors.length) findings.push(finding('error', 'mcp_config_errors', 'MCP is enabled but its configuration has errors; /mcp answers 503.', 'Correct the variables listed in config.variables_in_mcp_errors, or set MAILMANAGER_MCP_ENABLED=false.'));
  if (cfg.ui?.enabled && uiErrors.length) findings.push(finding('error', 'ui_config_errors', 'The web UI is enabled but its configuration has errors (for example no MAILMANAGER_UI_PROXY_SECRET); /ui answers 503.', 'Correct the variables listed in config.variables_in_ui_errors (docs/UI.md), or set MAILMANAGER_UI_ENABLED=false.'));
  if (cfg.ui?.enabled && !cfg.api?.publicUrl) findings.push(finding('warn', 'ui_no_public_url', 'The web UI is enabled but MAILMANAGER_PUBLIC_URL is not set: the browser Origin cannot be checked, so every change made in the UI is refused.', 'Set MAILMANAGER_PUBLIC_URL to the address the UI is opened at (docs/UI.md).'));

  const auth = cfg.auth;
  const apiKeys = Array.isArray(auth?.apiKeys) ? auth.apiKeys.length : 0;
  if (!auth?.oidcConfigured && apiKeys === 0) findings.push(finding('error', 'no_login_path', 'Neither OIDC nor any API key is configured: nobody can authenticate.', 'Set MAILMANAGER_OIDC_ISSUER / MAILMANAGER_OIDC_JWKS_URL / MAILMANAGER_OIDC_AUDIENCE, or add a key to MAILMANAGER_API_KEYS.'));
  if (auth?.oidcConfigured && !auth.groupAdmin && !apiKeys) findings.push(finding('warn', 'no_admin_path', 'No admin group is set and there are no API keys: no caller can reach role admin.', 'Set MAILMANAGER_GROUP_ADMIN, or add an admin API key to MAILMANAGER_API_KEYS.'));

  // ---- db
  const nowMs = (opts.now ?? new Date()).getTime();
  const db = dbFacts(deps, nowMs);
  if (db.writable === false) findings.push(finding('error', 'db_not_writable', `A database file cannot be written (${db.files.filter(f => f.writable === false).map(f => f.name).join(', ')}): account, rule and audit changes will fail.`, 'Check that the data volume (the directory of MAILMANAGER_DB_PATH, or the MAILMANAGER_*_DB_PATH files) is mounted read-write and owned by the container user.'));
  if (!db.ok) findings.push(finding('error', 'db_unreadable', 'Some database tables could not be read.', 'Check the container log (channel db) for the failing migration or file problem.'));
  if (db.storage.state === 'error' && db.storage.error) findings.push(finding('error', 'storage_split_failed', `The single-file database could not be moved to the four-file layout (${db.storage.error.code}${db.storage.error.table ? `, table ${db.storage.error.table}` : ''}): ${db.storage.error.message} The service runs on empty in-memory databases and /api answers 503; the legacy file is unchanged.`, 'Read the startup lines of channel db; fix the cause (free space, file permissions) and restart. docs/UPGRADING.md "Storage" lists every code and the way back.'));
  if (db.storage.warnings.includes('legacy_not_renamed')) findings.push(finding('warn', 'storage_legacy_not_renamed', 'The legacy database was copied and verified but could not be renamed; the rename is retried at the next start.', 'Check that the data directory is writable by the container user.'));
  if (db.storage.legacy && db.storage.legacy.bytes !== null) findings.push(finding('info', 'storage_legacy_kept', `The single-file database of an earlier release is kept as ${db.storage.legacy.kept_as} (${db.storage.legacy.bytes} bytes) since the move to the four-file layout${db.storage.legacy.migrated_at ? ` on ${db.storage.legacy.migrated_at}` : ''}.`, 'Delete it from the data volume once you are satisfied with the upgrade; it is the way back to the earlier release (docs/UPGRADING.md).'));
  const youngerThan = (at: string | null, hours: number): boolean => !!at && nowMs - Date.parse(at) < hours * 3_600_000;
  if (db.audit_floor_breach) {
    const b = db.audit_floor_breach;
    findings.push(finding('error', 'db_audit_floor_breached', `Audit rows younger than the keep floor were dropped (${b.rows} rows, ids ${b.from_id}-${b.to_id}, latest ${b.at}): the audit table reached MAILMANAGER_AUDIT_HARD_MAX_ROWS. The \`audit\` log channel is the record.`, 'Read those events in the shipped container logs (channel audit); find the caller in audit_top_subs_last_hour; raise MAILMANAGER_AUDIT_HARD_MAX_ROWS if the volume is legitimate (docs/SCOPE.md §9).'));
  }
  // audit: with a floor, the cap can no longer cut fresh rows — the warning fires when the FLOOR is what holds rows
  // above the cap (high request volume); without one, when the cap cuts into the last 24 hours
  {
    const rows = db.tables.audit;
    const cap = db.bounds.audit_max_rows;
    const floor = db.bounds.audit_min_keep_hours;
    if (cap > 0 && rows !== null && rows !== undefined) {
      const top = db.audit_top_subs_last_hour.map(x => `${x.actor_sub} (${x.rows} rows, ${x.events} events)`).join(', ') || 'none';
      if (floor > 0 && rows > cap && youngerThan(db.oldest_at.audit, floor)) {
        findings.push(finding('warn', 'db_cap_audit', `The audit table holds ${rows} rows, over its cap of ${cap}: the ${floor}-hour floor (MAILMANAGER_AUDIT_MIN_KEEP_HOURS) is keeping them, so request volume is high. Top callers by sub in the last hour: ${top}.`, 'Look at those callers in the `audit` log channel (the full record). If the volume is expected, raise MAILMANAGER_AUDIT_MAX_ROWS; the floor keeps the file growing while it lasts (docs/SCOPE.md §9).'));
      } else if (floor === 0 && rows >= cap && youngerThan(db.oldest_at.audit, 24)) {
        findings.push(finding('warn', 'db_cap_audit', `The audit table is at its row cap and its oldest row is less than 24 hours old: the cap is cutting into fresh history. Top callers by sub in the last hour: ${top}.`, 'Raise MAILMANAGER_AUDIT_MAX_ROWS or set MAILMANAGER_AUDIT_MIN_KEEP_HOURS; the `audit` log channel keeps every event (docs/SCOPE.md §9).'));
      }
    }
  }
  {
    const rows = db.tables.rule_runs;
    const cap = db.bounds.rule_runs_max_rows;
    if (cap > 0 && rows !== null && rows !== undefined && rows >= cap && youngerThan(db.oldest_at.rule_runs, 24)) {
      findings.push(finding('warn', 'db_cap_rule_runs', 'The rule_runs table is at its row cap and its oldest row is less than 24 hours old: the cap is cutting into fresh history.', 'Raise MAILMANAGER_RULE_RUNS_MAX_ROWS (each row is a few hundred bytes; docs/SCOPE.md §9).'));
    }
  }

  // ---- accounts
  const conn = (() => { try { return deps.mail.connectionStates(); } catch { return {}; } })();
  const engineState = (() => { try { return deps.engine?.state() ?? null; } catch { return null; } })();
  let all: Account[] = [];
  try { all = deps.accounts.list(); } catch { /* reported as empty */ }
  const visible = principal?.accounts ? all.filter(a => principal.accounts!.includes(a.id)) : all;

  const accounts: AccountView[] = visible.map(a => {
    const rules = rulesOf(deps, a.id);
    const enabledRules = rules.filter(r => r.enabled);
    const liveWithActions = enabledRules.filter(r => r.mode === 'live' && Array.isArray(r.actions) && r.actions.length > 0);
    const credential = credentialOf(deps, a);
    const c = conn[a.id];
    const e = engineState?.accounts?.[a.id];
    const view: AccountView = {
      id: a.id,
      enabled: a.enabled === true,
      allow_writes: a.allow_writes === true,
      host: hostToken(a.host),
      port: Number(a.port) || 0,
      tls: a.tls === 'implicit' || a.tls === 'starttls' ? a.tls : 'unknown',
      tls_verify: a.tls_verify !== false,
      credential,
      connected: c?.connected === true,
      last_used_at: isoOrNull(c?.last_used_at),
      last_ok_at: isoOrNull(a.last_ok_at),
      last_error: isCode(a.last_error) ? a.last_error : null,
      last_error_at: isoOrNull(a.last_error_at),
      poll_interval_sec: Number(a.poll_interval_sec) || 0,
      rules: { total: rules.length, enabled: enabledRules.length, live: liveWithActions.length },
      engine: e ? { last_poll_at: isoOrNull(e.last_poll_at), last_code: isCode(e.last_code) ? e.last_code : null } : null,
    };

    if (view.enabled && credential === 'missing') findings.push(finding('error', 'account_no_credential', 'No entry in MAILMANAGER_IMAP_CREDENTIALS matches this account\'s user and host (and port).', 'Add a "user@host" (or "user@host:port") entry for the account to MAILMANAGER_IMAP_CREDENTIALS; editing host or user needs a new entry.', a.id));
    if (view.enabled && credential === 'unreadable') findings.push(finding('error', 'account_credential_unreadable', 'The credential entry for this account names a file that cannot be read.', 'Check that the secret file exists in the container and is readable by the container user.', a.id));
    if (view.enabled && view.last_error && (!view.last_ok_at || (view.last_error_at ?? '') >= view.last_ok_at)) findings.push(finding('warn', 'account_last_error', 'The last mailbox operation of this account failed (see last_error).', 'Run "mailmanager accounts test <id>" to see which stage fails.', a.id));
    if (!view.tls_verify) findings.push(cfg.mail?.allowInsecureTls
      ? finding('warn', 'account_tls_verify_off', 'TLS certificate checks are off for this account.', 'Install the server\'s CA and set tls_verify back to true.', a.id)
      : finding('error', 'account_tls_verify_refused', 'TLS certificate checks are off for this account but MAILMANAGER_ALLOW_INSECURE_TLS is not true, so connections are refused.', 'Set tls_verify to true (preferred), or MAILMANAGER_ALLOW_INSECURE_TLS=true.', a.id));
    if (liveWithActions.length && !cfg.mail?.writesEnabled) findings.push(finding('warn', 'writes_off_live_rule', 'A live rule with actions exists but MAILMANAGER_WRITES_ENABLED is false: its actions are recorded as skipped_writes_off.', 'Set MAILMANAGER_WRITES_ENABLED=true, or set the rule to mode dry_run.', a.id));
    else if (liveWithActions.length && !view.allow_writes) findings.push(finding('warn', 'account_writes_off_live_rule', 'A live rule with actions exists but the account has allow_writes false: its actions are recorded as skipped_writes_off.', 'Set allow_writes on the account, or set the rule to mode dry_run.', a.id));
    if (enabledRules.length && !view.enabled) findings.push(finding('info', 'rules_on_disabled_account', 'The account is disabled; its enabled rules do not run.', 'Enable the account or disable its rules.', a.id));
    if (e?.last_code && isCode(e.last_code)) findings.push(finding('warn', 'rule_poll_failed', 'The last rule-engine poll of this account failed (see engine.last_code).', 'Run "mailmanager accounts test <id>" and check the log with "mailmanager logs --level warn".', a.id));
    return view;
  });

  // ---- rule engine
  let withRules = 0;
  try { withRules = deps.rules.accountsWithEnabledRules().length; } catch { /* stays 0 */ }
  if (!cfg.rules?.enabled && withRules > 0) findings.push(finding('warn', 'rules_engine_off', 'Enabled rules exist but MAILMANAGER_RULES_ENABLED is false: no rule runs.', 'Set MAILMANAGER_RULES_ENABLED=true (rules in mode dry_run only record what they would do).'));
  if (cfg.rules?.enabled && engineState && !engineState.running) findings.push(finding('warn', 'rules_engine_not_running', 'The rule engine is enabled but not running.', 'Check the container log (channel rules) for the startup problem.'));

  // ---- webhooks
  const webhooks = webhookFacts(deps, visible, nowMs, findings);

  const order: Record<FindingLevel, number> = { error: 0, warn: 1, info: 2 };
  findings.sort((x, y) => order[x.level] - order[y.level]);

  const mcpGroups: Record<string, boolean> = {};
  for (const [g, gate] of Object.entries(cfg.mcp?.groups ?? {})) if (/^[a-z0-9_-]{1,40}$/.test(g)) mcpGroups[g] = gate?.enabled === true;

  return {
    generated_at: (opts.now ?? new Date()).toISOString(),
    build: { ...safeBuild(env), node: process.version, uptime_sec: Math.round(process.uptime()), platform: `${process.platform}/${process.arch}` },
    config: {
      ok: errors.length === 0,
      errors: errors.length,
      warnings: warnings.length,
      mcp_errors: mcpErrors.length,
      ui_errors: uiErrors.length,
      variables_in_errors: variableNames(errors),
      variables_in_warnings: variableNames(warnings),
      variables_in_mcp_errors: variableNames(mcpErrors),
      variables_in_ui_errors: variableNames(uiErrors),
    },
    env: envRows(env),
    unknown_variables: unknownNames(env),
    switches: {
      writes_enabled: cfg.mail?.writesEnabled === true,
      rules_enabled: cfg.rules?.enabled === true,
      mcp_enabled: cfg.mcp?.enabled === true,
      ui_enabled: cfg.ui?.enabled === true,
      webhooks_enabled: cfg.webhooks?.enabled === true,
      pgp_enabled: cfg.mail?.pgp?.enabled === true,
      allow_insecure_tls: cfg.mail?.allowInsecureTls === true,
      oidc_configured: auth?.oidcConfigured === true,
      api_keys: apiKeys,
      groups_configured: { read: !!auth?.groupRead, write: !!auth?.groupWrite, admin: !!auth?.groupAdmin },
      public_url_set: !!cfg.api?.publicUrl,
      allowed_hosts: Array.isArray(cfg.api?.allowedHosts) ? cfg.api.allowedHosts.length : 0,
      mcp_groups: mcpGroups,
    },
    limits: {
      max_message_bytes: Number(cfg.mail?.maxMessageBytes) || 0,
      text_clip_chars: Number(cfg.mail?.textClipChars) || 0,
      rate_limit_per_min: Number(cfg.api?.rateLimitPerMin) || 0,
      retention_days: Number(cfg.retentionDays) || 0,
      rules_min_poll_sec: Number(cfg.rules?.minPollSec) || 0,
      rules_max_per_poll: Number(cfg.rules?.maxPerPoll) || 0,
    },
    db,
    accounts,
    rule_engine: { enabled: cfg.rules?.enabled === true, running: engineState?.running === true, accounts_with_enabled_rules: withRules },
    webhooks,
    pgp: pgpCounts(deps, accounts.map(a => a.id)),
    log_ring: getLogRing()?.stats() ?? null,
    findings,
  };
}
