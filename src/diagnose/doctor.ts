/**
 * `mailmanager doctor` (docs/DIAGNOSE.md "Offline: doctor"): what is wrong, from the data directory alone — for when
 * the server does not start, crashes in a loop, or its API cannot be reached.
 *
 * It opens every database file READ-ONLY (a file with a live write-ahead log through a normal read-only connection,
 * so it reads next to a running server; a file without one as `immutable`, so nothing — not even a -shm file — is
 * created). It never migrates, never writes, works on a read-only root filesystem and on a chmod 0444 copy.
 *
 * It prints: the files (size, WAL, schema version), the last runs (how the last one ended), the accounts' last
 * known state, the outbox, the error groups, the recent warn+ log lines, and static checks of the configuration —
 * unknown / misspelled variable names, the configuration errors (variable names only), secret files present,
 * readable and parseable (never their content), the extra CA file, the data directory writable with its free space,
 * and the clock against the newest stored time. `--bundle` writes the same paste-safe bundle format as
 * GET /api/v1/diagnose/bundle.
 *
 * Exit codes: 0 no problem found, 1 at least one error finding, 4 no database file could be read (2 = usage, from
 * the CLI).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildInfo } from '../build-info.js';
import { databasePaths, readConfig } from '../config.js';
import { DB_NAMES, DB_SCHEMAS, schemaVersionOf, type Db, type DbName } from '../db.js';
import { unknownServerVars } from '../env-vars.js';
import { auditCounts, BUNDLE_FORMAT, collectKnownValues, createScrubber, schemaVersions, sortFindings, type BundleFinding } from './bundle.js';
import { errorCounts, listErrorGroups } from './error-log.js';
import { queryLogHistory } from './log-store.js';
import { listProcessRuns, HEARTBEAT_MS } from './process-runs.js';
import { variableNames } from './redact.js';
import { envRows } from './report.js';
import { createTokenizer, installKey } from './tokens.js';

export const DOCTOR_EXIT = { ok: 0, problems: 1, unreadable: 4 } as const;

export interface DoctorOptions {
  env: NodeJS.ProcessEnv;
  /** The data directory (default: the directory of MAILMANAGER_DB_PATH, /data). */
  dataDir?: string;
  quickCheck?: boolean;
  now?: number;
}

export interface DoctorFile {
  name: DbName; file: string; present: boolean; opened: 'read-only' | 'immutable' | null; error: string | null;
  bytes: number | null; wal_bytes: number | null; schema_version: number | null; schema_current: number; quick_check: string | null;
}

export interface DoctorReport {
  generated_at: string;
  data_dir: string;
  files: DoctorFile[];
  legacy_file: { present: boolean; bytes: number | null };
  last_runs: Array<{ id: number; state: string; started_at: string; last_seen_at: string; ended_at: string | null; end_reason: string | null; version: string; uptime_s: number }>;
  server_running: boolean | null;
  accounts: Array<{ id: string; enabled: boolean; last_ok_at: string | null; last_error: string | null; last_error_at: string | null }>;
  outbox: { pending: number; held: number; failed: number } | null;
  tombstones: number | null;
  errors: { counts: { open: number; acknowledged: number; resolved: number }; groups: unknown[] } | null;
  logs: unknown[];
  checks: Array<{ check: string; ok: boolean; detail: string }>;
  findings: BundleFinding[];
}

const sizeOf = (p: string): number | null => { try { return fs.statSync(p).size; } catch { return null; } };

/** Opens a database file without writing anything (see the header). */
export function openReadOnly(file: string): { db: Db; mode: 'read-only' | 'immutable' } {
  if (fs.existsSync(`${file}-wal`)) {
    try {
      const db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
      return { db, mode: 'read-only' };
    } catch { /* a read-only directory without -shm: fall back to immutable (the WAL part is then not seen) */ }
  }
  const url = pathToFileURL(path.resolve(file));
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
  return { db, mode: 'immutable' };
}

const all = <T>(db: Db | null, sql: string, ...args: Array<string | number>): T[] => {
  if (!db) return [];
  try { return db.prepare(sql).all(...args) as T[]; } catch { return []; }
};

/** Variables whose value (inline or in its file) is JSON. */
const JSON_VARS = new Set(['MAILMANAGER_API_KEYS', 'MAILMANAGER_IMAP_CREDENTIALS', 'MAILMANAGER_PGP_KEYS', 'MAILMANAGER_WEBHOOK_SECRETS', 'MAILMANAGER_MCP_GROUPS']);

function secretChecks(env: NodeJS.ProcessEnv, out: DoctorReport['checks']): void {
  const secretsDir = (env.SECRETS_DIR ?? '').trim() || '/run/secrets';
  for (const r of envRows(env)) {
    if (!r.secret) continue;
    let file: string | null = null;
    if (r.state === 'set') { const v = (env[r.name] ?? '').trim(); if (v.startsWith('/')) file = v; }
    else if (r.source === 'secrets_dir') file = [r.name, r.name.toLowerCase()].map(n => path.join(secretsDir, n)).find(f => fs.existsSync(f)) ?? null;
    let text: string | null = null;
    if (file) {
      try { text = fs.readFileSync(file, 'utf8'); } catch {
        out.push({ check: `secret ${r.name}`, ok: false, detail: 'its file is missing or not readable by this user' });
        continue;
      }
      if (!text.trim()) { out.push({ check: `secret ${r.name}`, ok: false, detail: 'its file is empty' }); continue; }
    } else if (r.state === 'set') text = env[r.name] ?? '';
    if (text === null) continue;
    if (JSON_VARS.has(r.name)) {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch {
        out.push({ check: `secret ${r.name}`, ok: false, detail: `${file ? 'its file' : 'the value'} is not valid JSON` });
        continue;
      }
      // files named inside (credential values, key files): present and readable, counted
      const inner: string[] = [];
      const walk = (v: unknown): void => { if (typeof v === 'string' && v.startsWith('/')) inner.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
      walk(parsed);
      const bad = inner.filter(f => { try { fs.accessSync(f, fs.constants.R_OK); return false; } catch { return true; } }).length;
      out.push({ check: `secret ${r.name}`, ok: bad === 0, detail: `${file ? 'file readable, ' : ''}valid JSON${inner.length ? `; ${inner.length - bad} of ${inner.length} referenced file(s) readable` : ''}` });
    } else {
      out.push({ check: `secret ${r.name}`, ok: true, detail: file ? 'file present and readable' : 'set inline' });
    }
  }
}

export function runDoctor(o: DoctorOptions): { report: DoctorReport; exit: number; dbs: Partial<Record<DbName, Db>>; close(): void } {
  const env = o.env;
  const nowMs = o.now ?? Date.now();
  const errors: string[] = [];
  const legacy = o.dataDir ? path.join(o.dataDir, 'mailmanager.db') : ((env.MAILMANAGER_DB_PATH ?? '').trim() || '/data/mailmanager.db');
  const explicit = { config: env.MAILMANAGER_CONFIG_DB_PATH, history: env.MAILMANAGER_HISTORY_DB_PATH, audit: env.MAILMANAGER_AUDIT_DB_PATH, diag: env.MAILMANAGER_DIAG_DB_PATH };
  const paths = databasePaths(legacy, o.dataDir ? { config: undefined, history: undefined, audit: undefined, diag: undefined } : explicit, errors);
  const dataDir = path.dirname(legacy);
  const dbs: Partial<Record<DbName, Db>> = {};
  const files: DoctorFile[] = [];
  for (const name of DB_NAMES) {
    const file = paths[name];
    const f: DoctorFile = { name, file: path.basename(file), present: fs.existsSync(file), opened: null, error: null, bytes: sizeOf(file), wal_bytes: sizeOf(`${file}-wal`), schema_version: null, schema_current: DB_SCHEMAS[name].version, quick_check: null };
    if (f.present) {
      try {
        const { db, mode } = openReadOnly(file);
        dbs[name] = db; f.opened = mode;
        f.schema_version = schemaVersionOf(db, name);
        if (o.quickCheck) {
          try { const r = db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown>; f.quick_check = String(Object.values(r ?? {})[0] ?? '') === 'ok' ? 'ok' : 'problems found'; } catch { f.quick_check = 'could not run'; }
        }
      } catch (e) { f.error = e instanceof Error ? (e as { code?: string }).code ?? e.name : 'error'; }
    }
    files.push(f);
  }
  const close = (): void => { for (const d of Object.values(dbs)) { try { d?.close(); } catch { /* closed */ } } };
  const findings: BundleFinding[] = [];
  const add = (level: 'error' | 'warn' | 'info', code: string, message: string, fix: string, account?: string): void => { findings.push({ level, code, message, fix, source: 'doctor', ...(account ? { account } : {}) }); };

  const legacyFile = { present: fs.existsSync(legacy), bytes: sizeOf(legacy) };
  if (!files.some(f => f.opened)) {
    if (legacyFile.present) add('info', 'legacy_layout', 'Only the single-file database of an earlier release is here; the server moves it to the four-file layout at its next start.', 'Start the server once (docs/UPGRADING.md "Storage").');
    else add('error', 'no_database', `No database file could be read in ${path.basename(dataDir) || dataDir}.`, 'Check --data-dir (or MAILMANAGER_DB_PATH): it must be the data volume of the server.');
  }
  for (const f of files) {
    if (f.error) add('error', 'db_unreadable', `${f.file} cannot be opened (${f.error}).`, 'Check the file permissions; if it is damaged, restore a backup (docs/UPGRADING.md "Backups").');
    if (f.schema_version !== null && f.schema_version > f.schema_current) add('error', 'db_newer', `${f.file} has schema ${f.schema_version}, newer than this build (${f.schema_current}).`, 'Run the matching or a newer release, or restore the backup taken before the upgrade.');
    if (f.quick_check === 'problems found') add('error', 'db_damaged', `${f.file} fails PRAGMA quick_check.`, 'Restore the newest backup of that file (diag.db alone may simply be deleted: it is recreated empty).');
  }

  // ---- last runs (restart markers)
  const runs = (() => { try { return dbs.diag ? listProcessRuns(dbs.diag, 5) : []; } catch { return []; } })();
  let running: boolean | null = null;
  if (runs.length) {
    const last = runs[0];
    const beatAge = nowMs - Date.parse(last.last_seen_at);
    running = last.state === 'running' && beatAge < 3 * HEARTBEAT_MS;
    if (last.state === 'running' && !running) add('error', 'last_run_unclean', `The last run (started ${last.started_at}, version ${last.version}) stopped without a clean shutdown; its last heartbeat was ${last.last_seen_at}.`, 'Read the log lines before that time below (and the container log: OOM kill, crash); the error groups often name the cause.');
    else if (last.state === 'crashed') add('error', 'last_run_crashed', `The last run crashed (${last.end_reason ?? 'unknown'}) at ${last.ended_at ?? last.last_seen_at}.`, 'See the error group "process crashing" and the log lines before it.');
  }
  const unclean = runs.filter(r => r.state !== 'stopped' && r.state !== 'running').length;
  if (unclean >= 3) add('error', 'restart_loop', `${unclean} of the last ${runs.length} runs did not stop cleanly: a restart loop.`, 'Fix the cause named by the newest error groups; the container restarts it each time.');

  // ---- accounts, outbox, tombstones (config.db)
  const accounts = all<{ id: string; enabled: number; last_ok_at: string | null; last_error: string | null; last_error_at: string | null }>(dbs.config ?? null, 'SELECT id, enabled, last_ok_at, last_error, last_error_at FROM accounts ORDER BY id')
    .map(a => ({ id: a.id, enabled: a.enabled === 1, last_ok_at: a.last_ok_at, last_error: a.last_error, last_error_at: a.last_error_at }));
  for (const a of accounts) if (a.enabled && a.last_error && (!a.last_ok_at || (a.last_error_at ?? '') > a.last_ok_at)) add('warn', 'account_failing', `Account ${a.id}: the last mailbox call failed with ${a.last_error} (${a.last_error_at ?? '?'}).`, 'When the server runs: GET /api/v1/diagnose/network and POST /api/v1/diagnose/accounts/<id>/test.', a.id);
  let outbox: DoctorReport['outbox'] = null;
  if (dbs.config) {
    const by = Object.fromEntries(all<{ status: string; n: number }>(dbs.config, "SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('pending', 'held', 'failed') GROUP BY status").map(r => [r.status, Number(r.n)]));
    outbox = { pending: by.pending ?? 0, held: by.held ?? 0, failed: by.failed ?? 0 };
  }
  const tomb = dbs.config ? Number((all<{ n: number }>(dbs.config, 'SELECT COUNT(*) AS n FROM account_tombstones')[0]?.n) ?? 0) : null;
  if (tomb) add('info', 'tombstones_pending', `${tomb} deleted account(s) still have rows in history.db / diag.db; the server removes them in the background.`, 'Nothing to do unless it stays; then check that every file is writable.');

  // ---- errors and recent logs (diag.db)
  let errs: DoctorReport['errors'] = null;
  let logs: unknown[] = [];
  if (dbs.diag) {
    try { errs = { counts: errorCounts(dbs.diag, null), groups: listErrorGroups(dbs.diag, { limit: 20 }, null).groups }; } catch { errs = null; }
    try { logs = queryLogHistory(dbs.diag, { level: 'warn', limit: 50 }).lines; } catch { logs = []; }
    if ((errs?.counts.open ?? 0) > 0) add('warn', 'open_errors', `${errs!.counts.open} open error group(s).`, 'See the error groups below (mailmanager errors list when the server runs).');
  }

  // ---- static checks
  const checks: DoctorReport['checks'] = [];
  const unknown = (() => { try { return unknownServerVars(env); } catch { return []; } })();
  checks.push({ check: 'variable names', ok: unknown.length === 0, detail: unknown.length ? `unknown: ${unknown.join(', ')} (a misspelling? an unknown MAILMANAGER_* variable stops the server)` : 'all known' });
  for (const u of unknown) add('error', 'unknown_variable', `${u} is not a MailManager variable: the server refuses to start with it.`, 'Fix the spelling or remove it (docs/CONFIG.md lists every variable).');
  try {
    const cfg = readConfig(env);
    const names = variableNames(cfg.errors ?? []);
    checks.push({ check: 'configuration', ok: !(cfg.errors ?? []).length, detail: (cfg.errors ?? []).length ? `${cfg.errors.length} error(s) in: ${names.join(', ') || '(see the startup line)'}` : 'no errors' });
    if ((cfg.errors ?? []).length) add('error', 'config_errors', `The configuration has ${cfg.errors.length} error(s) (variables: ${names.join(', ') || '-'}); /api answers 503.`, 'Correct those variables; the server prints each problem in its startup line "configuration problems".');
  } catch { checks.push({ check: 'configuration', ok: false, detail: 'could not be read' }); }
  secretChecks(env, checks);
  for (const c of checks) if (c.check.startsWith('secret ') && !c.ok) add('error', 'secret_unreadable', `${c.check.slice(7)}: ${c.detail}.`, 'Check the secret mount (path, owner, mode) — the server reads it as the container user.');
  const ca = (env.NODE_EXTRA_CA_CERTS ?? '').trim();
  if (ca) {
    let ok = false; let detail = 'not readable';
    try { const t = fs.readFileSync(ca, 'utf8'); ok = /-----BEGIN CERTIFICATE-----/.test(t); detail = ok ? `readable, ${(t.match(/BEGIN CERTIFICATE/g) ?? []).length} certificate(s)` : 'readable but holds no PEM certificate'; } catch { /* not readable */ }
    checks.push({ check: 'NODE_EXTRA_CA_CERTS', ok, detail });
    if (!ok) add('error', 'ca_file', `NODE_EXTRA_CA_CERTS: ${detail}.`, 'Mount the CA bundle (PEM) at that path; without it TLS to an internal server fails.');
  }
  let writable: boolean;
  try { fs.accessSync(dataDir, fs.constants.W_OK); writable = true; } catch { writable = false; }
  let free: number | null;
  try { const s = fs.statfsSync(dataDir); free = Number(s.bavail) * Number(s.bsize); } catch { free = null; }
  checks.push({ check: 'data directory', ok: writable && (free === null || free > 64 * 1_048_576), detail: `${writable ? 'writable' : 'NOT writable by this user'}${free !== null ? `, ${Math.round(free / 1_048_576)} MiB free` : ''}` });
  if (!writable) add('warn', 'data_dir_not_writable', 'The data directory is not writable by this user (fine for doctor; the server needs it writable).', 'Run doctor as the container user, or check the volume mount (read-write, owned by the container user).');
  if (free !== null && free <= 64 * 1_048_576) add('error', 'disk_full', `Only ${Math.round(free / 1_048_576)} MiB free in the data directory.`, 'Free space on the volume: the databases need room to write and to vacuum.');
  const newest = [
    ...all<{ at: string }>(dbs.diag ?? null, 'SELECT MAX(at) AS at FROM log_lines'),
    ...all<{ at: string }>(dbs.diag ?? null, 'SELECT MAX(last_seen_at) AS at FROM process_runs'),
    ...all<{ at: string }>(dbs.audit ?? null, 'SELECT MAX(at) AS at FROM audit'),
  ].map(r => Date.parse(r.at)).filter(Number.isFinite);
  const ahead = newest.length ? Math.max(...newest) - nowMs : 0;
  const clockOk = ahead < 5 * 60_000 && new Date(nowMs).getUTCFullYear() >= 2024;
  checks.push({ check: 'clock', ok: clockOk, detail: clockOk ? 'consistent with the stored times' : ahead >= 5 * 60_000 ? `stored times are up to ${Math.round(ahead / 60_000)} min in the future: the clock went back` : 'the year is implausible' });
  if (!clockOk) add('error', 'clock', 'The system clock disagrees with the stored times.', 'Fix the host time (NTP); token checks, retention and polling depend on it.');

  const report: DoctorReport = {
    generated_at: new Date(nowMs).toISOString(), data_dir: dataDir, files, legacy_file: legacyFile,
    last_runs: runs.map(r => ({ id: r.id, state: r.state, started_at: r.started_at, last_seen_at: r.last_seen_at, ended_at: r.ended_at, end_reason: r.end_reason, version: r.version, uptime_s: r.uptime_s })),
    server_running: running, accounts, outbox, tombstones: tomb, errors: errs, logs, checks, findings: sortFindings(findings),
  };
  const exit = !files.some(f => f.opened) && !legacyFile.present ? DOCTOR_EXIT.unreadable : findings.some(f => f.level === 'error') ? DOCTOR_EXIT.problems : DOCTOR_EXIT.ok;
  return { report, exit, dbs, close };
}

/** The same bundle format as the server's, from the doctor's view (report and state are the doctor's). */
export function doctorBundle(r: { report: DoctorReport; dbs: Partial<Record<DbName, Db>> }, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const ik = installKey(r.dbs.config ?? null, false);
  const tk = createTokenizer(ik);
  let cfg: ReturnType<typeof readConfig> | null;
  try { cfg = readConfig(env); } catch { cfg = null; }
  const b = buildInfo(env);
  const known = collectKnownValues({
    config: r.dbs.config ?? null, audit: r.dbs.audit ?? null, env,
    authIssuer: cfg?.auth?.oidcConfigured ? cfg.auth.issuer : '', jwksUrl: cfg?.auth?.oidcConfigured ? cfg.auth.jwksUrl : '',
    webhookHosts: (cfg?.webhooks?.allowedHosts ?? []).map(h => h.host), apiKeyNames: (cfg?.auth?.apiKeys ?? []).map(k => k.name), gitSha: b.git_sha,
    extraSecrets: ik.stable ? [ik.key.toString('hex')] : [],
  });
  const nowMs = Date.parse(r.report.generated_at);
  const bundle = {
    format: BUNDLE_FORMAT, generated_at: r.report.generated_at, source: 'doctor', tokens_stable: tk.stable,
    build: { version: b.version, git_sha: b.git_sha, build_date: b.build_date, node: process.version, platform: process.platform },
    config: { variables: envRows(env) },
    findings: r.report.findings,
    // secret files doctor could not read: their values are not on the scrub list (the pattern rules still apply)
    secrets_not_readable_here: known.unreadable ?? [],
    report: null,
    state: { doctor: { server_running: r.report.server_running, accounts: r.report.accounts, outbox: r.report.outbox, tombstones: r.report.tombstones, checks: r.report.checks } },
    storage: { files: r.report.files, legacy_file: r.report.legacy_file },
    network: { note: 'doctor does not test the network; run GET /api/v1/diagnose/network on the server.' },
    errors: r.report.errors,
    logs: { filter: 'warn', since: null, lines: r.report.logs },
    process_runs: r.report.last_runs,
    audit_counts_7d: auditCounts(r.dbs.audit ?? null, new Date(nowMs - 7 * 86_400_000).toISOString()),
    schema_versions: Object.fromEntries(DB_NAMES.map(n => [n, schemaVersions(r.dbs[n] ?? null)])),
  };
  return createScrubber(known, tk).deep(bundle);
}
