/**
 * Time-boxed mailbox traces (docs/DIAGNOSE.md "Mailbox trace"): an unrestricted admin starts one for an account for
 * at most 30 minutes (POST /api/v1/diagnose/accounts/:id/trace, audited); every mailbox operation of that account is
 * then recorded in diag.db — operation name, ok / error, the error code and stage, duration, bytes received when the
 * operation returns message bytes, the folder as a keyed token, the request / run id. Never arguments, search
 * strings, message data, folder names or credentials: the events come from a structured hook in MailService
 * (MailOpEvent), not from the IMAP wire.
 *
 * One trace per account at a time; it ends by itself at expires_at (checked on every event and every read) or by
 * DELETE. Bounds: MAX_TRACE_EVENTS events per trace (more are counted in `dropped`), MAX_TRACES trace rows and
 * MAX_EVENTS_TOTAL event rows in the file (oldest removed), and the general age prune.
 */
import type { Db } from '../db.js';
import { capTable } from '../db.js';
import { currentContext } from './context.js';
import type { Tokenizer } from './tokens.js';

export const MAX_TRACE_MINUTES = 30;
export const MAX_TRACE_EVENTS = 5000;
export const MAX_TRACES = 200;
export const MAX_EVENTS_TOTAL = 20_000;

/** What MailService reports after each mailbox operation (src/mail/service.ts). */
export interface MailOpEvent {
  account_id: string;
  op: string;
  ok: boolean;
  code: string | null;
  ms: number;
  /** Raw folder path: tokenized here, never stored. */
  folder?: string | null;
  bytes_in?: number | null;
}

export interface TraceRow {
  id: number;
  account_id: string;
  started_at: string;
  expires_at: string;
  ended_at: string | null;
  started_by: string;
  events: number;
  dropped: number;
  active: boolean;
}

export interface TraceEvent {
  id: number; at: string; op: string; status: 'ok' | 'error'; code: string | null; stage: string | null; ms: number;
  bytes_in: number | null; bytes_out: number | null; folder: string | null; request_id: string | null; run_id: string | null;
}

export interface TraceStore {
  start(accountId: string, minutes: number, startedBy: string): TraceRow;
  stop(accountId: string): TraceRow | null;
  record(ev: MailOpEvent): void;
  /** The account's active trace, if any (after expiring an overdue one). */
  active(accountId: string): TraceRow | null;
  latest(accountId: string, createdAt: string): TraceRow | null;
  events(traceId: number, afterId: number, limit: number): TraceEvent[];
  stats(): { recorded: number; dropped: number; last_error: string | null };
}

const OP_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,39}$/;

export function createTraceStore(db: Db, tk: () => Tokenizer, now: () => number = Date.now): TraceStore {
  const iso = (t: number): string => new Date(t).toISOString();
  /** account → active trace (id, expiry ms); loaded from the file so a restart keeps a running trace. */
  const live = new Map<string, { id: number; expires: number; events: number }>();
  let recorded = 0; let dropped = 0; let lastError: string | null = null;

  try {
    for (const r of db.prepare('SELECT id, account_id, expires_at, events FROM imap_traces WHERE ended_at IS NULL').all() as Array<{ id: number; account_id: string; expires_at: string; events: number }>) {
      const exp = Date.parse(r.expires_at);
      if (exp > now()) live.set(r.account_id, { id: Number(r.id), expires: exp, events: Number(r.events) });
      else db.prepare('UPDATE imap_traces SET ended_at = expires_at WHERE id = ?').run(r.id);
    }
  } catch (e) { lastError = e instanceof Error ? e.name : 'error'; }

  const toRow = (r: Record<string, unknown>): TraceRow => {
    const ended = (r.ended_at as string | null) ?? null;
    return {
      id: Number(r.id), account_id: String(r.account_id), started_at: String(r.started_at), expires_at: String(r.expires_at), ended_at: ended,
      started_by: String(r.started_by), events: Number(r.events), dropped: Number(r.dropped), active: ended === null && Date.parse(String(r.expires_at)) > now(),
    };
  };
  const byId = (id: number): TraceRow | null => {
    const r = db.prepare('SELECT * FROM imap_traces WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toRow(r) : null;
  };
  /** Ends an overdue trace (at its expiry time). */
  const expire = (accountId: string): void => {
    const l = live.get(accountId);
    if (l && l.expires <= now()) {
      live.delete(accountId);
      try { db.prepare('UPDATE imap_traces SET ended_at = expires_at WHERE id = ? AND ended_at IS NULL').run(l.id); } catch (e) { lastError = e instanceof Error ? e.name : 'error'; }
    }
  };

  return {
    start(accountId, minutes, startedBy) {
      expire(accountId);
      if (live.has(accountId)) throw Object.assign(new Error('trace running'), { code: 'conflict' });
      const m = Math.max(1, Math.min(MAX_TRACE_MINUTES, Math.trunc(minutes)));
      const t = now();
      const r = db.prepare('INSERT INTO imap_traces (account_id, started_at, expires_at, started_by) VALUES (?, ?, ?, ?)').run(accountId, iso(t), iso(t + m * 60_000), startedBy);
      const id = Number(r.lastInsertRowid);
      live.set(accountId, { id, expires: t + m * 60_000, events: 0 });
      capTable(db, 'imap_traces', MAX_TRACES);
      return byId(id)!;
    },

    stop(accountId) {
      expire(accountId);
      const l = live.get(accountId);
      if (!l) return null;
      live.delete(accountId);
      db.prepare('UPDATE imap_traces SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(iso(now()), l.id);
      return byId(l.id);
    },

    record(ev) {
      if (!live.size) return;
      const l = live.get(ev.account_id);
      if (!l) return;
      if (l.expires <= now()) { expire(ev.account_id); return; }
      try {
        if (l.events >= MAX_TRACE_EVENTS) {
          dropped++;
          db.prepare('UPDATE imap_traces SET dropped = dropped + 1 WHERE id = ?').run(l.id);
          return;
        }
        const ctx = currentContext();
        const folder = typeof ev.folder === 'string' && ev.folder ? tk().token('folder', ev.folder) : null;
        db.prepare(`INSERT INTO imap_trace_events (trace_id, at, account_id, op, status, code, stage, ms, bytes_in, bytes_out, folder_token, request_id, run_id)
          VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`).run(
          l.id, iso(now()), ev.account_id, OP_RE.test(ev.op) ? ev.op : 'other', ev.ok ? 'ok' : 'error', ev.code && CODE_RE.test(ev.code) ? ev.code : null,
          Math.max(0, Math.round(ev.ms)), typeof ev.bytes_in === 'number' && Number.isFinite(ev.bytes_in) ? Math.max(0, Math.round(ev.bytes_in)) : null, folder,
          ctx?.request_id ?? null, ctx?.run_id ?? null);
        l.events++;
        db.prepare('UPDATE imap_traces SET events = events + 1 WHERE id = ?').run(l.id);
        recorded++;
        if (recorded % 500 === 0) capTable(db, 'imap_trace_events', MAX_EVENTS_TOTAL);
      } catch (e) {
        dropped++;
        lastError = e instanceof Error ? e.name : 'error';
      }
    },

    active(accountId) {
      expire(accountId);
      const l = live.get(accountId);
      return l ? byId(l.id) : null;
    },

    latest(accountId, createdAt) {
      expire(accountId);
      const r = db.prepare('SELECT * FROM imap_traces WHERE account_id = ? AND started_at >= ? ORDER BY id DESC LIMIT 1').get(accountId, createdAt) as Record<string, unknown> | undefined;
      return r ? toRow(r) : null;
    },

    events(traceId, afterId, limit) {
      const rows = db.prepare(`SELECT id, at, op, status, code, stage, ms, bytes_in, bytes_out, folder_token, request_id, run_id
        FROM imap_trace_events WHERE trace_id = ? AND id > ? ORDER BY id LIMIT ?`).all(traceId, afterId, Math.max(1, Math.min(1000, limit))) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        id: Number(r.id), at: String(r.at), op: String(r.op), status: r.status === 'ok' ? 'ok' : 'error', code: (r.code as string | null) ?? null, stage: (r.stage as string | null) ?? null,
        ms: Number(r.ms), bytes_in: r.bytes_in === null ? null : Number(r.bytes_in), bytes_out: r.bytes_out === null ? null : Number(r.bytes_out),
        folder: (r.folder_token as string | null) ?? null, request_id: (r.request_id as string | null) ?? null, run_id: (r.run_id as string | null) ?? null,
      }));
    },

    stats: () => ({ recorded, dropped, last_error: lastError }),
  };
}
