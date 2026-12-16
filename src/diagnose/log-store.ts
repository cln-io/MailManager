/**
 * Persisted log history (docs/LOGGING.md "Log history"): every emitted log line is also written to `log_lines` in
 * diag.db, so the lines around a problem survive a restart and can be read back with
 * GET /api/v1/diagnose/logs/history or offline with `mailmanager doctor`.
 *
 * What is stored is exactly the JSON line the process wrote (the logging rule, docs/SCOPE.md §10, already keeps
 * credentials, addresses, subjects, bodies and folder names out of it), cut to its fixed fields above 8 KiB, plus
 * the indexed columns level / channel / account / request id / run id / code.
 *
 * Off the hot path: the log tap only appends to an in-memory queue; a timer (or a full batch) writes the queue in
 * ONE transaction. When the queue is full, or a write fails, lines are dropped and COUNTED (stats().dropped) —
 * logging never blocks or throws because of this store. Bounded by rows, bytes and age (src/db.ts pruneOld, and an
 * inline cap every CAP_EVERY inserts). MAILMANAGER_LOG_HISTORY_MAX_LINES=0 turns it off (the ring only).
 */
import { capLogBytes, capTable, reclaimSpace, type Db, type LogHistoryBounds } from '../db.js';
import type { LogLevel, LogRecord } from '../log.js';
import { ACCOUNT_ID_RE, MailError } from '../types.js';
import { isLevel } from './ring.js';

/** A line larger than this is stored as its fixed fields only (as in the ring). */
export const LOG_STORE_MAX_LINE_BYTES = 8 * 1024;
/** Lines waiting for the next write; beyond this new lines are dropped and counted. */
export const LOG_STORE_MAX_QUEUE = 5000;
/** A batch this large is written at once (else after FLUSH_MS). */
export const LOG_STORE_BATCH = 500;
export const LOG_STORE_FLUSH_MS = 250;
/** The row and byte caps run every this many inserts (and in the daily prune). */
const CAP_EVERY = 1000;
/** The most lines one history query returns. */
export const LOG_HISTORY_MAX_LIMIT = 1000;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export interface LogHistoryQuery {
  /** Minimum level. */
  level?: LogLevel;
  ch?: string;
  /** Lines naming this account (field `account` or `account_id`). */
  account?: string;
  request_id?: string;
  run_id?: string;
  /** ISO times, inclusive. */
  since?: string;
  until?: string;
  /** Case-insensitive substring of the message template (`msg`, fixed text by the logging rule). */
  q?: string;
  /** Keyset: only lines with id below this (newest first). */
  before_id?: number;
  /** 1..1000, default 200. */
  limit?: number;
}

export type StoredLine = LogRecord & { id: number };

export interface LogHistoryPage { lines: StoredLine[]; next_before_id: number | null }

export interface LogStoreStats {
  enabled: boolean;
  queued: number;
  written: number;
  dropped: number;
  /** Error class name of the last failed write (null = none failed). */
  last_error: string | null;
  last_error_at: string | null;
}

export interface LogStore {
  /** The log tap: queues one line (never throws, never writes synchronously). */
  push(rec: LogRecord): void;
  /** Writes everything queued now (shutdown, tests, the doctor's before-read). */
  flush(): void;
  /** Flushes and stops the timer. */
  stop(): void;
  query(q: LogHistoryQuery, accountCreatedAt?: (id: string) => string | null): LogHistoryPage;
  stats(): LogStoreStats;
}

interface Pending { rec: LogRecord; json: string; bytes: number }

const strField = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);

/** The account a line names: `account` or `account_id`, when it is an account id. */
export function accountOfLine(rec: LogRecord): string | null {
  return strField(rec.account, ACCOUNT_ID_RE) ?? strField(rec.account_id, ACCOUNT_ID_RE);
}

function encode(rec: LogRecord): Pending {
  let r = rec;
  let json = JSON.stringify(r);
  let bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > LOG_STORE_MAX_LINE_BYTES) {
    r = { t: rec.t, level: rec.level, ch: rec.ch, msg: String(rec.msg).slice(0, 500), line_cut: true };
    for (const k of ['request_id', 'run_id', 'account', 'code'] as const) if (rec[k] !== undefined) r[k] = rec[k];
    json = JSON.stringify(r);
    bytes = Buffer.byteLength(json, 'utf8');
  }
  return { rec: r, json, bytes };
}

export function createLogStore(db: Db, bounds: LogHistoryBounds, opts: { flushMs?: number; maxQueue?: number; now?: () => number } = {}): LogStore {
  const enabled = bounds.maxLines > 0;
  const flushMs = opts.flushMs ?? LOG_STORE_FLUSH_MS;
  const maxQueue = opts.maxQueue ?? LOG_STORE_MAX_QUEUE;
  const now = opts.now ?? Date.now;
  let queue: Pending[] = [];
  let timer: NodeJS.Timeout | null = null;
  let written = 0;
  let dropped = 0;
  let sinceCap = 0;
  let lastError: string | null = null;
  let lastErrorAt: string | null = null;
  let stopped = false;
  let flushing = false;

  const insert = enabled ? db.prepare(`INSERT INTO log_lines (at, level, ch, msg, request_id, run_id, account_id, code, line, bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`) : null;

  function schedule(): void {
    if (timer || stopped) return;
    timer = setTimeout(() => { timer = null; flush(); }, flushMs);
    timer.unref();
  }

  function flush(): void {
    if (!insert || flushing || !queue.length) return;
    // a caller's transaction is open on this connection (one shared connection in tests): write on the next turn
    if ((db as { isTransaction?: boolean }).isTransaction) { schedule(); return; }
    flushing = true;
    const batch = queue;
    queue = [];
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const p of batch) {
          const r = p.rec;
          insert.run(String(r.t), String(r.level), String(r.ch), String(r.msg).slice(0, 500),
            strField(r.request_id, ID_RE), strField(r.run_id, ID_RE), accountOfLine(r), strField(r.code, CODE_RE), p.json, p.bytes);
        }
        db.exec('COMMIT');
        written += batch.length;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* the failed write is what is reported */ }
        throw e;
      }
      sinceCap += batch.length;
      if (sinceCap >= CAP_EVERY) {
        sinceCap = 0;
        if (capTable(db, 'log_lines', bounds.maxLines) + capLogBytes(db, bounds.maxBytes)) reclaimSpace(db);
      }
    } catch (e) {
      // never logged from here (a log line about the log store would queue itself); reported by stats() / diagnose
      dropped += batch.length;
      lastError = e instanceof Error ? e.name : 'error';
      lastErrorAt = new Date(now()).toISOString();
    } finally {
      flushing = false;
    }
  }

  return {
    push(rec) {
      if (!enabled || stopped) return;
      if (queue.length >= maxQueue) { dropped++; return; }
      try { queue.push(encode(rec)); } catch { dropped++; return; }
      if (queue.length >= LOG_STORE_BATCH) setImmediate(flush);
      else schedule();
    },
    flush,
    stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      flush();
      stopped = true;
    },
    query(q, accountCreatedAt) {
      return queryLogHistory(db, q, accountCreatedAt);
    },
    stats() {
      return { enabled, queued: queue.length, written, dropped, last_error: lastError, last_error_at: lastErrorAt };
    },
  };
}

/**
 * THE reader of log_lines (also used read-only by the doctor). Newest first, keyset by id. With `account`, only lines
 * at or after the account's creation are returned (a re-created id never shows an older account's lines); an account
 * that does not exist (any more) returns nothing.
 */
export function queryLogHistory(db: Db, q: LogHistoryQuery, accountCreatedAt?: (id: string) => string | null): LogHistoryPage {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (q.level && q.level !== 'debug') {
    where.push(`level IN (${Object.keys(LEVELS).filter(l => LEVELS[l as LogLevel] >= LEVELS[q.level!]).map(() => '?').join(', ')})`);
    args.push(...Object.keys(LEVELS).filter(l => LEVELS[l as LogLevel] >= LEVELS[q.level!]));
  }
  if (q.ch) { where.push('ch = ?'); args.push(q.ch); }
  if (q.account) {
    where.push('account_id = ?'); args.push(q.account);
    if (accountCreatedAt) {
      const created = accountCreatedAt(q.account);
      if (created === null) return { lines: [], next_before_id: null };
      where.push('at >= ?'); args.push(created);
    }
  }
  if (q.request_id) { where.push('request_id = ?'); args.push(q.request_id); }
  if (q.run_id) { where.push('run_id = ?'); args.push(q.run_id); }
  if (q.since) { where.push('at >= ?'); args.push(q.since); }
  if (q.until) { where.push('at <= ?'); args.push(q.until); }
  if (q.q) { where.push("msg LIKE ? ESCAPE '\\'"); args.push(`%${q.q.replace(/[\\%_]/g, m => `\\${m}`)}%`); }
  if (q.before_id !== undefined) { where.push('id < ?'); args.push(q.before_id); }
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 200), 1), LOG_HISTORY_MAX_LIMIT);
  const rows = db.prepare(`SELECT id, line FROM log_lines ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .all(...args, limit + 1) as Array<{ id: number | bigint; line: string }>;
  const more = rows.length > limit;
  const lines: StoredLine[] = [];
  for (const r of rows.slice(0, limit)) {
    let rec: LogRecord;
    try { rec = JSON.parse(r.line) as LogRecord; } catch { rec = { t: '', level: 'error', ch: 'db', msg: 'stored line unreadable' }; }
    lines.push({ ...rec, id: Number(r.id) });
  }
  return { lines, next_before_id: more && lines.length ? lines[lines.length - 1].id : null };
}

const first = (v: unknown): string | undefined => {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === 'string' && x !== '' ? x : undefined;
};

/** Parses the query string of GET /diagnose/logs/history; throws invalid_argument with fixed text. */
export function parseLogHistoryQuery(raw: Record<string, unknown>): LogHistoryQuery & { format: 'json' | 'ndjson' } {
  const out: LogHistoryQuery & { format: 'json' | 'ndjson' } = { format: 'json' };
  const level = first(raw.level);
  if (level !== undefined) {
    if (!isLevel(level)) throw new MailError('invalid_argument', 'level must be debug, info, warn or error.');
    out.level = level;
  }
  const ch = first(raw.ch);
  if (ch !== undefined) {
    if (!/^[a-z]{1,20}$/.test(ch)) throw new MailError('invalid_argument', 'ch must be a log channel name.');
    out.ch = ch;
  }
  const account = first(raw.account);
  if (account !== undefined) {
    if (!ACCOUNT_ID_RE.test(account)) throw new MailError('invalid_argument', 'account must be an account id.');
    out.account = account;
  }
  for (const k of ['request_id', 'run_id'] as const) {
    const v = first(raw[k]);
    if (v === undefined) continue;
    if (!ID_RE.test(v)) throw new MailError('invalid_argument', `${k} is not valid.`);
    out[k] = v;
  }
  for (const k of ['since', 'until'] as const) {
    const v = first(raw[k]);
    if (v === undefined) continue;
    const t = Date.parse(v);
    if (Number.isNaN(t)) throw new MailError('invalid_argument', `${k} must be an ISO 8601 time.`);
    out[k] = new Date(t).toISOString();
  }
  const text = first(raw.q);
  if (text !== undefined) {
    if (text.length > 100) throw new MailError('invalid_argument', 'q must be at most 100 characters.');
    out.q = text;
  }
  const before = first(raw.before_id);
  if (before !== undefined) {
    if (!/^\d{1,15}$/.test(before)) throw new MailError('invalid_argument', 'before_id must be a line id.');
    out.before_id = Number(before);
  }
  const limit = first(raw.limit);
  if (limit !== undefined) {
    if (!/^\d{1,5}$/.test(limit) || Number(limit) < 1 || Number(limit) > LOG_HISTORY_MAX_LIMIT) throw new MailError('invalid_argument', 'limit must be between 1 and 1000.');
    out.limit = Number(limit);
  }
  const format = first(raw.format);
  if (format !== undefined) {
    if (format !== 'json' && format !== 'ndjson') throw new MailError('invalid_argument', 'format must be json or ndjson.');
    out.format = format;
  }
  return out;
}
