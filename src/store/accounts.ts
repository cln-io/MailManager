/**
 * Mailbox accounts in SQLite (table `accounts`, src/db.ts). No password column, ever: passwords come from
 * MAILMANAGER_IMAP_CREDENTIALS at connect time (src/config.ts credentialResolver).
 *
 * The store validates what it is given (id shape, ports, enums) and throws MailError('invalid_argument') with
 * fixed text; the REST layer validates first with zod, so a store error here is a programming error caught.
 */
import { ACCOUNT_ROWS_ELSEWHERE } from '../db.js';
import { log } from '../log.js';
import { ACCOUNT_ID_RE, ERROR_STATUS, MailError, type Account, type AccountCreate, type AccountPatch, type AccountStore, type Db, type ErrorCode, type TlsMode } from '../types.js';

interface Row {
  id: string;
  name: string;
  host: string;
  port: number;
  tls: string;
  tls_verify: number;
  username: string;
  auth_type: string;
  enabled: number;
  allow_writes: number;
  poll_interval_sec: number;
  created_at: string;
  updated_at: string;
  last_ok_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

export const DEFAULT_POLL_INTERVAL_SEC = 60;
export const defaultPort = (tls: TlsMode): number => (tls === 'implicit' ? 993 : 143);

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[[0-9A-Fa-f:.]{2,45}\]$|^[0-9A-Fa-f:.]{2,45}$/;

function toAccount(r: Row): Account {
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    port: Number(r.port),
    tls: r.tls === 'starttls' ? 'starttls' : 'implicit',
    tls_verify: !!r.tls_verify,
    username: r.username,
    auth_type: 'password',
    enabled: !!r.enabled,
    allow_writes: !!r.allow_writes,
    poll_interval_sec: Number(r.poll_interval_sec),
    created_at: r.created_at,
    updated_at: r.updated_at,
    last_ok_at: r.last_ok_at,
    last_error: r.last_error && r.last_error in ERROR_STATUS ? r.last_error as ErrorCode : null,
    last_error_at: r.last_error_at,
  };
}

const invalid = (what: string): MailError => new MailError('invalid_argument', `invalid account field: ${what}`);

function check(a: Omit<Account, 'created_at' | 'updated_at' | 'last_ok_at' | 'last_error' | 'last_error_at' | 'auth_type'>): void {
  if (!ACCOUNT_ID_RE.test(a.id)) throw invalid('id');
  if (!a.name.trim() || a.name.length > 200) throw invalid('name');
  if (a.host.length > 253 || !HOST_RE.test(a.host)) throw invalid('host');
  if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw invalid('port');
  if (a.tls !== 'implicit' && a.tls !== 'starttls') throw invalid('tls');
  // eslint-disable-next-line no-control-regex
  if (!a.username || a.username.length > 320 || /[\s\u0000-\u001f]/.test(a.username)) throw invalid('username');
  if (!Number.isInteger(a.poll_interval_sec) || a.poll_interval_sec < 5 || a.poll_interval_sec > 86_400) throw invalid('poll_interval_sec');
}

export interface AccountStoreOptions {
  /** history.db / diag.db, when they are other files than `db` (their per-account rows: ACCOUNT_ROWS_ELSEWHERE). */
  history?: Db;
  diag?: Db;
}

export const TOMBSTONE_PENDING_MESSAGE = 'an account with this id was deleted and its stored rows are still being removed; try again shortly';

export function createAccountStore(db: Db, now: () => Date = () => new Date(), opts: AccountStoreOptions = {}): AccountStore {
  const ts = (): string => now().toISOString();
  const hasTable = (d: Db, t: string): boolean => !!d.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const localElsewhere = [...ACCOUNT_ROWS_ELSEWHERE.history, ...ACCOUNT_ROWS_ELSEWHERE.diag].filter(t => hasTable(db, t));
  // the other files holding per-account rows; an account delete leaves a tombstone until they are clean
  const elsewhere: Array<{ name: 'history' | 'diag'; db: Db }> = [];
  if (opts.history && opts.history !== db) elsewhere.push({ name: 'history', db: opts.history });
  if (opts.diag && opts.diag !== db) elsewhere.push({ name: 'diag', db: opts.diag });
  const tombstones = hasTable(db, 'account_tombstones');

  /** Removes the account's rows from each pending file; clears the tombstone when all are done. True = clean. */
  const cleanup = (id: string): boolean => {
    if (!tombstones) return true;
    const row = db.prepare('SELECT pending FROM account_tombstones WHERE account_id = ?').get(id) as { pending: string } | undefined;
    if (!row) return true;
    let pending: string[];
    try { pending = (JSON.parse(row.pending) as unknown[]).map(String); } catch { pending = ['history', 'diag']; }
    const left: string[] = [];
    for (const name of pending) {
      const target = elsewhere.find(f => f.name === name)?.db;
      if (!target) continue; // no separate file of that name here: its tables are in `db`, cleared with the delete
      try {
        target.exec('BEGIN');
        try {
          for (const t of ACCOUNT_ROWS_ELSEWHERE[name as 'history' | 'diag']) {
            if (hasTable(target, t)) target.prepare(`DELETE FROM ${t} WHERE account_id = ?`).run(id);
          }
          target.exec('COMMIT');
        } catch (e) { target.exec('ROLLBACK'); throw e; }
      } catch (e) {
        left.push(name);
        log.db.warn('rows of a deleted account could not be removed yet; retried before the id is used again and by the daily sweep', { account: id, db: name, error: e instanceof Error ? e.name : 'error' });
      }
    }
    if (left.length) db.prepare('UPDATE account_tombstones SET pending = ? WHERE account_id = ?').run(JSON.stringify(left), id);
    else db.prepare('DELETE FROM account_tombstones WHERE account_id = ?').run(id);
    return left.length === 0;
  };
  const getStmt = db.prepare('SELECT * FROM accounts WHERE id = ?');
  const get = (id: string): Account | null => {
    const r = getStmt.get(id) as Row | undefined;
    return r ? toAccount(r) : null;
  };

  return {
    list(): Account[] {
      return (db.prepare('SELECT * FROM accounts ORDER BY id').all() as unknown as Row[]).map(toAccount);
    },

    get,

    create(input: AccountCreate): Account {
      const tls: TlsMode = input.tls ?? 'implicit';
      const a = {
        id: input.id,
        name: input.name,
        host: input.host.trim().toLowerCase(),
        port: input.port ?? defaultPort(tls),
        tls,
        tls_verify: input.tls_verify ?? true,
        username: input.username,
        enabled: input.enabled ?? true,
        allow_writes: input.allow_writes ?? false,
        poll_interval_sec: input.poll_interval_sec ?? DEFAULT_POLL_INTERVAL_SEC,
      };
      check(a);
      // a deleted account of the same id whose rows elsewhere are not gone yet: clean first, refuse if that fails
      if (!cleanup(a.id)) throw new MailError('conflict', TOMBSTONE_PENDING_MESSAGE, { retryable: true });
      const t = ts();
      try {
        db.prepare(`INSERT INTO accounts (id, name, host, port, tls, tls_verify, username, auth_type, enabled, allow_writes, poll_interval_sec, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'password', ?, ?, ?, ?, ?)`)
          .run(a.id, a.name, a.host, a.port, a.tls, a.tls_verify ? 1 : 0, a.username, a.enabled ? 1 : 0, a.allow_writes ? 1 : 0, a.poll_interval_sec, t, t);
      } catch (e) {
        if (/UNIQUE|PRIMARY KEY/i.test(String((e as Error)?.message))) throw new MailError('conflict', 'an account with this id already exists');
        throw e;
      }
      return get(a.id)!;
    },

    update(id: string, patch: AccountPatch): Account {
      const cur = get(id);
      if (!cur) throw new MailError('account_not_found', 'account not found');
      const tls = patch.tls ?? cur.tls;
      const next = {
        id,
        name: patch.name ?? cur.name,
        host: patch.host !== undefined ? patch.host.trim().toLowerCase() : cur.host,
        // switching tls without a port moves a default port along with it
        port: patch.port ?? (patch.tls && patch.tls !== cur.tls && cur.port === defaultPort(cur.tls) ? defaultPort(tls) : cur.port),
        tls,
        tls_verify: patch.tls_verify ?? cur.tls_verify,
        username: patch.username ?? cur.username,
        enabled: patch.enabled ?? cur.enabled,
        allow_writes: patch.allow_writes ?? cur.allow_writes,
        poll_interval_sec: patch.poll_interval_sec ?? cur.poll_interval_sec,
      };
      check(next);
      db.prepare(`UPDATE accounts SET name = ?, host = ?, port = ?, tls = ?, tls_verify = ?, username = ?, enabled = ?, allow_writes = ?,
                  poll_interval_sec = ?, updated_at = ? WHERE id = ?`)
        .run(next.name, next.host, next.port, next.tls, next.tls_verify ? 1 : 0, next.username, next.enabled ? 1 : 0, next.allow_writes ? 1 : 0,
          next.poll_interval_sec, ts(), id);
      return get(id)!;
    },

    remove(id: string): boolean {
      db.exec('BEGIN');
      try {
        // ON DELETE CASCADE covers these with foreign_keys on; the explicit deletes keep it true without it
        db.prepare('DELETE FROM webhook_deliveries WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM webhook_cursors WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM webhooks WHERE account_id = ?').run(id);
        // per-account tables of the other files that live in THIS connection (one connection holding every table)
        for (const t of [...ACCOUNT_ROWS_ELSEWHERE.history, ...ACCOUNT_ROWS_ELSEWHERE.diag]) {
          if (localElsewhere.includes(t)) db.prepare(`DELETE FROM ${t} WHERE account_id = ?`).run(id);
        }
        db.prepare('DELETE FROM rule_cursors WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM rules WHERE account_id = ?').run(id);
        const n = Number(db.prepare('DELETE FROM accounts WHERE id = ?').run(id).changes);
        // the durable marker, in THIS transaction: the rows in the other files go after it (cleanup), and until they
        // are gone the id cannot be created again
        if (n > 0 && tombstones && elsewhere.length) {
          db.prepare('INSERT INTO account_tombstones (account_id, deleted_at, pending) VALUES (?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET deleted_at = excluded.deleted_at, pending = excluded.pending')
            .run(id, ts(), JSON.stringify(elsewhere.map(f => f.name)));
        }
        db.exec('COMMIT');
        if (n > 0) cleanup(id);
        return n > 0;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },

    sweepTombstones(): { cleaned: number; pending: number } {
      if (!tombstones) return { cleaned: 0, pending: 0 };
      const ids = (db.prepare('SELECT account_id FROM account_tombstones ORDER BY deleted_at LIMIT 1000').all() as Array<{ account_id: string }>).map(r => r.account_id);
      let cleaned = 0;
      for (const id of ids) if (cleanup(id)) cleaned++;
      return { cleaned, pending: ids.length - cleaned };
    },

    noteOk(id: string): void {
      db.prepare('UPDATE accounts SET last_ok_at = ?, last_error = NULL, last_error_at = NULL WHERE id = ?').run(ts(), id);
    },

    noteError(id: string, code: ErrorCode): void {
      db.prepare('UPDATE accounts SET last_error = ?, last_error_at = ? WHERE id = ?').run(code, ts(), id);
    },
  };
}
