/**
 * The rule engine (docs/SCOPE.md §7). Polls, never IDLE.
 *
 * Per eligible account (enabled, and in rules.accountsWithEnabledRules()) every
 * max(account.poll_interval_sec, config.rules.minPollSec) seconds:
 *   for each source folder of the account's enabled rules
 *     folderStatus → cursor (a new cursor, or a changed UIDVALIDITY, starts at UIDNEXT - 1: never acts on mail
 *     that was already there) → listSince(cursor, maxPerPoll, headers the rules read) → per message, the rules
 *     in (priority, id) order; `stop` ends further rules for that message, a done `move` too (the message is
 *     gone from the folder).
 *
 * Every mailbox call goes through MailService with the engine's own principal and `via: 'rules'`, so every write
 * gate applies. A gated write (writes_disabled / account_writes_disabled) is recorded as `skipped_writes_off`
 * and the cursor still advances. A retryable failure (mailbox_unavailable, timeout, rate_limited) stops the poll
 * WITHOUT advancing the cursor past that message; any other failure is recorded as `failed` and the cursor
 * advances. One rule_runs row per (rule, message) match (a log; never read here).
 *
 * Idempotency lives in rule_applied (RuleStore.getProgress / setProgress), never in the pruned rule_runs log: before
 * a live rule's first action a marker with 0 done is written, after EACH action returns it holds the number done.
 * On the re-read after a retryable failure a rule whose marker covers all its actions is skipped, a rule part-way
 * resumes after its last completed action. At-least-once per action: if the process dies between a mailbox call
 * returning and the marker write, that one action runs again — harmless for flags and move (a moved message is gone
 * from the folder); a resumed `copy` first looks for the Message-ID in the destination and is skipped when present.
 * The markers of a message go when the cursor passes it.
 *
 * Logs: account id, rule id, counts, UIDs, codes — never subjects, addresses or folder names.
 */
import { withRun } from '../diagnose/context.js';
import { log } from '../log.js';
import {
  isMailError, RULES_PRINCIPAL_SUB, type AccountStore, type CallOptions, type Config, type ErrorCode, type MailService,
  type MessageSummary, type Principal, type Rule, type RuleAction, type RuleEngine, type RuleRunOutcome, type RuleStore, type PollerDetail,
} from '../types.js';
import { evaluateRule, headersNeeded } from './matcher.js';
import { headerNameOf, MAX_HEADER_FIELDS_PER_FOLDER } from './schema.js';
import { clipText, RUN_SUBJECT_MAX } from './store.js';

export const RULES_PRINCIPAL: Principal = Object.freeze({
  kind: 'api_key',
  name: 'rules',
  sub: RULES_PRINCIPAL_SUB,
  role: 'write',
  accounts: null,
  groups: [],
  scopes: [],
  clientId: '',
}) as Principal;

const CALL: CallOptions = Object.freeze({ via: 'rules' }) as CallOptions;

const WRITES_OFF: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['writes_disabled', 'account_writes_disabled']);

export interface RuleEngineDeps {
  config: Pick<Config, 'rules'>;
  accounts: Pick<AccountStore, 'get' | 'list'>;
  rules: RuleStore;
  mail: Pick<MailService, 'folderStatus' | 'listSince' | 'listMessages' | 'move' | 'copy' | 'setFlags'>;
  /** Clock for age_minutes and due times (tests). Default Date.now. */
  now?: () => number;
  /** Scheduler tick in ms (how often the account set is re-read). Default min(5000, minPollSec * 1000). */
  tickMs?: number;
}

interface AccountState {
  last_poll_at: string | null;
  last_code: ErrorCode | null;
  nextDueAt: number;
}

type ListedMessage = MessageSummary & { headers: Record<string, string[]> };

/** Thrown inside a poll to end it early; the cursor stays where the last fully handled message left it. */
class StopPoll extends Error {
  constructor(readonly code: ErrorCode, readonly matches: number) { super('stop poll'); }
}

function codeOf(e: unknown): ErrorCode {
  return isMailError(e) ? e.code : 'internal';
}

function isRetryable(e: unknown): boolean {
  return isMailError(e) && e.retryable;
}

export function createRuleEngine(deps: RuleEngineDeps): RuleEngine {
  const { config, accounts, rules, mail } = deps;
  const now = deps.now ?? Date.now;
  const tickMs = Math.max(10, deps.tickMs ?? Math.min(5000, Math.max(1, config.rules.minPollSec) * 1000));
  const maxPerPoll = Math.max(1, Math.trunc(config.rules.maxPerPoll) || 1);

  const states = new Map<string, AccountState>();
  /** account\u0000folder pairs currently over the header cap (one warn line per transition, not per poll). */
  const overHeaderCap = new Set<string>();
  const running = new Map<string, Promise<number>>();
  let timer: NodeJS.Timeout | null = null;
  let started = false;
  let stopping: Promise<void> | null = null;

  /** Per account → folder: what the last poll saw (GET /diagnose/state; folder names never leave in clear). */
  const progress = new Map<string, Map<string, { uidvalidity: number | null; uidnext: number | null; last_poll_at: string | null; last_code: ErrorCode | null }>>();
  let lastTickAt: string | null = null;
  function progressOf(accountId: string, folder: string): { uidvalidity: number | null; uidnext: number | null; last_poll_at: string | null; last_code: ErrorCode | null } {
    let m = progress.get(accountId);
    if (!m) { m = new Map(); progress.set(accountId, m); }
    let p = m.get(folder);
    if (!p) { p = { uidvalidity: null, uidnext: null, last_poll_at: null, last_code: null }; m.set(folder, p); }
    return p;
  }

  function stateOf(accountId: string): AccountState {
    let s = states.get(accountId);
    if (!s) { s = { last_poll_at: null, last_code: null, nextDueAt: 0 }; states.set(accountId, s); }
    return s;
  }

  /** True when a message with this Message-ID is already in `folder` (the resumed-copy check). */
  async function alreadyIn(accountId: string, folder: string, messageId: string): Promise<boolean> {
    const page = await mail.listMessages(RULES_PRINCIPAL, accountId, { folder, limit: 1, message_id: messageId }, CALL);
    return page.messages.length > 0;
  }

  /**
   * Applies `actions` from index `start` in order. After each action returns, `progress(i + 1)` stores the marker
   * and the action is pushed onto `done` (so a failure leaves what was done). `resumed`: the rule already started
   * on this message on an earlier poll — a `copy` at the resume point first checks the destination.
   */
  async function applyActions(rule: Rule, msg: ListedMessage, actions: RuleAction[], start: number, resumed: boolean, done: RuleAction[], progress: (n: number) => void): Promise<{ moved: boolean }> {
    let moved = false;
    const expect = msg.message_id ?? undefined;
    for (let i = start; i < actions.length; i++) {
      const a = actions[i];
      let skipped = false;
      switch (a.type) {
        case 'move':
          await mail.move(RULES_PRINCIPAL, rule.account_id, msg.id, a.folder, expect, CALL);
          moved = true;
          break;
        case 'copy':
          if (resumed && i === start && expect && await alreadyIn(rule.account_id, a.folder, expect)) {
            skipped = true;
            log.rules.info('resumed copy skipped: the message is already in the destination', { account: rule.account_id, rule: rule.id, uid: msg.ref.uid, action: i });
            break;
          }
          await mail.copy(RULES_PRINCIPAL, rule.account_id, msg.id, a.folder, expect, CALL);
          break;
        case 'add_flags':
          await mail.setFlags(RULES_PRINCIPAL, rule.account_id, msg.id, a.flags, [], expect, CALL);
          break;
        case 'remove_flags':
          await mail.setFlags(RULES_PRINCIPAL, rule.account_id, msg.id, [], a.flags, expect, CALL);
          break;
        case 'mark_seen':
          await mail.setFlags(RULES_PRINCIPAL, rule.account_id, msg.id, ['\\Seen'], [], expect, CALL);
          break;
      }
      progress(i + 1);
      if (!skipped) done.push(a);
      if (moved) break;
    }
    return { moved };
  }

  /**
   * Runs the folder's rules on one message. Returns the number of matches. Throws StopPoll after recording a
   * retryable failure (the caller must not advance the cursor past this message).
   */
  async function handleMessage(accountId: string, folder: string, folderRules: Rule[], msg: ListedMessage, nowMs: number): Promise<number> {
    let matches = 0;
    const subject = clipText(msg.subject ?? '', RUN_SUBJECT_MAX);
    const { uidvalidity, uid } = msg.ref;
    const record = (rule: Rule, outcome: RuleRunOutcome, actions: RuleAction[], code: ErrorCode | null, actionsDone?: number): void => {
      rules.recordRun({ rule_id: rule.id, account_id: accountId, folder, uidvalidity, uid, message_id: msg.message_id, subject, outcome, actions, code },
        actionsDone === undefined ? {} : { actionsDone });
    };
    for (const rule of folderRules) {
      const r = evaluateRule(rule, msg, nowMs);
      if (!r.matched) continue;
      const progress = rule.mode === 'live' ? rules.getProgress(rule.id, accountId, folder, uidvalidity, uid) : null;
      if (progress !== null && progress >= r.actions.length) {
        // Applied on an earlier poll that stopped at a later rule (retryable failure): never act twice
        log.rules.debug('rule already applied to this message: skipped', { account: accountId, rule: rule.id, uid });
        if (rule.stop) break;
        continue;
      }
      matches++;
      if (rule.mode !== 'live') {
        record(rule, 'dry_run', r.actions, null);
        log.rules.debug('rule matched (dry run)', { account: accountId, rule: rule.id, uid: msg.ref.uid, actions: r.actions.length });
        if (rule.stop) break;
        continue;
      }
      let moved = false;
      const done: RuleAction[] = [];
      const start = progress ?? 0;
      try {
        // the marker before the first action: a re-read of this message knows the rule already started on it
        if (progress === null) rules.setProgress(rule.id, accountId, folder, uidvalidity, uid, 0);
        else log.rules.info('rule resumed after its last completed action', { account: accountId, rule: rule.id, uid, from_action: start });
        moved = (await applyActions(rule, msg, r.actions, start, progress !== null, done, n => rules.setProgress(rule.id, accountId, folder, uidvalidity, uid, n))).moved;
        record(rule, 'applied', done, null, r.actions.length);
        log.rules.info('rule applied', { account: accountId, rule: rule.id, uid, actions: done.length });
      } catch (e) {
        const code = codeOf(e);
        if (WRITES_OFF.has(code)) {
          // Nothing was written (a write gate refuses before any IMAP call): record what WOULD have been done.
          record(rule, 'skipped_writes_off', r.actions, code);
          log.rules.info('rule action skipped: writes are off', { account: accountId, rule: rule.id, uid: msg.ref.uid, code });
        } else {
          // `actions` of a failed run = the actions completed before the failure (possibly none).
          record(rule, 'failed', done, code);
          if (!isMailError(e)) log.rules.error('rule action failed unexpectedly', { account: accountId, rule: rule.id, uid: msg.ref.uid, code });
          else log.rules.warn('rule action failed', { account: accountId, rule: rule.id, uid: msg.ref.uid, code, retryable: isRetryable(e) });
          if (isRetryable(e)) throw new StopPoll(code, matches);
        }
      }
      if (moved || rule.stop) break;
    }
    return matches;
  }

  /**
   * The rules to run and the headers to fetch. Over the header cap (rules stored before the cap existed, or a
   * direct DB edit) listSince would refuse every poll and the cursor would never move: the header-dependent
   * rules are skipped instead (one warn line), the others still run.
   */
  function planFolder(accountId: string, folder: string, folderRules: Rule[]): { run: Rule[]; headers: string[] } {
    const headers = headersNeeded(folderRules);
    const key = `${accountId}\u0000${folder}`;
    if (headers.length <= MAX_HEADER_FIELDS_PER_FOLDER) {
      overHeaderCap.delete(key);
      return { run: folderRules, headers };
    }
    const run = folderRules.filter(r => !r.match.conditions.some(c => headerNameOf(c.field) !== null));
    if (!overHeaderCap.has(key)) {
      overHeaderCap.add(key);
      log.rules.warn('rules of a folder read too many headers: header rules skipped', {
        account: accountId, headers: headers.length, max: MAX_HEADER_FIELDS_PER_FOLDER, skipped_rules: folderRules.filter(r => !run.includes(r)).map(r => r.id),
      });
    }
    return { run, headers: [] };
  }

  async function pollFolder(accountId: string, folder: string, allRules: Rule[]): Promise<{ matches: number; code: ErrorCode | null }> {
    const { run: folderRules, headers } = planFolder(accountId, folder, allRules);
    const status = await mail.folderStatus(RULES_PRINCIPAL, accountId, folder, CALL);
    const prog = progressOf(accountId, folder);
    prog.uidvalidity = status.uidvalidity;
    prog.uidnext = status.uidnext;
    const startAt = Math.max(0, status.uidnext - 1);
    const cursor = rules.getCursor(accountId, folder);
    if (!cursor) {
      rules.setCursor(accountId, folder, status.uidvalidity, startAt);
      log.rules.info('rule cursor created', { account: accountId, uid: startAt });
      return { matches: 0, code: null };
    }
    if (cursor.uidvalidity !== status.uidvalidity) {
      rules.setCursor(accountId, folder, status.uidvalidity, startAt);
      log.rules.warn('folder UIDVALIDITY changed: rule cursor reset', { account: accountId, uid: startAt });
      return { matches: 0, code: null };
    }
    if (startAt <= cursor.last_uid) return { matches: 0, code: null };

    const listed = await mail.listSince(RULES_PRINCIPAL, accountId, folder, cursor.last_uid, maxPerPoll, headers, CALL);
    const msgs = [...listed].filter(m => m.ref.uid > cursor.last_uid).sort((a, b) => a.ref.uid - b.ref.uid).slice(0, maxPerPoll);
    if (msgs.some(m => m.ref.uidvalidity !== cursor.uidvalidity)) {
      // The folder was recreated between the status and the fetch: reset as for a changed UIDVALIDITY.
      const fresh = await mail.folderStatus(RULES_PRINCIPAL, accountId, folder, CALL);
      rules.setCursor(accountId, folder, fresh.uidvalidity, Math.max(0, fresh.uidnext - 1));
      log.rules.warn('folder UIDVALIDITY changed: rule cursor reset', { account: accountId, uid: Math.max(0, fresh.uidnext - 1) });
      return { matches: 0, code: null };
    }

    let matches = 0;
    const nowMs = now();
    for (const msg of msgs) {
      if (stopping) break;
      try {
        matches += await handleMessage(accountId, folder, folderRules, msg, nowMs);
      } catch (e) {
        if (e instanceof StopPoll) {
          matches += e.matches;
          log.rules.warn('rule poll stopped: cursor held', { account: accountId, uid: msg.ref.uid, code: e.code });
          return { matches, code: e.code };
        }
        throw e;
      }
      rules.setCursor(accountId, folder, cursor.uidvalidity, msg.ref.uid);
    }
    if (msgs.length) log.rules.debug('rule folder polled', { account: accountId, messages: msgs.length, matches, last_uid: msgs[msgs.length - 1].ref.uid });
    return { matches, code: null };
  }

  async function doPoll(accountId: string): Promise<number> {
    const st = stateOf(accountId);
    const account = accounts.get(accountId);
    if (!account || !account.enabled) return 0;
    const enabled = rules.list(accountId).filter(r => r.enabled);
    if (enabled.length === 0) return 0;

    const byFolder = new Map<string, Rule[]>();
    for (const r of enabled) {
      const list = byFolder.get(r.folder) ?? [];
      list.push(r);
      byFolder.set(r.folder, list);
    }
    let matches = 0;
    let lastCode: ErrorCode | null = null;
    for (const [folder, list] of byFolder) {
      if (stopping) break;
      list.sort((a, b) => a.priority - b.priority || a.id - b.id);
      try {
        const res = await pollFolder(accountId, folder, list);
        matches += res.matches;
        Object.assign(progressOf(accountId, folder), { last_poll_at: new Date(now()).toISOString(), last_code: res.code });
        if (res.code) { lastCode = res.code; break; }
      } catch (e) {
        lastCode = codeOf(e);
        Object.assign(progressOf(accountId, folder), { last_poll_at: new Date(now()).toISOString(), last_code: lastCode });
        if (!isMailError(e)) log.rules.error('rule poll failed unexpectedly', { account: accountId, code: lastCode });
        else log.rules.warn('rule poll failed', { account: accountId, code: lastCode });
        if (isRetryable(e)) break; // the mailbox is unreachable: other folders will fail the same way
      }
    }
    st.last_poll_at = new Date(now()).toISOString();
    st.last_code = lastCode;
    return matches;
  }

  function pollAccount(accountId: string): Promise<number> {
    if (running.has(accountId)) return Promise.resolve(0);
    const p = withRun('rules', () => doPoll(accountId)).catch(e => {
      // doPoll catches mailbox errors itself; this is a store / programming error.
      log.rules.error('rule poll crashed', { account: accountId, code: codeOf(e) });
      stateOf(accountId).last_code = codeOf(e);
      return 0;
    }).finally(() => { running.delete(accountId); });
    running.set(accountId, p);
    return p;
  }

  function eligibleAccounts(): Array<{ id: string; intervalMs: number }> {
    let withRules: Set<string>;
    try { withRules = new Set(rules.accountsWithEnabledRules()); } catch (e) {
      log.rules.error('rule engine could not read rules', { code: codeOf(e) });
      return [];
    }
    const out: Array<{ id: string; intervalMs: number }> = [];
    for (const id of withRules) {
      const a = accounts.get(id);
      if (!a || !a.enabled) continue;
      out.push({ id, intervalMs: Math.max(a.poll_interval_sec, config.rules.minPollSec, 1) * 1000 });
    }
    return out;
  }

  function tick(): void {
    if (!started || stopping) return;
    const t = now();
    lastTickAt = new Date(t).toISOString();
    for (const { id, intervalMs } of eligibleAccounts()) {
      const st = stateOf(id);
      if (running.has(id) || t < st.nextDueAt) continue;
      st.nextDueAt = t + intervalMs;
      void pollAccount(id);
    }
    schedule();
  }

  function schedule(): void {
    if (!started || stopping) return;
    timer = setTimeout(tick, tickMs);
    timer.unref();
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopping = null;
      log.rules.info('rule engine started', { tick_ms: tickMs, max_per_poll: maxPerPoll });
      // First tick soon (not synchronously, so start() never throws from a store error).
      timer = setTimeout(tick, 0);
      timer.unref();
    },

    async stop() {
      if (!started) { await Promise.allSettled([...running.values()]); return; }
      if (stopping) return stopping;
      if (timer) { clearTimeout(timer); timer = null; }
      stopping = (async () => {
        await Promise.allSettled([...running.values()]);
        started = false;
        stopping = null;
        log.rules.info('rule engine stopped');
      })();
      return stopping;
    },

    pollAccount,

    state() {
      const out: Record<string, { last_poll_at: string | null; last_code: ErrorCode | null }> = {};
      for (const [id, s] of states) out[id] = { last_poll_at: s.last_poll_at, last_code: s.last_code };
      return { running: started && !stopping, accounts: out };
    },
    detail() {
      const accountsOut: PollerDetail['accounts'] = {};
      for (const id of new Set([...states.keys(), ...progress.keys()])) {
        const st = states.get(id);
        const folders: PollerDetail['accounts'][string]['folders'] = {};
        for (const [folder, p] of progress.get(id) ?? []) {
          let cursorUid: number | null;
          try { cursorUid = rules.getCursor(id, folder)?.last_uid ?? null; } catch { cursorUid = null; }
          folders[folder] = { ...p, cursor_uid: cursorUid };
        }
        accountsOut[id] = { next_due_at: st && st.nextDueAt ? new Date(st.nextDueAt).toISOString() : null, in_flight: running.has(id), folders };
      }
      return { tick_ms: tickMs, last_tick_at: lastTickAt, accounts: accountsOut };
    },
  };
}
