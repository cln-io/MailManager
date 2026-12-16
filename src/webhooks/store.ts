/**
 * Webhooks, their cursors and the delivery outbox in SQLite (tables in src/db.ts step 3; docs/WEBHOOKS.md).
 *
 * No signing secret and no mail content is ever stored here: a webhook row holds where to call (the URL, whose query
 * string is treated as a secret by the routes) and a delivery row holds ids (folder, UIDVALIDITY, UID), the size and
 * the arrival time. The envelope of an `envelope` payload is read from the mailbox at send time.
 *
 * Bounds (SCOPE §9): at most MAX_WEBHOOKS_PER_ACCOUNT webhooks per account; one cursor per (account, folder) of a
 * webhook (cursors of folders no enabled webhook watches are dropped on every webhook change). Deliveries:
 *   - OPEN rows (pending / held) are the outbox's work state. The age / cap prune never removes them (PRUNE_SCOPE in
 *     src/db.ts); instead each webhook keeps at most `maxBacklog` of them: after every batch of arrivals the OLDEST
 *     open rows over the limit become `failed` / `backlog_overflow` (one warn line per webhook per overflow episode),
 *     and held rows older than the retention days become `failed` / `expired_held` (expireHeld, from the sender).
 *   - TERMINAL rows (delivered / failed) are history: cut by age and row cap in pruneOld, and by the store's own cap
 *     guard after every batch of arrivals.
 * Every statement the sender decides on selects open rows only (tests/db-size.test.ts checks the predicate).
 */
import crypto from 'node:crypto';
import { capTable, reclaimSpace, WEBHOOK_OPEN_SQL } from '../db.js';
import { log } from '../log.js';
import {
  DEFAULT_WEBHOOK_MAX_BACKLOG, MailError, WEBHOOK_ERROR_CODES, WEBHOOK_NAME_RE,
  type Db, type Webhook, type WebhookCreate, type WebhookDelivery, type WebhookDeliveryStatus, type WebhookDropped,
  type WebhookErrorCode, type WebhookPatch, type WebhookPayload, type WebhookStore,
} from '../types.js';
import { checkWebhookUrl } from './url.js';

export const MAX_WEBHOOKS_PER_ACCOUNT = 50;
export const DELIVERIES_MAX_LIMIT = 200;
const FOLDER_MAX = 1000;

const STATUSES: ReadonlySet<string> = new Set<WebhookDeliveryStatus>(['pending', 'delivered', 'failed', 'held']);
const CODES: ReadonlySet<string> = new Set<string>(WEBHOOK_ERROR_CODES);

interface WebhookRow {
  id: number; account_id: string; name: string; folder: string; url: string; enabled: number; payload: string;
  created_at: string; updated_at: string; last_delivery_at: string | null; last_status_code: number | null;
  last_error: string | null; consecutive_failures: number;
}

interface DeliveryRow {
  id: number; at: string; delivery_id: string; webhook_id: number; account_id: string; folder: string; uidvalidity: number;
  uid: number; received_at: string | null; size: number; status: string; attempts: number; last_status_code: number | null;
  last_error: string | null; next_attempt_at: string | null; updated_at: string; delivered_at: string | null;
}

const codeOrNull = (v: string | null): WebhookErrorCode | null => (v !== null && CODES.has(v) ? v as WebhookErrorCode : null);

function toWebhook(r: WebhookRow): Webhook {
  return {
    id: Number(r.id),
    account_id: r.account_id,
    name: r.name,
    folder: r.folder,
    url: r.url,
    enabled: r.enabled === 1,
    payload: r.payload === 'envelope' ? 'envelope' : 'ids',
    created_at: r.created_at,
    updated_at: r.updated_at,
    last_delivery_at: r.last_delivery_at,
    last_status_code: r.last_status_code === null ? null : Number(r.last_status_code),
    last_error: codeOrNull(r.last_error),
    consecutive_failures: Number(r.consecutive_failures) || 0,
  };
}

function toDelivery(r: DeliveryRow): WebhookDelivery {
  return {
    id: Number(r.id),
    delivery_id: r.delivery_id,
    webhook_id: Number(r.webhook_id),
    account_id: r.account_id,
    folder: r.folder,
    uidvalidity: Number(r.uidvalidity),
    uid: Number(r.uid),
    received_at: r.received_at,
    size: Number(r.size) || 0,
    status: (STATUSES.has(r.status) ? r.status : 'failed') as WebhookDeliveryStatus,
    attempts: Number(r.attempts) || 0,
    last_status_code: r.last_status_code === null ? null : Number(r.last_status_code),
    last_error: codeOrNull(r.last_error),
    next_attempt_at: r.next_attempt_at,
    created_at: r.at,
    updated_at: r.updated_at,
    delivered_at: r.delivered_at,
  };
}

// ---------------------------------------------------------------- validation (the one validator of create / PATCH)

function checkName(v: unknown): string {
  if (typeof v !== 'string' || !WEBHOOK_NAME_RE.test(v)) throw new MailError('invalid_argument', 'invalid request: name (1-40 of a-z, 0-9, -; starts with a letter or digit)');
  return v;
}

function checkFolder(v: unknown): string {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== 'string' || !v || v.length > FOLDER_MAX || /[\u0000-\u001f\u007f]/.test(v)) throw new MailError('invalid_argument', 'invalid request: folder');
  return v;
}

function checkPayload(v: unknown): WebhookPayload {
  if (v !== 'ids' && v !== 'envelope') throw new MailError('invalid_argument', 'invalid request: payload (ids | envelope)');
  return v;
}

function checkBool(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') throw new MailError('invalid_argument', `invalid request: ${what}`);
  return v;
}

const FIELDS = ['name', 'url', 'folder', 'enabled', 'payload'] as const;

function checkObject(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MailError('invalid_argument', 'invalid request: body must be a JSON object');
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some(k => !(FIELDS as readonly string[]).includes(k))) throw new MailError('invalid_argument', 'invalid request: unknown field');
  return o;
}

export function parseWebhookCreate(v: unknown): WebhookCreate {
  const o = checkObject(v);
  const out: WebhookCreate = { name: checkName(o.name), url: checkWebhookUrl(o.url) };
  if (o.folder !== undefined) out.folder = checkFolder(o.folder);
  if (o.enabled !== undefined) out.enabled = checkBool(o.enabled, 'enabled');
  if (o.payload !== undefined) out.payload = checkPayload(o.payload);
  return out;
}

export function parseWebhookPatch(v: unknown): WebhookPatch {
  const o = checkObject(v);
  const out: WebhookPatch = {};
  if (o.name !== undefined) out.name = checkName(o.name);
  if (o.url !== undefined) out.url = checkWebhookUrl(o.url);
  if (o.folder !== undefined) out.folder = checkFolder(o.folder);
  if (o.enabled !== undefined) out.enabled = checkBool(o.enabled, 'enabled');
  if (o.payload !== undefined) out.payload = checkPayload(o.payload);
  if (!Object.keys(out).length) throw new MailError('invalid_argument', 'invalid request: empty patch');
  return out;
}

// node:sqlite errors may come from another realm (the test VM): read the message, never `instanceof Error`
const messageOf = (e: unknown): string => String((e as { message?: unknown } | null)?.message ?? '');

function isUniqueError(e: unknown): boolean {
  return /UNIQUE constraint failed/i.test(messageOf(e));
}

function isFkError(e: unknown): boolean {
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  return errcode === 787 || /FOREIGN KEY constraint failed/i.test(messageOf(e));
}

// ---------------------------------------------------------------- the store

export interface WebhookStoreOptions {
  /** Row cap of the TERMINAL webhook_deliveries rows enforced after every batch of arrivals (0 = none). */
  maxDeliveries?: number;
  /** Open (pending + held) rows kept per webhook (≥ 1; default DEFAULT_WEBHOOK_MAX_BACKLOG). */
  maxBacklog?: number;
  /** Held rows older than this many days expire to failed / expired_held (0 = never; MAILMANAGER_RETENTION_DAYS). */
  heldExpiryDays?: number;
  now?: () => number;
}

export function createWebhookStore(db: Db, opts: WebhookStoreOptions = {}): WebhookStore {
  const nowIso = (): string => new Date((opts.now ?? Date.now)()).toISOString();
  const maxDeliveries = opts.maxDeliveries ?? 0;
  const maxBacklog = Math.max(1, Math.trunc(opts.maxBacklog ?? DEFAULT_WEBHOOK_MAX_BACKLOG) || DEFAULT_WEBHOOK_MAX_BACKLOG);
  const heldExpiryDays = Math.max(0, opts.heldExpiryDays ?? 0);
  /** Webhooks in an overflow episode (in this process) → rows dropped so far; one warn line when an episode starts. */
  const overflowEpisodes = new Map<number, number>();

  const qList = db.prepare('SELECT * FROM webhooks WHERE account_id = ? ORDER BY id');
  const qGet = db.prepare('SELECT * FROM webhooks WHERE account_id = ? AND id = ?');
  const qById = db.prepare('SELECT * FROM webhooks WHERE id = ?');
  const qCount = db.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE account_id = ?');
  const qAccountExists = db.prepare('SELECT 1 AS ok FROM accounts WHERE id = ?');
  const qInsert = db.prepare(`INSERT INTO webhooks (account_id, name, folder, url, enabled, payload, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const qUpdate = db.prepare('UPDATE webhooks SET name = ?, folder = ?, url = ?, enabled = ?, payload = ?, updated_at = ? WHERE account_id = ? AND id = ?');
  const qDelete = db.prepare('DELETE FROM webhooks WHERE account_id = ? AND id = ?');
  const qDeleteDeliveriesOf = db.prepare('DELETE FROM webhook_deliveries WHERE webhook_id = ?');
  const qEnabledAccounts = db.prepare('SELECT DISTINCT account_id FROM webhooks WHERE enabled = 1 ORDER BY account_id');
  const qGetCursor = db.prepare('SELECT uidvalidity, last_uid FROM webhook_cursors WHERE account_id = ? AND folder = ?');
  const qSetCursor = db.prepare(`INSERT INTO webhook_cursors (account_id, folder, uidvalidity, last_uid, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (account_id, folder) DO UPDATE SET uidvalidity = excluded.uidvalidity, last_uid = excluded.last_uid, updated_at = excluded.updated_at`);
  const qDropIdleCursors = db.prepare(`DELETE FROM webhook_cursors WHERE account_id = ?
    AND folder NOT IN (SELECT folder FROM webhooks WHERE account_id = ? AND enabled = 1)`);
  const qInsertDelivery = db.prepare(`INSERT INTO webhook_deliveries
    (at, delivery_id, webhook_id, account_id, folder, uidvalidity, uid, received_at, size, status, attempts, next_attempt_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
    ON CONFLICT (webhook_id, folder, uidvalidity, uid) DO NOTHING`);
  // ---- decision readers: open rows only (the prune never removes them)
  const qDue = db.prepare(`SELECT * FROM webhook_deliveries WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY id LIMIT ?`);
  const qOpenDelivery = db.prepare(`SELECT * FROM webhook_deliveries WHERE id = ? AND ${WEBHOOK_OPEN_SQL}`);
  const qOpenCount = db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE webhook_id = ? AND ${WEBHOOK_OPEN_SQL}`);
  const qOverflow = db.prepare(`UPDATE webhook_deliveries SET status = 'failed', last_error = 'backlog_overflow', next_attempt_at = NULL, updated_at = ?
    WHERE id IN (SELECT id FROM webhook_deliveries WHERE webhook_id = ? AND ${WEBHOOK_OPEN_SQL} ORDER BY id LIMIT ?)`);
  const qExpiring = db.prepare(`SELECT webhook_id, account_id, COUNT(*) AS n FROM webhook_deliveries WHERE status = 'held' AND at < ?
    GROUP BY webhook_id, account_id ORDER BY webhook_id`);
  const qExpire = db.prepare(`UPDATE webhook_deliveries SET status = 'failed', last_error = 'expired_held', next_attempt_at = NULL, updated_at = ?
    WHERE status = 'held' AND at < ?`);
  const qHeldHooks = db.prepare(`SELECT DISTINCT webhook_id FROM webhook_deliveries WHERE status = 'held' ORDER BY webhook_id`);
  // ---- reporting / REST readers (any row; a pruned row is simply gone)
  const qDelivery = db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?');
  const qCounts = db.prepare('SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE account_id = ? GROUP BY status');
  const qOldestPending = db.prepare(`SELECT MIN(at) AS at FROM webhook_deliveries WHERE account_id = ? AND status IN ('pending', 'held')`);
  const qDropped = db.prepare(`SELECT webhook_id,
      SUM(CASE WHEN last_error = 'backlog_overflow' THEN 1 ELSE 0 END) AS overflow,
      SUM(CASE WHEN last_error = 'expired_held' THEN 1 ELSE 0 END) AS expired, MAX(updated_at) AS last_at
    FROM webhook_deliveries WHERE account_id = ? AND status = 'failed' AND last_error IN ('backlog_overflow', 'expired_held')
    GROUP BY webhook_id ORDER BY webhook_id`);
  const qDelivered = db.prepare(`UPDATE webhook_deliveries SET status = 'delivered', attempts = attempts + 1, last_status_code = ?, last_error = NULL,
    next_attempt_at = NULL, updated_at = ?, delivered_at = ? WHERE id = ?`);
  // only an open row: a row the backlog limit dropped while it was being sent stays failed / backlog_overflow
  const qFailed = db.prepare(`UPDATE webhook_deliveries SET status = ?, attempts = attempts + 1, last_status_code = ?, last_error = ?,
    next_attempt_at = ?, updated_at = ? WHERE id = ? AND ${WEBHOOK_OPEN_SQL}`);
  const qHookOk = db.prepare('UPDATE webhooks SET last_delivery_at = ?, last_status_code = ?, last_error = NULL, consecutive_failures = 0 WHERE id = ?');
  const qHookFail = db.prepare('UPDATE webhooks SET last_delivery_at = ?, last_status_code = ?, last_error = ?, consecutive_failures = consecutive_failures + 1 WHERE id = ?');
  const qHold = db.prepare(`UPDATE webhook_deliveries SET status = 'held', last_error = ?, updated_at = ? WHERE webhook_id = ? AND status = 'pending'`);
  const qRelease = db.prepare(`UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = ?, updated_at = ? WHERE webhook_id = ? AND status = 'held'`);
  const qRetry = db.prepare(`UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ?
    WHERE account_id = ? AND id = ? AND status = 'failed'`);

  const deliveryOf = (id: number): WebhookDelivery | null => {
    const row = qDelivery.get(id) as unknown as DeliveryRow | undefined;
    return row ? toDelivery(row) : null;
  };
  const openDeliveryOf = (id: number): WebhookDelivery | null => {
    const row = qOpenDelivery.get(id) as unknown as DeliveryRow | undefined;
    return row ? toDelivery(row) : null;
  };
  const openCount = (webhookId: number): number => Number((qOpenCount.get(webhookId) as { n: number | bigint }).n);

  /** Inside the arrivals transaction: the oldest open rows of a webhook over the limit → failed / backlog_overflow. */
  const enforceBacklog = (webhookId: number, now: string): { open: number; dropped: number } => {
    const open = openCount(webhookId);
    if (open <= maxBacklog) return { open, dropped: 0 };
    const dropped = Number(qOverflow.run(now, webhookId, open - maxBacklog).changes);
    return { open: open - dropped, dropped };
  };

  const store: WebhookStore = {
    list(accountId) {
      return (qList.all(accountId) as unknown as WebhookRow[]).map(toWebhook);
    },

    get(accountId, id) {
      const row = qGet.get(accountId, id) as unknown as WebhookRow | undefined;
      return row ? toWebhook(row) : null;
    },

    byId(id) {
      const row = qById.get(id) as unknown as WebhookRow | undefined;
      return row ? toWebhook(row) : null;
    },

    create(accountId, input) {
      const w = parseWebhookCreate(input);
      if (!qAccountExists.get(accountId)) throw new MailError('account_not_found', 'account not found');
      const n = Number((qCount.get(accountId) as { n: number | bigint }).n);
      if (n >= MAX_WEBHOOKS_PER_ACCOUNT) throw new MailError('invalid_argument', `an account has at most ${MAX_WEBHOOKS_PER_ACCOUNT} webhooks`);
      const now = nowIso();
      let id: number;
      try {
        id = Number(qInsert.run(accountId, w.name, w.folder ?? 'INBOX', w.url, w.enabled === false ? 0 : 1, w.payload ?? 'ids', now, now).lastInsertRowid);
      } catch (e) {
        if (isUniqueError(e)) throw new MailError('conflict', 'a webhook with this name exists on the account', { cause: e });
        if (isFkError(e)) throw new MailError('account_not_found', 'account not found', { cause: e });
        throw e;
      }
      qDropIdleCursors.run(accountId, accountId);
      const created = store.get(accountId, id);
      if (!created) throw new MailError('internal', 'webhook could not be read back');
      return created;
    },

    update(accountId, id, patch) {
      const p = parseWebhookPatch(patch);
      const current = store.get(accountId, id);
      if (!current) throw new MailError('not_found', 'webhook not found');
      const next = { ...current, ...p };
      try {
        qUpdate.run(next.name, next.folder, next.url, next.enabled ? 1 : 0, next.payload, nowIso(), accountId, id);
      } catch (e) {
        if (isUniqueError(e)) throw new MailError('conflict', 'a webhook with this name exists on the account', { cause: e });
        throw e;
      }
      qDropIdleCursors.run(accountId, accountId);
      const updated = store.get(accountId, id);
      if (!updated) throw new MailError('internal', 'webhook could not be read back');
      return updated;
    },

    remove(accountId, id) {
      if (!store.get(accountId, id)) return false;
      db.exec('BEGIN');
      try {
        qDeleteDeliveriesOf.run(id);
        qDelete.run(accountId, id);
        qDropIdleCursors.run(accountId, accountId);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return true;
    },

    accountsWithEnabledWebhooks() {
      return (qEnabledAccounts.all() as Array<{ account_id: string }>).map(r => r.account_id);
    },

    getCursor(accountId, folder) {
      const row = qGetCursor.get(accountId, folder) as { uidvalidity: number; last_uid: number } | undefined;
      return row ? { uidvalidity: Number(row.uidvalidity), last_uid: Number(row.last_uid) } : null;
    },

    setCursor(accountId, folder, uidvalidity, lastUid) {
      qSetCursor.run(accountId, folder, uidvalidity, Math.max(0, lastUid), nowIso());
    },

    recordArrivals(accountId, folder, webhookIds, arrivals, uidvalidity, lastUid) {
      const now = nowIso();
      let inserted = 0;
      const backlog = new Map<number, { open: number; dropped: number }>();
      db.exec('BEGIN');
      try {
        for (const a of arrivals) {
          for (const wid of webhookIds) {
            inserted += Number(qInsertDelivery.run(now, crypto.randomUUID(), wid, accountId, folder, a.uidvalidity, a.uid,
              a.received_at, Math.max(0, Math.trunc(a.size) || 0), now, now).changes);
          }
        }
        for (const wid of new Set(webhookIds)) backlog.set(wid, enforceBacklog(wid, now));
        qSetCursor.run(accountId, folder, uidvalidity, Math.max(0, lastUid), now);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      for (const [wid, b] of backlog) {
        const episode = overflowEpisodes.get(wid);
        if (b.dropped > 0) {
          if (episode === undefined) {
            log.webhooks.warn('webhook backlog full: the oldest undelivered deliveries were dropped (failed, backlog_overflow)', { account: accountId, webhook: wid, rows: b.dropped, max_backlog: maxBacklog });
          }
          overflowEpisodes.set(wid, (episode ?? 0) + b.dropped);
        } else if (episode !== undefined && b.open < maxBacklog) {
          overflowEpisodes.delete(wid);
          log.webhooks.info('webhook backlog below its limit again', { account: accountId, webhook: wid, dropped_rows: episode, max_backlog: maxBacklog });
        }
      }
      if (inserted && maxDeliveries > 0) {
        try {
          const cut = capTable(db, 'webhook_deliveries', maxDeliveries);
          if (cut) { reclaimSpace(db); log.db.info('row cap pruned', { table: 'webhook_deliveries', rows: cut }); }
        } catch (e) {
          log.db.error('row cap prune failed', { table: 'webhook_deliveries', error: e instanceof Error ? e.name : 'error' });
        }
      }
      return inserted;
    },

    due(now, limit) {
      return (qDue.all(now, Math.max(1, Math.trunc(limit))) as unknown as DeliveryRow[]).map(toDelivery);
    },

    delivery: deliveryOf,

    openDelivery: openDeliveryOf,

    markDelivered(id, statusCode, now) {
      const d = openDeliveryOf(id);
      qDelivered.run(statusCode, now, now, id);
      if (d) qHookOk.run(now, statusCode, d.webhook_id);
    },

    markFailed(id, code, statusCode, nextAttemptAt, now, cause) {
      const d = openDeliveryOf(id);
      if (!d) return; // terminal already (dropped by the backlog limit or expired while it was sent)
      qFailed.run(nextAttemptAt === null ? 'failed' : 'pending', statusCode, code, nextAttemptAt, now, id);
      qHookFail.run(now, statusCode, cause ?? code, d.webhook_id);
    },

    expireHeld(now) {
      if (!(heldExpiryDays > 0)) return [];
      const cutoff = new Date(Date.parse(now) - heldExpiryDays * 86_400_000).toISOString();
      db.exec('BEGIN');
      try {
        const rows = (qExpiring.all(cutoff) as Array<{ webhook_id: number; account_id: string; n: number | bigint }>)
          .map(r => ({ webhook_id: Number(r.webhook_id), account_id: r.account_id, rows: Number(r.n) }));
        if (rows.length) qExpire.run(now, cutoff);
        db.exec('COMMIT');
        return rows;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },

    hold(webhookId, code, now) {
      return Number(qHold.run(code, now, webhookId).changes);
    },

    release(webhookId, now) {
      return Number(qRelease.run(now, now, webhookId).changes);
    },

    retry(accountId, id, now) {
      const d = deliveryOf(id);
      if (!d || d.account_id !== accountId || d.status !== 'failed') return false;
      // a full backlog would drop the retried row (the oldest) at the next arrival: refuse rather than pretend
      if (openCount(d.webhook_id) >= maxBacklog) throw new MailError('conflict', 'the webhook backlog is full: wait until its pending deliveries are sent');
      return Number(qRetry.run(now, now, accountId, id).changes) > 0;
    },

    listDeliveries(accountId, o) {
      const limit = Math.min(DELIVERIES_MAX_LIMIT, Math.max(1, Math.trunc(o.limit) || 1));
      const where = ['account_id = ?'];
      const args: Array<string | number> = [accountId];
      if (o.before_id !== undefined) { where.push('id < ?'); args.push(o.before_id); }
      if (o.webhook_id !== undefined) { where.push('webhook_id = ?'); args.push(o.webhook_id); }
      if (o.status !== undefined) { where.push('status = ?'); args.push(o.status); }
      args.push(limit);
      const rows = db.prepare(`SELECT * FROM webhook_deliveries WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args) as unknown as DeliveryRow[];
      const last = rows.at(-1);
      return { deliveries: rows.map(toDelivery), next_before_id: rows.length === limit && last ? Number(last.id) : null };
    },

    heldWebhookIds() {
      return (qHeldHooks.all() as Array<{ webhook_id: number }>).map(r => Number(r.webhook_id));
    },

    counts(accountId) {
      const by: Record<WebhookDeliveryStatus, number> = { pending: 0, delivered: 0, failed: 0, held: 0 };
      for (const r of qCounts.all(accountId) as Array<{ status: string; n: number | bigint }>) if (STATUSES.has(r.status)) by[r.status as WebhookDeliveryStatus] = Number(r.n);
      const oldest = (qOldestPending.get(accountId) as { at: string | null } | undefined)?.at ?? null;
      const dropped: WebhookDropped[] = (qDropped.all(accountId) as Array<{ webhook_id: number; overflow: number | bigint | null; expired: number | bigint | null; last_at: string | null }>)
        .map(r => ({ webhook: Number(r.webhook_id), backlog_overflow: Number(r.overflow ?? 0), expired_held: Number(r.expired ?? 0), last_at: r.last_at }));
      return { by_status: by, oldest_pending_at: oldest, dropped };
    },
  };
  return store;
}
