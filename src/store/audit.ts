/**
 * The audit table (src/db.ts): one row for every write (written 'started' before the IMAP call, completed
 * after), every raw / attachment download, every account or rule change, every refusal of one. docs/SCOPE.md §10.
 *
 * Stored: who (actor = principal name, actor_sub, actor_kind), via, action, account id, a SHA-256 digest of the
 * arguments (never the arguments: they can hold folder names and message ids), outcome, code, duration, count,
 * last_at. actor / actor_sub are clipped to ACTOR_MAX chars, so a row has a hard size bound (tests/db-size.test.ts).
 *
 * THE RECORD IS THE LOG, the table is a convenience view. Every event is also one line on the `audit` log channel
 * (`audit event` when it completes, `audit begin` when a write / change starts) carrying the row's fields — actor
 * by `sub` only (callerLogId), never the display name. LOG_LEVEL never drops that channel (src/log.ts). Container
 * logs are the operator's append-only sink; the table is capped.
 *
 * Folding (request volume never decides how long evidence survives; foldPolicy, from AUDIT_ACTIONS): an event is
 * folded into the newest row of the same (actor_sub, via, action, account_id, outcome, code) whose first event is
 * less than FOLD_WINDOW_MS old — count += 1, last_at, ms and args_digest of the latest event — unless its action
 * changes state and it succeeded; such a change folds only into a row with the SAME args_digest (an identical
 * repeat). So a flood is at most one row per key (per distinct change) per minute. The window is matched per key,
 * not on strict adjacency: alternating two actions must not defeat it.
 *
 * Row cap (docs/SCOPE.md §9): every CAP_CHECK_EVERY inserts the store keeps only the newest `maxRows` rows of
 * audit (createCapGuard), never removing a row younger than `minKeepHours` (the floor) — and never more than
 * `hardMaxRows`, which the floor cannot override (an error line when that drops rows inside the floor).
 */
import { currentRequestId, currentRunId } from '../diagnose/context.js';
import { auditFloorAt, createCapGuard, DEFAULT_AUDIT_MAX_ROWS, DEFAULT_AUDIT_MIN_KEEP_HOURS, defaultAuditHardMaxRows } from '../db.js';
import { argsDigest, callerLogId, log } from '../log.js';
import { ERROR_STATUS, RULES_PRINCIPAL_SUB, type AuditEntry, type AuditLog, type Db, type ErrorCode, type Principal } from '../types.js';

/**
 * THE registry of audit actions. Every action string passed to audit.begin / record / a route's audited() helper
 * is listed here (tests/store/audit-actions.test.ts scans src/), with `changes: true` when it alters mailbox or
 * configuration state. Foldability is DERIVED from it (foldPolicy), never listed separately.
 */
export const AUDIT_ACTIONS: Readonly<Record<string, { changes: boolean }>> = Object.freeze({
  'message.move': { changes: true },
  'message.copy': { changes: true },
  'message.flags': { changes: true },
  'message.subject_prefix': { changes: true },
  'folder.create': { changes: true },
  'message.raw': { changes: false },
  'message.attachment': { changes: false },
  'message.decrypt': { changes: false },
  'account.create': { changes: true },
  'account.update': { changes: true },
  'account.delete': { changes: true },
  'rule.create': { changes: true },
  'rule.update': { changes: true },
  'rule.delete': { changes: true },
  'webhook.create': { changes: true },
  'webhook.update': { changes: true },
  'webhook.delete': { changes: true },
  'webhook.test': { changes: false },
  'webhook_delivery.retry': { changes: true },
  'storage.vacuum': { changes: false },
  'storage.checkpoint': { changes: false },
  'storage.backup': { changes: false },
  'errors.state': { changes: true },
  'trace.start': { changes: true },
  'trace.stop': { changes: true },
  'diagnose.bundle': { changes: false },
  'diagnose.legend': { changes: false },
  'errors.purge': { changes: true },
  'errors.export': { changes: false },
});

export const FOLD_WINDOW_MS = 60_000;
/** An identical repeat of a change is looked for among the key's newest this-many rows of the window. */
export const FOLD_IDENTICAL_SCAN = 50;

/** `any`: folds into a row of the same key; `identical`: only into a row with the same args_digest too; `never`. */
export type FoldPolicy = 'any' | 'identical' | 'never';

const warnedUnknown = new Set<string>();

/**
 * How an event may be folded into an earlier row (same actor_sub, via, action, account_id, outcome, code, within
 * FOLD_WINDOW_MS of that row's first event). A row is folded UNLESS the action changes state and succeeded — and
 * even then an IDENTICAL repeat (same args_digest) is folded: a repeated identical flag toggle is one row with a
 * count; a change with other arguments never is. An action missing from AUDIT_ACTIONS is folded (fail towards
 * bounded) with one warn line per action name. A 'started' row is never folded.
 */
export function foldPolicy(action: string, outcome: string): FoldPolicy {
  if (outcome === 'started') return 'never';
  const def = Object.hasOwn(AUDIT_ACTIONS, action) ? AUDIT_ACTIONS[action] : undefined;
  if (!def) {
    if (!warnedUnknown.has(action) && warnedUnknown.size < 100) {
      warnedUnknown.add(action);
      log.audit.warn('audit action not in AUDIT_ACTIONS: treated as foldable', { action: /^[a-z][a-z0-9_.]{0,63}$/.test(action) ? action : 'invalid' });
    }
    return 'any';
  }
  return def.changes && outcome === 'ok' ? 'identical' : 'any';
}

interface Row {
  id: number;
  at: string;
  actor: string;
  actor_sub: string;
  actor_kind: string;
  via: string;
  action: string;
  account_id: string | null;
  args_digest: string;
  outcome: string;
  code: string | null;
  ms: number | null;
  count: number | null;
  last_at: string | null;
  request_id?: string | null;
}

const OUTCOMES = new Set(['started', 'ok', 'error', 'refused']);

function toEntry(r: Row): AuditEntry {
  return {
    id: Number(r.id),
    at: r.at,
    actor: r.actor,
    actor_sub: r.actor_sub,
    actor_kind: r.actor_kind === 'user' || r.actor_kind === 'api_key' ? r.actor_kind : 'system',
    via: r.via,
    action: r.action,
    account_id: r.account_id,
    args_digest: r.args_digest,
    outcome: (OUTCOMES.has(r.outcome) ? r.outcome : 'error') as AuditEntry['outcome'],
    code: r.code && r.code in ERROR_STATUS ? r.code as ErrorCode : null,
    ms: r.ms === null ? null : Number(r.ms),
    count: r.count === null || r.count === undefined ? 1 : Math.max(1, Number(r.count)),
    last_at: r.last_at ?? null,
    request_id: r.request_id ?? null,
  };
}

export const AUDIT_MAX_LIMIT = 500;
export const ACTOR_MAX = 200;
const clipActor = (s: string): string => (s.length > ACTOR_MAX ? s.slice(0, ACTOR_MAX) : s);

export interface AuditQuery {
  limit: number;
  before_id?: number;
  actor?: string;
  action?: string;
  account_id?: string;
  /** Only rows whose account_id is one of these (rows without an account are excluded). */
  account_ids?: readonly string[];
}

/** The audit query behind AuditLog.list, plus the account-set filter of a restricted admin. */
export function listAudit(db: Db, opts: AuditQuery): AuditEntry[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.before_id !== undefined) { where.push('id < ?'); params.push(opts.before_id); }
  if (opts.actor) { where.push('actor = ?'); params.push(opts.actor); }
  if (opts.action) { where.push('action = ?'); params.push(opts.action); }
  if (opts.account_id) { where.push('account_id = ?'); params.push(opts.account_id); }
  if (opts.account_ids) {
    if (!opts.account_ids.length) return [];
    where.push(`account_id IN (${opts.account_ids.map(() => '?').join(', ')})`);
    params.push(...opts.account_ids);
  }
  const limit = Math.max(1, Math.min(AUDIT_MAX_LIMIT, Math.floor(opts.limit) || 50));
  const sql = `SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
  return (db.prepare(sql).all(...params, limit) as unknown as Row[]).map(toEntry);
}

export interface AuditLogOptions {
  /** Newest rows kept by the inline cap guard (0 = no cap); default DEFAULT_AUDIT_MAX_ROWS. */
  maxRows?: number;
  /** The cap never removes a row younger than this many hours (0 = no floor); default DEFAULT_AUDIT_MIN_KEEP_HOURS. */
  minKeepHours?: number;
  /** The hard ceiling the floor cannot override (≥ 1); default defaultAuditHardMaxRows(maxRows). */
  hardMaxRows?: number;
}

interface Event {
  id: number | null;
  at: string;
  /** Display name: stored in the table only, never logged. */
  actor: string;
  actor_sub: string;
  actor_kind: string;
  via: string;
  action: string;
  account_id: string | null;
  args_digest: string;
}

/** The request id of the HTTP request (or the run id of the background run) the event belongs to. */
const correlationId = (): string | null => currentRequestId() ?? currentRunId();

export function createAuditLog(db: Db, now: () => number = Date.now, opts: AuditLogOptions = {}): AuditLog {
  const minKeepHours = opts.minKeepHours ?? DEFAULT_AUDIT_MIN_KEEP_HOURS;
  const maxRows = opts.maxRows ?? DEFAULT_AUDIT_MAX_ROWS;
  const hardMaxRows = opts.hardMaxRows ?? defaultAuditHardMaxRows(maxRows);
  const capGuard = createCapGuard(db, 'audit', maxRows, undefined, () => ({ keepAfter: auditFloorAt(minKeepHours, now()), hardMaxRows }));
  const insert = db.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, account_id, args_digest, outcome, code, ms, request_id)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const complete = db.prepare('UPDATE audit SET outcome = ?, code = ?, ms = ? WHERE id = ?');
  // the fold target: same key, first event inside the window (audit_fold index: actor_sub, action, at)
  // The fold targets: same key, first event inside the window. Both walk the audit_fold index (actor_sub, action,
  // at) newest first, so the work per event is bounded: 'any' stops at the first row of the key; 'identical'
  // looks at most at the key's newest FOLD_IDENTICAL_SCAN rows in the window (a repeat further back is not folded).
  const KEY = 'actor_sub = ? AND action = ? AND at > ? AND id <> ? AND via = ? AND account_id IS ? AND outcome = ? AND code IS ?';
  const qFoldAny = db.prepare(`SELECT id, count FROM audit WHERE ${KEY} ORDER BY at DESC, id DESC LIMIT 1`);
  const qFoldSame = db.prepare(`SELECT id, count FROM (SELECT id, count, args_digest FROM audit WHERE ${KEY} ORDER BY at DESC, id DESC LIMIT ${FOLD_IDENTICAL_SCAN})
    WHERE args_digest = ? LIMIT 1`);
  const fold = db.prepare('UPDATE audit SET count = count + 1, last_at = ?, args_digest = ?, ms = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM audit WHERE id = ?');

  const who = (p: Principal | null): { actor: string; actor_sub: string; actor_kind: string; log_sub: string } => {
    const kind = !p || p.sub === RULES_PRINCIPAL_SUB ? 'system' : p.kind;
    return { actor: clipActor(p?.name ?? 'system'), actor_sub: clipActor(p?.sub ?? 'system'), actor_kind: kind, log_sub: p ? callerLogId(p) : 'system' };
  };

  /** THE audit log line (channel audit): the row's fields, the actor by sub. Written for every event. */
  const line = (msg: string, ev: Omit<Event, 'actor'>, logSub: string, extra: Record<string, unknown>): void => {
    log.audit.info(msg, {
      id: ev.id, at: ev.at, actor_sub: logSub, actor_kind: ev.actor_kind, via: ev.via, action: ev.action,
      account_id: ev.account_id, args_digest: ev.args_digest, ...extra,
    });
  };

  /**
   * Completes an event: folds it into an earlier row when allowed (deleting its own 'started' row, if any), else
   * writes / completes its own row. Returns the row id that now holds it and that row's count.
   */
  const finish = (ev: Event, outcome: 'ok' | 'error' | 'refused', code: ErrorCode | null, ms: number | null, endAt: string): { id: number | null; count: number; folded: boolean } => {
    const policy = foldPolicy(ev.action, outcome);
    if (policy !== 'never') {
      const windowStart = new Date(Date.parse(endAt) - FOLD_WINDOW_MS).toISOString();
      const key = [ev.actor_sub, ev.action, windowStart, ev.id ?? -1, ev.via, ev.account_id, outcome, code] as const;
      const target = (policy === 'identical' ? qFoldSame.get(...key, ev.args_digest) : qFoldAny.get(...key)) as { id: number | bigint; count: number | bigint } | undefined;
      if (target) {
        const inTx = (db as { isTransaction?: boolean }).isTransaction === true;
        if (!inTx) db.exec('BEGIN');
        try {
          fold.run(endAt, ev.args_digest, ms, target.id);
          if (ev.id !== null) remove.run(ev.id);
          if (!inTx) db.exec('COMMIT');
        } catch (e) {
          if (!inTx) db.exec('ROLLBACK');
          throw e;
        }
        return { id: Number(target.id), count: Number(target.count) + 1, folded: true };
      }
    }
    if (ev.id === null) {
      return { id: Number(insert.run(ev.at, ev.actor, ev.actor_sub, ev.actor_kind, ev.via, ev.action, ev.account_id, ev.args_digest, outcome, code, ms, correlationId()).lastInsertRowid), count: 1, folded: false };
    }
    complete.run(outcome, code, ms, ev.id);
    return { id: ev.id, count: 1, folded: false };
  };

  return {
    begin({ principal, via, action, accountId, args }) {
      const w = who(principal);
      const started = now();
      const ev: Event = { id: null, at: new Date(started).toISOString(), actor: w.actor, actor_sub: w.actor_sub, actor_kind: w.actor_kind, via, action, account_id: accountId, args_digest: argsDigest(args) };
      ev.id = Number(insert.run(ev.at, ev.actor, w.actor_sub, w.actor_kind, via, action, accountId, ev.args_digest, 'started', null, null, correlationId()).lastInsertRowid);
      capGuard();
      // a read is one event (logged when it completes); a change (or an unknown action) is logged when it starts too
      if (AUDIT_ACTIONS[action]?.changes !== false) line('audit begin', ev, w.log_sub, { outcome: 'started', code: null, ms: null, count: 1 });
      let finished = false;
      return {
        done(outcome, code = null) {
          if (finished) return;
          finished = true;
          const endMs = now();
          const ms = Math.max(0, endMs - started);
          let res: { id: number | null; count: number; folded: boolean } = { id: ev.id, count: 1, folded: false };
          try {
            res = finish(ev, outcome, code ?? null, ms, new Date(endMs).toISOString());
          } catch (e) {
            log.audit.error('audit row could not be completed', { id: ev.id, error: e instanceof Error ? e.name : 'error' });
          }
          // the record: written even when the table write failed
          line('audit event', { ...ev, id: res.id }, w.log_sub, { outcome, code: code ?? null, ms, count: res.count, folded: res.folded });
        },
      };
    },

    record({ principal, via, action, accountId, args }, outcome, code = null) {
      const w = who(principal);
      const at = new Date(now()).toISOString();
      const ev: Event = { id: null, at, actor: w.actor, actor_sub: w.actor_sub, actor_kind: w.actor_kind, via, action, account_id: accountId, args_digest: argsDigest(args) };
      let res: { id: number | null; count: number; folded: boolean } = { id: null, count: 1, folded: false };
      try {
        res = finish(ev, outcome, code ?? null, 0, at);
        if (!res.folded) capGuard();
      } finally {
        // the record: written even when the table write failed (the caller logs that failure)
        line('audit event', { ...ev, id: res.id }, w.log_sub, { outcome, code: code ?? null, ms: 0, count: res.count, folded: res.folded });
      }
    },

    list(opts) {
      return listAudit(db, opts);
    },
  };
}
