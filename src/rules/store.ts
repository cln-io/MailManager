/**
 * Rules, rule cursors, rule runs and the engine's progress markers in SQLite (tables in src/db.ts,
 * docs/SCOPE.md §7 / §9).
 *
 * rule_runs is a pruned LOG (a view for people); nothing here decides on it. The engine's idempotency marker is
 * rule_applied (getProgress / setProgress, written with the 'applied' run in one transaction), deleted when the
 * cursor passes the message (setCursor), when the rule's actions or folder change (update), and by the FKs when
 * the rule or the account goes.
 *
 * The JSON columns (`rules.match`, `rules.actions`, `rule_runs.actions`) are validated on read with the same
 * schemas the REST routes use (src/rules/schema.ts). A row that does not validate is skipped with one log line
 * (rule id / run id only) and never thrown: one corrupt row must not take the engine or a list view down.
 */
import { createCapGuard, DEFAULT_RULE_RUNS_MAX_ROWS } from '../db.js';
import { log } from '../log.js';
import { ERROR_STATUS, MailError, type Db, type ErrorCode, type Rule, type RuleCreate, type RulePatch, type RuleRun, type RuleRunOutcome, type RuleStore } from '../types.js';
import { headersNeeded } from './matcher.js';
import { actionsSchema, HEADER_CAP_MESSAGE, matchSchema, MAX_HEADER_FIELDS_PER_FOLDER, parseRuleCreate, parseRulePatch, runActionsSchema } from './schema.js';

export const RUN_SUBJECT_MAX = 200;
/** RFC 5322 line limit: a real Message-ID is never longer; the cut only bounds a hostile header. */
export const RUN_MESSAGE_ID_MAX = 998;
export const RUNS_MAX_LIMIT = 200;

const OUTCOMES: ReadonlySet<string> = new Set<RuleRunOutcome>(['applied', 'dry_run', 'skipped_writes_off', 'failed']);

interface RuleRow {
  id: number;
  account_id: string;
  name: string;
  enabled: number;
  priority: number;
  folder: string;
  match: string;
  actions: string;
  stop: number;
  mode: string;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: number;
  at: string;
  rule_id: number;
  account_id: string;
  folder: string;
  uidvalidity: number | null;
  uid: number;
  message_id: string | null;
  subject: string;
  outcome: string;
  actions: string;
  code: string | null;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Clip to `max` code points (never splits a surrogate pair). */
export function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  const cps = Array.from(s);
  return cps.length <= max ? s : cps.slice(0, max).join('');
}

function rowToRule(row: RuleRow): Rule | null {
  const match = matchSchema.safeParse(parseJson(row.match));
  const actions = actionsSchema.safeParse(parseJson(row.actions));
  if (!match.success || !actions.success || (row.mode !== 'dry_run' && row.mode !== 'live')) {
    log.rules.warn('rule row skipped: stored JSON does not validate', { account: row.account_id, rule: row.id, bad: !match.success ? 'match' : !actions.success ? 'actions' : 'mode' });
    return null;
  }
  return {
    id: Number(row.id),
    account_id: row.account_id,
    name: row.name,
    enabled: row.enabled === 1,
    priority: Number(row.priority),
    folder: row.folder,
    match: match.data,
    actions: actions.data,
    stop: row.stop === 1,
    mode: row.mode,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToRun(row: RunRow): RuleRun | null {
  const actions = runActionsSchema.safeParse(parseJson(row.actions));
  const codeOk = row.code === null || Object.hasOwn(ERROR_STATUS, row.code);
  if (!actions.success || !OUTCOMES.has(row.outcome) || !codeOk) {
    log.rules.warn('rule run row skipped: stored row does not validate', { account: row.account_id, rule: row.rule_id, run: row.id });
    return null;
  }
  return {
    id: Number(row.id),
    at: row.at,
    rule_id: Number(row.rule_id),
    account_id: row.account_id,
    folder: row.folder,
    uidvalidity: row.uidvalidity === null || row.uidvalidity === undefined ? null : Number(row.uidvalidity),
    uid: Number(row.uid),
    message_id: row.message_id,
    subject: row.subject,
    outcome: row.outcome as RuleRunOutcome,
    actions: actions.data,
    code: row.code as ErrorCode | null,
  };
}

function isFkError(e: unknown): boolean {
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  return errcode === 787 || (e instanceof Error && /FOREIGN KEY constraint failed/i.test(e.message));
}

/**
 * Refuses a save that would leave the enabled rules of `folder` reading more than MAX_HEADER_FIELDS_PER_FOLDER
 * distinct headers (the engine could not fetch them; SCOPE §7). `others` = the account's other stored rules.
 */
function assertHeaderCap(others: Rule[], next: Pick<Rule, 'enabled' | 'folder' | 'match'>): void {
  if (!next.enabled) return;
  const folderRules = others.filter(r => r.enabled && r.folder === next.folder);
  if (headersNeeded([...folderRules, next]).length > MAX_HEADER_FIELDS_PER_FOLDER) throw new MailError('invalid_argument', HEADER_CAP_MESSAGE);
}

export interface RuleStoreOptions {
  /** Newest rule_runs rows kept by the inline cap guard (0 = no cap); default DEFAULT_RULE_RUNS_MAX_ROWS. */
  maxRuns?: number;
  /** history.db (rule_runs); default `db` (one connection holding every table, tests). */
  history?: Db;
}

export function createRuleStore(db: Db, opts: RuleStoreOptions = {}): RuleStore {
  const hdb = opts.history ?? db;
  // rule_runs row cap (docs/SCOPE.md §9): every CAP_CHECK_EVERY inserts only the newest rows are kept
  const runsCapGuard = createCapGuard(hdb, 'rule_runs', opts.maxRuns ?? DEFAULT_RULE_RUNS_MAX_ROWS);
  const qList = db.prepare('SELECT * FROM rules WHERE account_id = ? ORDER BY priority, id');
  const qGet = db.prepare('SELECT * FROM rules WHERE account_id = ? AND id = ?');
  const qInsert = db.prepare(`INSERT INTO rules (account_id, name, enabled, priority, folder, match, actions, stop, mode, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const qUpdate = db.prepare(`UPDATE rules SET name = ?, enabled = ?, priority = ?, folder = ?, match = ?, actions = ?, stop = ?, mode = ?, updated_at = ?
    WHERE account_id = ? AND id = ?`);
  const qAccountExists = db.prepare('SELECT 1 AS ok FROM accounts WHERE id = ?');
  const qDelete = db.prepare('DELETE FROM rules WHERE account_id = ? AND id = ?');
  const qEnabledAccounts = db.prepare('SELECT DISTINCT account_id FROM rules WHERE enabled = 1 ORDER BY account_id');
  const qGetCursor = db.prepare('SELECT uidvalidity, last_uid FROM rule_cursors WHERE account_id = ? AND folder = ?');
  const qSetCursor = db.prepare(`INSERT INTO rule_cursors (account_id, folder, uidvalidity, last_uid, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (account_id, folder) DO UPDATE SET uidvalidity = excluded.uidvalidity, last_uid = excluded.last_uid, updated_at = excluded.updated_at`);
  const qAccountCreated = db.prepare('SELECT created_at FROM accounts WHERE id = ?');
  const qInsertRun = hdb.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uidvalidity, uid, message_id, subject, outcome, actions, code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const qGetProgress = db.prepare(`SELECT actions_done FROM rule_applied
    WHERE account_id = ? AND folder = ? AND uidvalidity = ? AND uid = ? AND rule_id = ?`);
  const qSetProgress = db.prepare(`INSERT INTO rule_applied (account_id, folder, uidvalidity, uid, rule_id, actions_done, at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (account_id, folder, uidvalidity, uid, rule_id) DO UPDATE SET actions_done = excluded.actions_done, at = excluded.at`);
  // the cursor passed these messages (or UIDVALIDITY reset it): their markers are no longer needed
  const qClearPassed = db.prepare('DELETE FROM rule_applied WHERE account_id = ? AND folder = ? AND (uidvalidity <> ? OR uid <= ?)');
  const qClearRule = db.prepare('DELETE FROM rule_applied WHERE rule_id = ?');

  /** Runs `fn` in one transaction (or inside the caller's). */
  const tx = (fn: () => void): void => {
    if ((db as { isTransaction?: boolean }).isTransaction) { fn(); return; }
    db.exec('BEGIN');
    try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  const store: RuleStore = {
    list(accountId) {
      const rows = qList.all(accountId) as unknown as RuleRow[];
      const out: Rule[] = [];
      for (const row of rows) {
        const r = rowToRule(row);
        if (r) out.push(r);
      }
      return out;
    },

    get(accountId, id) {
      const row = qGet.get(accountId, id) as unknown as RuleRow | undefined;
      return row ? rowToRule(row) : null;
    },

    create(accountId, input: RuleCreate) {
      const r = parseRuleCreate(input);
      if (!qAccountExists.get(accountId)) throw new MailError('account_not_found', 'account not found');
      assertHeaderCap(store.list(accountId), { enabled: r.enabled !== false, folder: r.folder ?? 'INBOX', match: r.match });
      const now = new Date().toISOString();
      try {
        const res = qInsert.run(accountId, r.name, r.enabled === false ? 0 : 1, r.priority ?? 100, r.folder ?? 'INBOX',
          JSON.stringify(r.match), JSON.stringify(r.actions), r.stop ? 1 : 0, r.mode ?? 'dry_run', now, now);
        const created = store.get(accountId, Number(res.lastInsertRowid));
        if (!created) throw new MailError('internal', 'rule could not be read back');
        return created;
      } catch (e) {
        if (isFkError(e)) throw new MailError('account_not_found', 'account not found', { cause: e });
        throw e;
      }
    },

    update(accountId, id, patch: RulePatch) {
      const p = parseRulePatch(patch);
      const row = qGet.get(accountId, id) as unknown as RuleRow | undefined;
      if (!row) throw new MailError('rule_not_found', 'rule not found');
      const current = rowToRule(row);
      // A corrupt stored row can be repaired by a patch that supplies BOTH JSON fields; otherwise it stays hidden.
      let base: Pick<Rule, 'name' | 'enabled' | 'priority' | 'folder' | 'match' | 'actions' | 'stop' | 'mode'>;
      if (current) base = current;
      else if (p.match && p.actions) {
        base = { name: row.name, enabled: row.enabled === 1, priority: Number(row.priority), folder: row.folder, match: p.match, actions: p.actions, stop: row.stop === 1, mode: row.mode === 'live' ? 'live' : 'dry_run' };
      } else throw new MailError('rule_not_found', 'rule not found');
      const next = { ...base, ...p };
      assertHeaderCap(store.list(accountId).filter(r => r.id !== id), next);
      const now = new Date().toISOString();
      const nextActions = JSON.stringify(next.actions);
      tx(() => {
        qUpdate.run(next.name, next.enabled ? 1 : 0, next.priority, next.folder, JSON.stringify(next.match), nextActions,
          next.stop ? 1 : 0, next.mode, now, accountId, id);
        // stored progress counts actions of the OLD list (or another folder): it no longer maps; the message is
        // evaluated again from action 0 (docs/SCOPE.md §7)
        if (nextActions !== row.actions || next.folder !== row.folder) qClearRule.run(id);
      });
      const updated = store.get(accountId, id);
      if (!updated) throw new MailError('internal', 'rule could not be read back');
      return updated;
    },

    remove(accountId, id) {
      return Number(qDelete.run(accountId, id).changes) > 0;
    },

    accountsWithEnabledRules() {
      return (qEnabledAccounts.all() as Array<{ account_id: string }>).map(r => r.account_id);
    },

    getCursor(accountId, folder) {
      const row = qGetCursor.get(accountId, folder) as { uidvalidity: number; last_uid: number } | undefined;
      return row ? { uidvalidity: Number(row.uidvalidity), last_uid: Number(row.last_uid) } : null;
    },

    setCursor(accountId, folder, uidvalidity, lastUid) {
      tx(() => {
        qSetCursor.run(accountId, folder, uidvalidity, Math.max(0, lastUid), new Date().toISOString());
        qClearPassed.run(accountId, folder, uidvalidity, Math.max(0, lastUid));
      });
    },

    recordRun(run, opts = {}) {
      const at = new Date().toISOString();
      // The progress marker (config.db, state) commits FIRST, the run row (history.db, a view) after it: they are in
      // different files, and a crash in between may lose one view row, never re-apply an action (docs/SCOPE.md §9)
      if (opts.actionsDone !== undefined && run.uidvalidity !== null && run.uidvalidity !== undefined) {
        qSetProgress.run(run.account_id, run.folder, run.uidvalidity, run.uid, run.rule_id, Math.max(0, Math.trunc(opts.actionsDone)), at);
      }
      qInsertRun.run(at, run.rule_id, run.account_id, run.folder, run.uidvalidity ?? null, run.uid,
        run.message_id === null || run.message_id === undefined ? null : clipText(run.message_id, RUN_MESSAGE_ID_MAX),
        clipText(run.subject ?? '', RUN_SUBJECT_MAX), run.outcome, JSON.stringify(run.actions ?? []), run.code);
      runsCapGuard();
    },

    getProgress(ruleId, accountId, folder, uidvalidity, uid) {
      const row = qGetProgress.get(accountId, folder, uidvalidity, uid, ruleId) as { actions_done: number | bigint } | undefined;
      return row ? Number(row.actions_done) : null;
    },

    setProgress(ruleId, accountId, folder, uidvalidity, uid, actionsDone) {
      qSetProgress.run(accountId, folder, uidvalidity, uid, ruleId, Math.max(0, Math.trunc(actionsDone)), new Date().toISOString());
    },

    listRuns(accountId, opts) {
      const limit = Math.min(RUNS_MAX_LIMIT, Math.max(1, Math.trunc(opts.limit) || 1));
      // defence in depth: rule_runs live in another file than accounts, so a remnant of a deleted account of the
      // same id (its cleanup is guarded by a tombstone) is never shown — only rows since this account was created
      const acc = qAccountCreated.get(accountId) as { created_at?: string } | undefined;
      if (!acc?.created_at) return { runs: [], next_before_id: null };
      const where = ['account_id = ?', 'at >= ?'];
      const args: Array<string | number> = [accountId, acc.created_at];
      if (opts.before_id !== undefined) { where.push('id < ?'); args.push(opts.before_id); }
      if (opts.rule_id !== undefined) { where.push('rule_id = ?'); args.push(opts.rule_id); }
      args.push(limit);
      const rows = hdb.prepare(`SELECT * FROM rule_runs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args) as unknown as RunRow[];
      const out: RuleRun[] = [];
      for (const row of rows) {
        const r = rowToRun(row);
        if (r) out.push(r);
      }
      // A full page of rows READ carries the cursor, even when a corrupt row was skipped from it
      const last = rows.at(-1);
      return { runs: out, next_before_id: rows.length === limit && last ? Number(last.id) : null };
    },
  };
  return store;
}
