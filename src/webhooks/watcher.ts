/**
 * The webhook watcher (docs/WEBHOOKS.md "Detection"). Polls, never IDLE; runs only with MAILMANAGER_WEBHOOKS_ENABLED.
 *
 * Per enabled account with at least one enabled webhook, every max(account.poll_interval_sec,
 * MAILMANAGER_WEBHOOKS_MIN_POLL_SEC) seconds, for each folder its enabled webhooks watch:
 *   folderStatus → its OWN cursor (webhook_cursors; a new cursor, or a changed UIDVALIDITY, starts at UIDNEXT - 1, so
 *   mail already there never fires) → listSince(cursor, MAILMANAGER_WEBHOOKS_MAX_PER_POLL, no headers) → in ONE
 *   transaction one delivery row per (webhook, message) and the cursor moved past the batch (a crash between the two
 *   cannot happen; a re-poll after a crash finds the cursor where the rows are, and the unique key absorbs a repeat).
 *
 * This mirrors the rule engine's cursor walk (src/rules/engine.ts) rather than sharing it: the engine advances its
 * cursor per message after acting, the watcher per batch inside the outbox transaction; a shared helper would have
 * had to carry both shapes.
 *
 * A rule may move a new message out of the folder in the same interval: the webhook still fires if the watcher saw
 * it (the payload's id may then be stale; receivers search by Message-ID). Every read goes through MailService with
 * the watcher's own principal (`system:webhooks`, role read) and `via: 'webhooks'`. One poll at a time per account;
 * timers are unref'd; start / stop are idempotent. Logs: account id, counts, UIDs, codes — never a folder name.
 */
import { withRun } from '../diagnose/context.js';
import { log } from '../log.js';
import {
  isMailError, type AccountStore, type CallOptions, type Config, type ErrorCode, type MailService, type Webhook,
  type WebhookStore, type WebhookWatcher, type PollerDetail,
} from '../types.js';
import { WEBHOOKS_PRINCIPAL } from './sender.js';

const CALL: CallOptions = Object.freeze({ via: 'webhooks' }) as CallOptions;

export interface WebhookWatcherDeps {
  config: Pick<Config, 'webhooks'>;
  accounts: Pick<AccountStore, 'get'>;
  store: WebhookStore;
  mail: Pick<MailService, 'folderStatus' | 'listSince'>;
  now?: () => number;
  tickMs?: number;
}

interface AccountState { last_poll_at: string | null; last_code: ErrorCode | null; nextDueAt: number }

const codeOf = (e: unknown): ErrorCode => (isMailError(e) ? e.code : 'internal');

export function createWebhookWatcher(deps: WebhookWatcherDeps): WebhookWatcher {
  const { accounts, store, mail } = deps;
  const cfg = deps.config.webhooks;
  const now = deps.now ?? Date.now;
  const tickMs = Math.max(10, deps.tickMs ?? Math.min(5000, Math.max(1, cfg.minPollSec) * 1000));
  const maxPerPoll = Math.max(1, Math.trunc(cfg.maxPerPoll) || 1);

  const states = new Map<string, AccountState>();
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

  function stateOf(id: string): AccountState {
    let s = states.get(id);
    if (!s) { s = { last_poll_at: null, last_code: null, nextDueAt: 0 }; states.set(id, s); }
    return s;
  }

  async function pollFolder(accountId: string, folder: string, hooks: Webhook[]): Promise<number> {
    const status = await mail.folderStatus(WEBHOOKS_PRINCIPAL, accountId, folder, CALL);
    const prog = progressOf(accountId, folder);
    prog.uidvalidity = status.uidvalidity;
    prog.uidnext = status.uidnext;
    const startAt = Math.max(0, status.uidnext - 1);
    const cursor = store.getCursor(accountId, folder);
    if (!cursor) {
      store.setCursor(accountId, folder, status.uidvalidity, startAt);
      log.webhooks.info('webhook cursor created', { account: accountId, uid: startAt });
      return 0;
    }
    if (cursor.uidvalidity !== status.uidvalidity) {
      store.setCursor(accountId, folder, status.uidvalidity, startAt);
      log.webhooks.warn('folder UIDVALIDITY changed: webhook cursor reset', { account: accountId, uid: startAt });
      return 0;
    }
    if (startAt <= cursor.last_uid) return 0;

    const listed = await mail.listSince(WEBHOOKS_PRINCIPAL, accountId, folder, cursor.last_uid, maxPerPoll, [], CALL);
    const msgs = listed.filter(m => m.ref.uid > cursor.last_uid).sort((a, b) => a.ref.uid - b.ref.uid).slice(0, maxPerPoll);
    if (!msgs.length) return 0;
    if (msgs.some(m => m.ref.uidvalidity !== cursor.uidvalidity)) {
      const fresh = await mail.folderStatus(WEBHOOKS_PRINCIPAL, accountId, folder, CALL);
      store.setCursor(accountId, folder, fresh.uidvalidity, Math.max(0, fresh.uidnext - 1));
      log.webhooks.warn('folder UIDVALIDITY changed: webhook cursor reset', { account: accountId, uid: Math.max(0, fresh.uidnext - 1) });
      return 0;
    }
    const lastUid = msgs[msgs.length - 1].ref.uid;
    const inserted = store.recordArrivals(accountId, folder, hooks.map(w => w.id),
      msgs.map(m => ({ uidvalidity: m.ref.uidvalidity, uid: m.ref.uid, received_at: m.received_at, size: m.size })), cursor.uidvalidity, lastUid);
    log.webhooks.info('webhook arrivals recorded', { account: accountId, messages: msgs.length, deliveries: inserted, webhooks: hooks.map(w => w.id), first_uid: msgs[0].ref.uid, last_uid: lastUid });
    return inserted;
  }

  async function doPoll(accountId: string): Promise<number> {
    const st = stateOf(accountId);
    const account = accounts.get(accountId);
    if (!account || !account.enabled) return 0;
    const hooks = store.list(accountId).filter(w => w.enabled);
    if (!hooks.length) return 0;
    const byFolder = new Map<string, Webhook[]>();
    for (const w of hooks) byFolder.set(w.folder, [...(byFolder.get(w.folder) ?? []), w]);
    let inserted = 0;
    let lastCode: ErrorCode | null = null;
    for (const [folder, list] of byFolder) {
      if (stopping) break;
      try {
        inserted += await pollFolder(accountId, folder, list);
        Object.assign(progressOf(accountId, folder), { last_poll_at: new Date(now()).toISOString(), last_code: null });
      } catch (e) {
        lastCode = codeOf(e);
        Object.assign(progressOf(accountId, folder), { last_poll_at: new Date(now()).toISOString(), last_code: lastCode });
        if (!isMailError(e)) log.webhooks.error('webhook poll failed unexpectedly', { account: accountId, code: lastCode });
        else log.webhooks.warn('webhook poll failed', { account: accountId, code: lastCode, webhooks: list.map(w => w.id) });
        if (isMailError(e) && e.retryable) break;
      }
    }
    st.last_poll_at = new Date(now()).toISOString();
    st.last_code = lastCode;
    return inserted;
  }

  function pollAccount(accountId: string): Promise<number> {
    const busy = running.get(accountId);
    if (busy) return busy.then(() => 0);
    const p = withRun('webhook_poll', () => doPoll(accountId)).catch(e => {
      log.webhooks.error('webhook poll crashed', { account: accountId, code: codeOf(e) });
      stateOf(accountId).last_code = codeOf(e);
      return 0;
    }).finally(() => { running.delete(accountId); });
    running.set(accountId, p);
    return p;
  }

  function tick(): void {
    if (!started || stopping) return;
    const t = now();
    lastTickAt = new Date(t).toISOString();
    let ids: string[] = [];
    try { ids = store.accountsWithEnabledWebhooks(); } catch (e) {
      log.webhooks.error('webhook watcher could not read webhooks', { code: codeOf(e) });
    }
    for (const id of ids) {
      const a = accounts.get(id);
      if (!a || !a.enabled) continue;
      const st = stateOf(id);
      if (running.has(id) || t < st.nextDueAt) continue;
      st.nextDueAt = t + Math.max(a.poll_interval_sec, cfg.minPollSec, 1) * 1000;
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
      log.webhooks.info('webhook watcher started', { tick_ms: tickMs, max_per_poll: maxPerPoll });
      timer = setTimeout(tick, 0);
      timer.unref();
    },

    async stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!started) { await Promise.allSettled([...running.values()]); return; }
      if (stopping) return stopping;
      stopping = (async () => {
        await Promise.allSettled([...running.values()]);
        started = false;
        stopping = null;
        log.webhooks.info('webhook watcher stopped');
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
          try { cursorUid = store.getCursor(id, folder)?.last_uid ?? null; } catch { cursorUid = null; }
          folders[folder] = { ...p, cursor_uid: cursorUid };
        }
        accountsOut[id] = { next_due_at: st && st.nextDueAt ? new Date(st.nextDueAt).toISOString() : null, in_flight: running.has(id), folders };
      }
      return { tick_ms: tickMs, last_tick_at: lastTickAt, accounts: accountsOut };
    },
  };
}
