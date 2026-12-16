/**
 * The error log (docs/DIAGNOSE.md "Errors"): one row per DISTINCT error in diag.db `error_groups`, with a count,
 * first / last seen, the versions it was seen in, the last request / run id and account, up to
 * ERROR_SAMPLES_PER_GROUP recent samples (`error_samples`), and a state: open → acknowledged / resolved. A resolved
 * group that happens again is reopened (state_by `recurrence`).
 *
 * One group belongs to exactly ONE scope: the unique key is (fingerprint, account_id), with account_id '' for an
 * error of no account (instance level). The same error in two accounts is two groups, so a caller limited to some
 * accounts sees counts, samples and ids of those accounts only, and instance-level groups are for unrestricted
 * admins only (every reader, state change, export and purge below takes the caller's scope).
 *
 * Fingerprint = channel + closed error code + the message template with numbers and long hex runs normalized + the
 * top stack frame of OUR code (file + function, no line number, so it stays the same across builds).
 *
 * Sources: every warn / error log line (a tap on src/log.ts), uncaught exceptions and unhandled rejections
 * (installCrashHooks: recorded with a synchronous write, the crash policy is unchanged), and UI client errors
 * (POST /ui/api/v1/client-errors). A failed rule / webhook poll or delivery logs a warn line, so it is here too.
 *
 * Off the hot path: lines are aggregated in memory per fingerprint and written by a timer (or flush()); a crash
 * writes at once. Bounded: ERROR_GROUPS_MAX_ROWS groups, ERROR_SAMPLES_PER_GROUP samples each, the age prune.
 * A sample is the log line's own fields (already free of private data by the logging rule), cut to 2 KiB.
 */
import crypto from 'node:crypto';
import { capTable, ERROR_GROUPS_MAX_ROWS, ERROR_SAMPLES_PER_GROUP, type Db } from '../db.js';
import type { LogRecord } from '../log.js';
import { ACCOUNT_ID_RE, MailError } from '../types.js';
import { accountOfLine } from './log-store.js';

export const ERROR_STATES = ['open', 'acknowledged', 'resolved'] as const;
export type ErrorState = typeof ERROR_STATES[number];
export const ERROR_SAMPLE_MAX_BYTES = 2048;
export const ERROR_LOG_FLUSH_MS = 1000;
/** Versions remembered per group. */
const MAX_VERSIONS = 10;
/** Distinct fingerprints waiting for the next write; beyond this new ones are dropped and counted. */
const MAX_PENDING = 200;
export const ERROR_LIST_MAX_LIMIT = 500;

const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export interface ErrorInput {
  level: 'warn' | 'error';
  ch: string;
  code: string | null;
  template: string;
  frame: string | null;
  account_id: string | null;
  request_id: string | null;
  run_id: string | null;
  /** Sample fields (allow-listed by the caller). */
  fields: Record<string, unknown>;
  at: string;
}

export interface ErrorGroup {
  id: number;
  fingerprint: string;
  level: string;
  ch: string;
  code: string | null;
  template: string;
  frame: string | null;
  count: number;
  first_seen: string;
  last_seen: string;
  versions: string[];
  last_request_id: string | null;
  last_run_id: string | null;
  account_id: string | null;
  state: ErrorState;
  state_at: string | null;
  state_by: string | null;
}

export interface ErrorSample { at: string; request_id: string | null; run_id: string | null; account_id: string | null; fields: Record<string, unknown> }

export interface ErrorListQuery {
  state?: ErrorState;
  ch?: string;
  account?: string;
  /** Only groups seen at or after this ISO time. */
  since?: string;
  before_id?: number;
  limit?: number;
}

/** Which groups a caller may see: null = all; else only groups of these accounts (each from its creation time on). */
export type ErrorScope = null | { accounts: Array<{ id: string; created_at: string }> };

export interface ErrorLogStats { pending: number; written: number; dropped: number; last_error: string | null }

export interface ErrorLog {
  /** The log tap: warn / error lines become (pending) occurrences. Never throws. */
  push(rec: LogRecord): void;
  /** Records one occurrence; `sync` writes it now (crash hooks). */
  record(input: ErrorInput, sync?: boolean): void;
  flush(): void;
  stop(): void;
  stats(): ErrorLogStats;
}

// ---------------------------------------------------------------- fingerprint

/** Numbers, long hex runs and ids in a template become placeholders (the template is fixed text already). */
export function normalizeTemplate(msg: string): string {
  return String(msg).slice(0, 300)
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The top frame of OUR code in a stack: `<path below src/ or dist/ without extension>:<function>`, e.g.
 * `mail/service:onConnection`. Frames in node_modules and node: internals are skipped; null when none is ours.
 */
export function topFrame(stack: unknown): string | null {
  if (typeof stack !== 'string') return null;
  for (const line of stack.split('\n').slice(1, 40)) {
    const m = /^\s*at (?:(?:async )?([\w$.<>[\] ]+?) \()?(.*?):\d+:\d+\)?\s*$/.exec(line);
    if (!m) continue;
    const file = m[2];
    if (file.includes('node_modules') || file.startsWith('node:')) continue;
    const rel = /(?:^|[\\/])(?:src|dist)[\\/](.+?)\.[cm]?[jt]s$/.exec(file.replace(/^file:\/\//, ''));
    if (!rel) continue;
    const fn = (m[1] ?? '<anonymous>').replace(/^Object\./, '').slice(0, 60);
    return `${rel[1].replace(/\\/g, '/')}:${fn}`;
  }
  return null;
}

export function fingerprintOf(i: Pick<ErrorInput, 'ch' | 'code' | 'template' | 'frame'>): string {
  return crypto.createHash('sha256').update([i.ch, i.code ?? '', normalizeTemplate(i.template), i.frame ?? ''].join('\u0000')).digest('hex').slice(0, 16);
}

const SAMPLE_SKIP = new Set(['t', 'level', 'ch', 'msg']);

function sampleFields(rec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) if (!SAMPLE_SKIP.has(k)) out[k] = v;
  let json = JSON.stringify(out);
  if (Buffer.byteLength(json, 'utf8') <= ERROR_SAMPLE_MAX_BYTES) return out;
  // keep the scalar fields that fit, drop the rest
  const cut: Record<string, unknown> = { fields_cut: true };
  for (const [k, v] of Object.entries(out)) {
    if (v !== null && typeof v === 'object') continue;
    cut[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    json = JSON.stringify(cut);
    if (Buffer.byteLength(json, 'utf8') > ERROR_SAMPLE_MAX_BYTES) { delete cut[k]; break; }
  }
  return cut;
}

/** A warn / error log line as an occurrence. */
export function inputFromLine(rec: LogRecord): ErrorInput | null {
  if (rec.level !== 'warn' && rec.level !== 'error') return null;
  // a line whose occurrence its writer recorded itself (the crash hook, client errors)
  if (rec.error_logged === true) return null;
  return {
    level: rec.level,
    ch: String(rec.ch),
    code: typeof rec.code === 'string' && CODE_RE.test(rec.code) ? rec.code : null,
    template: String(rec.msg).slice(0, 300),
    frame: topFrame(rec.stack),
    account_id: accountOfLine(rec),
    request_id: typeof rec.request_id === 'string' && ID_RE.test(rec.request_id) ? rec.request_id : null,
    run_id: typeof rec.run_id === 'string' && ID_RE.test(rec.run_id) ? rec.run_id : null,
    fields: sampleFields(rec),
    at: String(rec.t),
  };
}

// ---------------------------------------------------------------- the store

interface Pending { input: ErrorInput; count: number; samples: ErrorInput[] }

export function createErrorLog(db: Db, opts: { version: string; flushMs?: number; now?: () => number } = { version: '0.0.0' }): ErrorLog {
  const flushMs = opts.flushMs ?? ERROR_LOG_FLUSH_MS;
  const pending = new Map<string, Pending>();
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let written = 0;
  let dropped = 0;
  let lastError: string | null = null;
  let flushing = false;

  const qGroup = db.prepare('SELECT id, state, versions FROM error_groups WHERE fingerprint = ? AND account_id = ?');
  const insGroup = db.prepare(`INSERT INTO error_groups (fingerprint, level, ch, code, template, frame, count, first_seen, last_seen, versions,
      last_request_id, last_run_id, account_id, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`);
  const updGroup = db.prepare(`UPDATE error_groups SET count = count + ?, last_seen = ?, level = CASE WHEN ? = 'error' THEN 'error' ELSE level END,
      versions = ?, last_request_id = COALESCE(?, last_request_id), last_run_id = COALESCE(?, last_run_id),
      state = CASE WHEN state = 'resolved' THEN 'open' ELSE state END,
      state_at = CASE WHEN state = 'resolved' THEN ? ELSE state_at END,
      state_by = CASE WHEN state = 'resolved' THEN 'recurrence' ELSE state_by END
    WHERE id = ?`);
  const insSample = db.prepare('INSERT INTO error_samples (group_id, account_id, at, request_id, run_id, fields) VALUES (?, ?, ?, ?, ?, ?)');
  const trimSamples = db.prepare(`DELETE FROM error_samples WHERE group_id = ? AND id NOT IN
      (SELECT id FROM error_samples WHERE group_id = ? ORDER BY id DESC LIMIT ${ERROR_SAMPLES_PER_GROUP})`);

  function writeOne(p: Pending): void {
    const i = p.input;
    const fp = fingerprintOf(i);
    const scope = i.account_id ?? '';
    const row = qGroup.get(fp, scope) as { id: number | bigint; state: string; versions: string } | undefined;
    let id: number;
    let created = false;
    if (!row) {
      id = Number(insGroup.run(fp, i.level, i.ch, i.code, normalizeTemplate(i.template), i.frame, p.count, p.samples[0]?.at ?? i.at, i.at,
        JSON.stringify([opts.version]), i.request_id, i.run_id, scope).lastInsertRowid);
      created = true;
    } else {
      id = Number(row.id);
      let versions: string[] = [];
      try { const v = JSON.parse(row.versions) as unknown; if (Array.isArray(v)) versions = v.filter((x): x is string => typeof x === 'string'); } catch { /* reset */ }
      if (!versions.includes(opts.version)) versions = [...versions, opts.version].slice(-MAX_VERSIONS);
      updGroup.run(p.count, i.at, i.level, JSON.stringify(versions), i.request_id, i.run_id, i.at, id);
    }
    // every sample of a group carries the group's own account (the pending key includes it)
    for (const s of p.samples) insSample.run(id, scope, s.at, s.request_id, s.run_id, JSON.stringify(s.fields));
    trimSamples.run(id, id);
    if (created) capTable(db, 'error_groups', ERROR_GROUPS_MAX_ROWS);
  }

  function flush(): void {
    if (flushing || !pending.size) return;
    if ((db as { isTransaction?: boolean }).isTransaction) { schedule(); return; }
    flushing = true;
    const batch = [...pending];
    pending.clear();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [, p] of batch) writeOne(p);
        db.exec('COMMIT');
        written += batch.length;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* reported below */ }
        throw e;
      }
    } catch (e) {
      // never logged from here (the line would come back as an error occurrence); reported by stats()
      dropped += batch.reduce((n, [, p]) => n + p.count, 0);
      lastError = e instanceof Error ? e.name : 'error';
    } finally {
      flushing = false;
    }
  }

  function schedule(): void {
    if (timer || stopped) return;
    timer = setTimeout(() => { timer = null; flush(); }, flushMs);
    timer.unref();
  }

  function record(input: ErrorInput, sync = false): void {
    if (stopped && !sync) return;
    // one pending entry per (fingerprint, account): occurrences of two accounts never merge
    const key = `${fingerprintOf(input)}\u0000${input.account_id ?? ''}`;
    const p = pending.get(key);
    if (p) {
      p.count++;
      p.input = { ...input, request_id: input.request_id ?? p.input.request_id, run_id: input.run_id ?? p.input.run_id };
      p.samples.push(input);
      if (p.samples.length > ERROR_SAMPLES_PER_GROUP) p.samples.shift();
    } else {
      if (pending.size >= MAX_PENDING) { dropped++; return; }
      pending.set(key, { input, count: 1, samples: [input] });
    }
    if (sync) flush(); else schedule();
  }

  return {
    push(rec) {
      try {
        const input = inputFromLine(rec);
        if (input) record(input);
      } catch { dropped++; }
    },
    record,
    flush,
    stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      flush();
      stopped = true;
    },
    stats() { return { pending: pending.size, written, dropped, last_error: lastError }; },
  };
}

// ---------------------------------------------------------------- readers (API, CLI, doctor, bundle)

interface GroupRow {
  id: number | bigint; fingerprint: string; level: string; ch: string; code: string | null; template: string; frame: string | null;
  count: number | bigint; first_seen: string; last_seen: string; versions: string; last_request_id: string | null; last_run_id: string | null;
  account_id: string; state: string; state_at: string | null; state_by: string | null;
}

function toGroup(r: GroupRow): ErrorGroup {
  let versions: string[] = [];
  try { const v = JSON.parse(r.versions) as unknown; if (Array.isArray(v)) versions = v.filter((x): x is string => typeof x === 'string'); } catch { /* none */ }
  return {
    id: Number(r.id), fingerprint: r.fingerprint, level: r.level, ch: r.ch, code: r.code, template: r.template, frame: r.frame,
    count: Number(r.count), first_seen: r.first_seen, last_seen: r.last_seen, versions, last_request_id: r.last_request_id,
    last_run_id: r.last_run_id, account_id: r.account_id === '' ? null : r.account_id,
    state: (ERROR_STATES as readonly string[]).includes(r.state) ? r.state as ErrorState : 'open', state_at: r.state_at, state_by: r.state_by,
  };
}

/**
 * The scope as SQL: an unrestricted caller sees everything; a restricted one only its accounts' groups (never an
 * instance-level '' group), and of each account only what was seen since the account's creation.
 */
function scopeSql(scope: ErrorScope, col = 'account_id', seen = 'last_seen'): { sql: string; args: string[] } | null {
  if (scope === null) return { sql: '', args: [] };
  if (!scope.accounts.length) return null;
  return {
    sql: `(${scope.accounts.map(() => `(${col} = ? AND ${seen} >= ?)`).join(' OR ')})`,
    args: scope.accounts.flatMap(a => [a.id, a.created_at]),
  };
}

export function listErrorGroups(db: Db, q: ErrorListQuery, scope: ErrorScope): { groups: ErrorGroup[]; next_before_id: number | null } {
  const s = scopeSql(scope);
  if (!s) return { groups: [], next_before_id: null };
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (s.sql) { where.push(s.sql); args.push(...s.args); }
  if (q.state) { where.push('state = ?'); args.push(q.state); }
  if (q.ch) { where.push('ch = ?'); args.push(q.ch); }
  if (q.account) { where.push('account_id = ?'); args.push(q.account); }
  if (q.since) { where.push('last_seen >= ?'); args.push(q.since); }
  if (q.before_id !== undefined) { where.push('id < ?'); args.push(q.before_id); }
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), ERROR_LIST_MAX_LIMIT);
  const rows = db.prepare(`SELECT * FROM error_groups ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, limit + 1) as unknown as GroupRow[];
  const groups = rows.slice(0, limit).map(toGroup);
  return { groups, next_before_id: rows.length > limit && groups.length ? groups[groups.length - 1].id : null };
}

export function getErrorGroup(db: Db, id: number, scope: ErrorScope): (ErrorGroup & { samples: ErrorSample[] }) | null {
  const s = scopeSql(scope);
  if (!s) return null;
  const row = db.prepare(`SELECT * FROM error_groups WHERE id = ?${s.sql ? ` AND ${s.sql}` : ''}`).get(id, ...s.args) as unknown as GroupRow | undefined;
  if (!row) return null;
  const g = toGroup(row);
  // samples of a scoped caller: only those of the caller's accounts since each account's creation
  const ss = scopeSql(scope, 'account_id', 'at');
  const samples = (db.prepare(`SELECT at, request_id, run_id, account_id, fields FROM error_samples WHERE group_id = ?${ss && ss.sql ? ` AND ${ss.sql}` : ''} ORDER BY id DESC`)
    .all(id, ...(ss?.args ?? [])) as Array<{ at: string; request_id: string | null; run_id: string | null; account_id: string; fields: string }>)
    .map(r => {
      let fields: Record<string, unknown> = {};
      try { fields = JSON.parse(r.fields) as Record<string, unknown>; } catch { /* none */ }
      return { at: r.at, request_id: r.request_id, run_id: r.run_id, account_id: r.account_id === '' ? null : r.account_id, fields };
    });
  return { ...g, samples };
}

/** Sets the state of a group the caller may see; returns the updated group or null. */
export function setErrorState(db: Db, id: number, state: ErrorState, by: string, scope: ErrorScope, now: number = Date.now()): ErrorGroup | null {
  if (!getErrorGroup(db, id, scope)) return null;
  db.prepare('UPDATE error_groups SET state = ?, state_at = ?, state_by = ? WHERE id = ?').run(state, new Date(now).toISOString(), by.slice(0, 100), id);
  const row = db.prepare('SELECT * FROM error_groups WHERE id = ?').get(id) as unknown as GroupRow | undefined;
  return row ? toGroup(row) : null;
}

/** Deletes groups (and their samples) the caller may see: all, or only resolved ones. */
export function purgeErrorGroups(db: Db, which: 'resolved' | 'all', scope: ErrorScope): number {
  const s = scopeSql(scope);
  if (!s) return 0;
  const where = [...(which === 'resolved' ? ["state = 'resolved'"] : []), ...(s.sql ? [s.sql] : [])];
  return Number(db.prepare(`DELETE FROM error_groups${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`).run(...s.args).changes);
}

export function errorCounts(db: Db, scope: ErrorScope): Record<ErrorState, number> {
  const out: Record<ErrorState, number> = { open: 0, acknowledged: 0, resolved: 0 };
  const s = scopeSql(scope);
  if (!s) return out;
  for (const r of db.prepare(`SELECT state, COUNT(*) AS n FROM error_groups${s.sql ? ` WHERE ${s.sql}` : ''} GROUP BY state`).all(...s.args) as Array<{ state: string; n: number | bigint }>) {
    if ((ERROR_STATES as readonly string[]).includes(r.state)) out[r.state as ErrorState] = Number(r.n);
  }
  return out;
}

export function parseErrorListQuery(raw: Record<string, unknown>): ErrorListQuery {
  const out: ErrorListQuery = {};
  const str = (k: string): string | undefined => (typeof raw[k] === 'string' && raw[k] !== '' ? raw[k] as string : undefined);
  const state = str('state');
  if (state !== undefined) {
    if (!(ERROR_STATES as readonly string[]).includes(state)) throw new MailError('invalid_argument', 'state must be open, acknowledged or resolved.');
    out.state = state as ErrorState;
  }
  const ch = str('ch');
  if (ch !== undefined) {
    if (!/^[a-z]{1,20}$/.test(ch)) throw new MailError('invalid_argument', 'ch must be a log channel name.');
    out.ch = ch;
  }
  const account = str('account');
  if (account !== undefined) {
    if (!ACCOUNT_ID_RE.test(account)) throw new MailError('invalid_argument', 'account must be an account id.');
    out.account = account;
  }
  const since = str('since');
  if (since !== undefined) {
    const t = Date.parse(since);
    if (Number.isNaN(t)) throw new MailError('invalid_argument', 'since must be an ISO 8601 time.');
    out.since = new Date(t).toISOString();
  }
  const before = str('before_id');
  if (before !== undefined) {
    if (!/^\d{1,15}$/.test(before)) throw new MailError('invalid_argument', 'before_id must be a group id.');
    out.before_id = Number(before);
  }
  const limit = str('limit');
  if (limit !== undefined) {
    if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1 || Number(limit) > ERROR_LIST_MAX_LIMIT) throw new MailError('invalid_argument', 'limit must be between 1 and 500.');
    out.limit = Number(limit);
  }
  return out;
}
