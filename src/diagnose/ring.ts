/**
 * In-memory ring of recent log lines for GET /api/v1/diagnose/logs (docs/DIAGNOSE.md).
 *
 * Fed by a tap on src/log.ts, so it holds exactly what the process logged — and the logging rule (SCOPE §10)
 * already keeps tokens, passwords, addresses, subjects and folder names out of every line. Bounded by line count
 * (MAILMANAGER_LOG_RING_SIZE, default 2000) AND by bytes, so a few huge lines cannot grow memory. Every line gets a
 * sequence number: a follower asks "after N" and never misses or repeats a line still in the ring.
 */
import { addLogTap, type LogLevel, type LogRecord } from '../log.js';

export const DEFAULT_RING_SIZE = 2000;
export const MIN_RING_SIZE = 100;
export const MAX_RING_SIZE = 50_000;
export const RING_MAX_BYTES = 8 * 1024 * 1024;
/** A single line larger than this is kept as its fixed fields only. */
export const RING_MAX_LINE_BYTES = 8 * 1024;
/** The most lines one query returns. */
export const MAX_QUERY_LIMIT = 1000;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function isLevel(v: unknown): v is LogLevel {
  return typeof v === 'string' && Object.hasOwn(LEVELS, v);
}

export interface RingQuery {
  /** Minimum level. */
  level?: LogLevel;
  /** Exact channel (`app`, `api`, `mail`, …). */
  ch?: string;
  /** ISO time: only lines at or after it. */
  since?: string;
  /** Only lines of this HTTP request / background run. */
  request_id?: string;
  run_id?: string;
  /** Only lines with seq above this (follow mode). */
  after?: number;
  /** 1..1000, default 200. Without `after` the NEWEST lines are returned; with `after` the oldest after it. */
  limit?: number;
}

export type RingLine = LogRecord & { seq: number };

export interface RingStats { lines: number; bytes: number; max_lines: number; max_bytes: number; dropped: number; last_seq: number }

interface Entry { seq: number; rec: LogRecord; bytes: number }

export class LogRing {
  private entries: Entry[] = [];
  private bytes = 0;
  private seq = 0;
  private dropped = 0;

  constructor(readonly maxLines = DEFAULT_RING_SIZE, readonly maxBytes = RING_MAX_BYTES) {}

  push(rec: LogRecord): number {
    let r = rec;
    let size = Buffer.byteLength(JSON.stringify(r), 'utf8');
    if (size > RING_MAX_LINE_BYTES) {
      r = { t: rec.t, level: rec.level, ch: rec.ch, msg: String(rec.msg).slice(0, 500), line_cut: true };
      size = Buffer.byteLength(JSON.stringify(r), 'utf8');
    }
    const seq = ++this.seq;
    this.entries.push({ seq, rec: r, bytes: size });
    this.bytes += size;
    while (this.entries.length > this.maxLines || (this.bytes > this.maxBytes && this.entries.length > 1)) {
      const old = this.entries.shift()!;
      this.bytes -= old.bytes;
      this.dropped++;
    }
    return seq;
  }

  query(q: RingQuery = {}): { lines: RingLine[]; last_seq: number; truncated: boolean } {
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 200), 1), MAX_QUERY_LIMIT);
    const min = q.level ? LEVELS[q.level] : 0;
    const out: Entry[] = [];
    for (const e of this.entries) {
      if (q.after !== undefined && e.seq <= q.after) continue;
      if (LEVELS[e.rec.level] < min) continue;
      if (q.ch && e.rec.ch !== q.ch) continue;
      if (q.since && String(e.rec.t) < q.since) continue;
      if (q.request_id && e.rec.request_id !== q.request_id) continue;
      if (q.run_id && e.rec.run_id !== q.run_id) continue;
      out.push(e);
    }
    const truncated = out.length > limit;
    const picked = q.after !== undefined ? out.slice(0, limit) : out.slice(-limit);
    // a follower resumes after the last line it got: a truncated page must not skip the rest
    const last = q.after !== undefined && truncated ? picked[picked.length - 1].seq : this.seq;
    return { lines: picked.map(e => ({ ...e.rec, seq: e.seq })), last_seq: last, truncated };
  }

  stats(): RingStats {
    return { lines: this.entries.length, bytes: this.bytes, max_lines: this.maxLines, max_bytes: this.maxBytes, dropped: this.dropped, last_seq: this.seq };
  }
}

let installed: { ring: LogRing; untap: () => void } | null = null;

/**
 * Starts collecting log lines (idempotent: a second call returns the ring already installed). `size` is
 * Config.logRingSize (MAILMANAGER_LOG_RING_SIZE, read by readConfig), default 2000; 0 = off (returns null, nothing
 * is collected); otherwise clamped to 100..50000. Called right after readConfig in src/index.ts so startup lines
 * are kept.
 */
export function installLogRing(size: number = DEFAULT_RING_SIZE): LogRing | null {
  if (installed) return installed.ring;
  const s = Number.isFinite(size) ? Math.trunc(size) : DEFAULT_RING_SIZE;
  if (s <= 0) return null;
  const n = Math.min(Math.max(s, MIN_RING_SIZE), MAX_RING_SIZE);
  const ring = new LogRing(n);
  const untap = addLogTap(rec => { ring.push(rec); });
  installed = { ring, untap };
  return ring;
}

/** The installed ring, or null. */
export function getLogRing(): LogRing | null {
  return installed?.ring ?? null;
}

/** Stops collecting and forgets the ring (tests). */
export function uninstallLogRing(): void {
  installed?.untap();
  installed = null;
}
