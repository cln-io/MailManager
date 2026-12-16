/**
 * GET /api/v1/diagnose/state (docs/DIAGNOSE.md "State"): what the running process is doing right now, in one
 * paste-safe answer. Role admin; a caller limited to an account allow list gets its own accounts only and none of
 * the instance-level sections (scopeState).
 *
 *   process     uptime, event-loop delay, memory, open mailbox connections, how the previous run ended
 *   accounts    per account: connection (connected / failing since / last error code / failures in a row / last
 *               success), and per watched folder (as a keyed folder token, never the name): the cursor, UIDNEXT
 *               at the last poll, lag (messages not yet handled), last and next poll — for the rule engine and the
 *               webhook watcher
 *   rules / watcher / sender   running, last tick, what is in flight, queue depths, oldest pending, and what it is
 *               waiting for in plain words
 *   diagnostics the log history and error log stores (written / dropped), open error groups
 *
 * Every section has `summary` (one sentence) and `next_step` (what to do, or null when nothing is needed). Built field
 * by field from counts, codes, times, ids and keyed tokens; no host, user name, folder name, subject or address.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { buildInfo } from '../build-info.js';
import { dbsOf } from '../db.js';
import type { Deps, ErrorCode, PollerDetail } from '../types.js';
import { errorCounts } from './error-log.js';
import { processTokenizer } from './redact.js';
import { listProcessRuns } from './process-runs.js';
import type { Tokenizer } from './tokens.js';

export interface Section { summary: string; next_step: string | null }

interface FolderView {
  folder: string;
  cursor_uid: number | null;
  uidnext: number | null;
  /** Messages above the cursor at the last poll (UIDNEXT - 1 - cursor), null before the first poll. */
  lag: number | null;
  last_poll_at: string | null;
  last_code: ErrorCode | null;
}

export interface AccountState extends Section {
  id: string;
  enabled: boolean;
  connection: {
    state: 'connected' | 'idle' | 'failing' | 'unknown';
    consecutive_failures: number;
    last_error_code: string | null;
    last_error_at: string | null;
    last_ok_at: string | null;
    last_used_at: string | null;
  };
  rules: { next_poll_at: string | null; in_flight: boolean; folders: FolderView[] } | null;
  webhooks: { next_poll_at: string | null; in_flight: boolean; folders: FolderView[] } | null;
  /** A running mailbox trace (POST /diagnose/accounts/:id/trace), or null. */
  trace: { id: number; expires_at: string; events: number; dropped: number } | null;
}

export interface DiagnoseState {
  generated_at: string;
  summary: string;
  next_step: string | null;
  tokens_stable: boolean;
  process: Section & {
    version: string; git_sha: string | null; pid: number; uptime_s: number; started_at: string;
    event_loop_delay_ms: { mean: number | null; p50: number | null; p99: number | null; max: number | null };
    memory_mib: { rss: number; heap_used: number; heap_total: number; external: number };
    open_mailbox_connections: number;
    previous_run: { state: string; clean: boolean; ended_at: string | null; end_reason: string | null; uptime_s: number; version: string } | null;
  };
  accounts: AccountState[];
  rules: Section & { enabled: boolean; running: boolean; tick_ms: number | null; last_tick_at: string | null; in_flight: number; accounts: number };
  watcher: Section & { enabled: boolean; running: boolean; tick_ms: number | null; last_tick_at: string | null; in_flight: number; accounts: number };
  sender: Section & { running: boolean; tick_ms: number | null; last_pass_at: string | null; last_pass_attempts: number | null; pending: number; held: number; oldest_pending_at: string | null };
  diagnostics: Section & {
    log_history: { enabled: boolean; written: number; dropped: number; queued: number; last_error: string | null } | null;
    error_log: { written: number; dropped: number; pending: number; last_error: string | null } | null;
    errors: { open: number; acknowledged: number; resolved: number } | null;
  };
}

let loop: ReturnType<typeof monitorEventLoopDelay> | null = null;
/** Starts the event-loop delay sampler (idempotent; src/index.ts at startup, else the first state call). */
export function startLoopMonitor(): void {
  if (loop) return;
  loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
}
export function stopLoopMonitor(): void {
  loop?.disable();
  loop = null;
}

const ms = (ns: number): number | null => (Number.isFinite(ns) && ns > 0 ? Math.round(ns / 1e4) / 100 : null);
const mib = (b: number): number => Math.round((b / 1_048_576) * 10) / 10;
const iso = (t: number): string => new Date(t).toISOString();
const ago = (now: number, at: string | null): string => {
  if (!at) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  return s < 120 ? `${s} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

function folders(d: PollerDetail['accounts'][string] | undefined, tk: Tokenizer): FolderView[] {
  return Object.entries(d?.folders ?? {}).map(([name, f]) => ({
    folder: tk.token('folder', name),
    cursor_uid: f.cursor_uid,
    uidnext: f.uidnext,
    lag: f.uidnext !== null && f.cursor_uid !== null ? Math.max(0, f.uidnext - 1 - f.cursor_uid) : null,
    last_poll_at: f.last_poll_at,
    last_code: f.last_code,
  })).sort((a, b) => a.folder.localeCompare(b.folder));
}

export function buildState(deps: Deps, nowMs: number = Date.now(), tk: Tokenizer = processTokenizer()): DiagnoseState {
  startLoopMonitor();
  const now = nowMs;
  const cfg = deps.config;
  const steps: string[] = [];

  // ---- process
  const mem = process.memoryUsage();
  const conns = (() => { try { return deps.mail.connectionStates(); } catch { return {}; } })();
  const open = Object.values(conns).filter(c => c.connected).length;
  let prev: DiagnoseState['process']['previous_run'] = null;
  try {
    const run = deps.diag?.run?.previous ?? listProcessRuns(dbsOf(deps).diag, 2).find(r => r.id !== deps.diag?.run?.id) ?? null;
    if (run) prev = { state: run.state, clean: run.state === 'stopped', ended_at: run.ended_at, end_reason: run.end_reason, uptime_s: run.uptime_s, version: run.version };
  } catch { prev = null; }
  const delay = loop ? { mean: ms(loop.mean), p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max) } : { mean: null, p50: null, p99: null, max: null };
  const slowLoop = (delay.p99 ?? 0) > 200;
  const build = buildInfo();
  const proc: DiagnoseState['process'] = {
    version: build.version, git_sha: build.git_sha, pid: process.pid, uptime_s: Math.round(process.uptime()), started_at: iso(now - process.uptime() * 1000),
    event_loop_delay_ms: delay, memory_mib: { rss: mib(mem.rss), heap_used: mib(mem.heapUsed), heap_total: mib(mem.heapTotal), external: mib(mem.external) },
    open_mailbox_connections: open, previous_run: prev,
    summary: `Up ${Math.round(process.uptime())} s, ${mib(mem.rss)} MiB resident, ${open} open mailbox connection(s)${prev ? `; the previous run ${prev.clean ? 'stopped cleanly' : `did not stop cleanly (${prev.state})`}` : ''}${slowLoop ? '; the event loop is slow (p99 above 200 ms)' : ''}.`,
    next_step: prev && !prev.clean ? 'The previous run ended without a clean shutdown: read GET /api/v1/diagnose/logs/history?until=<its ended_at> and the error log for what happened before.'
      : slowLoop ? 'The process is busy or starved of CPU: check the container CPU limit and GET /api/v1/diagnose/errors.' : null,
  };
  if (proc.next_step) steps.push(proc.next_step);

  // ---- pollers
  const rulesDetail = deps.engine?.detail?.() ?? null;
  const rulesState = deps.engine?.state() ?? null;
  const watcher = deps.webhooks?.watcher ?? null;
  const watchDetail = watcher?.detail?.() ?? null;
  const watchState = watcher?.state() ?? null;

  // ---- accounts
  const traceOf = (id: string): AccountState['trace'] => {
    try {
      const t = deps.diag?.trace.active(id) ?? null;
      return t ? { id: t.id, expires_at: t.expires_at, events: t.events, dropped: t.dropped } : null;
    } catch { return null; }
  };
  const accounts: AccountState[] = [];
  for (const a of deps.accounts.list()) {
    const c = conns[a.id];
    const failures = c?.consecutive_failures ?? 0;
    const lastErr = c?.last_error_code ?? a.last_error ?? null;
    const lastErrAt = c?.last_error_at ?? a.last_error_at ?? null;
    const lastOk = c?.last_ok_at ?? a.last_ok_at ?? null;
    const state: AccountState['connection']['state'] = failures > 0 ? 'failing' : c?.connected ? 'connected' : lastOk ? 'idle' : 'unknown';
    const rf = rulesDetail?.accounts[a.id];
    const wf = watchDetail?.accounts[a.id];
    const r = rf ? { next_poll_at: rf.next_due_at, in_flight: rf.in_flight, folders: folders(rf, tk) } : null;
    const w = wf ? { next_poll_at: wf.next_due_at, in_flight: wf.in_flight, folders: folders(wf, tk) } : null;
    const lag = [...(r?.folders ?? []), ...(w?.folders ?? [])].reduce((n, f) => n + (f.lag ?? 0), 0);
    let summary: string;
    let next: string | null = null;
    if (!a.enabled) summary = 'Disabled: nothing polls it.';
    else if (state === 'failing') {
      summary = `Failing: ${failures} mailbox call(s) in a row failed, last with ${lastErr ?? 'an error'} ${ago(now, lastErrAt)}; last success ${ago(now, lastOk)}.`;
      next = `Run GET /api/v1/diagnose/network (is the mail server reachable?) and POST /api/v1/diagnose/accounts/${a.id}/test (which stage fails?).`;
    } else summary = `${state === 'connected' ? 'Connected' : state === 'idle' ? 'Idle (no open connection)' : 'Not used yet'}; last success ${ago(now, lastOk)}${lag ? `; ${lag} message(s) waiting above the cursors` : ''}.`;
    if (!next && lag > 0 && a.enabled) next = 'Messages are waiting: they are handled at the next polls (MAILMANAGER_RULES_MAX_PER_POLL per poll); if the lag keeps growing, see the account\'s error groups.';
    accounts.push({
      id: a.id, enabled: a.enabled,
      connection: { state, consecutive_failures: failures, last_error_code: lastErr, last_error_at: lastErrAt, last_ok_at: lastOk, last_used_at: c?.last_used_at ?? null },
      rules: r, webhooks: w, trace: traceOf(a.id), summary, next_step: next,
    });
    if (next && state === 'failing') steps.push(`account ${a.id}: ${next}`);
  }

  // ---- rule engine
  const rulesEnabled = cfg.rules.enabled;
  const rulesRunning = rulesState?.running ?? false;
  const rulesInFlight = Object.values(rulesDetail?.accounts ?? {}).filter(x => x.in_flight).length;
  const tickLate = (d: PollerDetail | null): boolean => !!d && !!d.last_tick_at && now - Date.parse(d.last_tick_at) > Math.max(60_000, d.tick_ms * 10);
  const rules: DiagnoseState['rules'] = {
    enabled: rulesEnabled, running: rulesRunning, tick_ms: rulesDetail?.tick_ms ?? null, last_tick_at: rulesDetail?.last_tick_at ?? null,
    in_flight: rulesInFlight, accounts: Object.keys(rulesDetail?.accounts ?? {}).length,
    summary: !rulesEnabled ? 'Off (MAILMANAGER_RULES_ENABLED=false): no rule runs.'
      : !rulesRunning ? 'Enabled but not running: the configuration has errors, or the process is starting / stopping.'
        : tickLate(rulesDetail) ? `Running, but the last tick was ${ago(now, rulesDetail!.last_tick_at)}: the scheduler is stuck.`
          : `Running; ${rulesInFlight ? `polling ${rulesInFlight} account(s) now` : 'waiting for the next poll interval'}; last tick ${ago(now, rulesDetail?.last_tick_at ?? null)}.`,
    next_step: rulesEnabled && !rulesRunning ? 'Read GET /api/v1/diagnose (config findings).' : tickLate(rulesDetail) ? 'Restart the service and send the bundle (GET /api/v1/diagnose/bundle) with the issue.' : null,
  };
  if (rules.next_step) steps.push(`rules: ${rules.next_step}`);

  // ---- webhook watcher
  const whEnabled = cfg.webhooks.enabled;
  const watchInFlight = Object.values(watchDetail?.accounts ?? {}).filter(x => x.in_flight).length;
  const watcherSec: DiagnoseState['watcher'] = {
    enabled: whEnabled, running: watchState?.running ?? false, tick_ms: watchDetail?.tick_ms ?? null, last_tick_at: watchDetail?.last_tick_at ?? null,
    in_flight: watchInFlight, accounts: Object.keys(watchDetail?.accounts ?? {}).length,
    summary: !whEnabled ? 'Off (MAILMANAGER_WEBHOOKS_ENABLED=false): new mail is not watched.'
      : !watchState?.running ? 'Enabled but not running.'
        : tickLate(watchDetail) ? `Running, but the last tick was ${ago(now, watchDetail!.last_tick_at)}.`
          : `Running; ${watchInFlight ? `polling ${watchInFlight} account(s) now` : 'waiting for the next poll interval'}.`,
    next_step: whEnabled && !watchState?.running ? 'Read GET /api/v1/diagnose (config findings).' : null,
  };
  if (watcherSec.next_step) steps.push(`watcher: ${watcherSec.next_step}`);

  // ---- webhook sender (the outbox)
  const sd = deps.webhooks?.sender.detail?.() ?? null;
  let pending = 0; let held = 0; let oldest: string | null = null;
  try {
    const store = deps.webhooks?.store;
    for (const a of store ? deps.accounts.list() : []) {
      const c = store!.counts(a.id);
      pending += c.by_status.pending; held += c.by_status.held;
      if (c.oldest_pending_at && (!oldest || c.oldest_pending_at < oldest)) oldest = c.oldest_pending_at;
    }
  } catch { /* counts unavailable */ }
  const oldestAgeMin = oldest ? (now - Date.parse(oldest)) / 60_000 : 0;
  const sender: DiagnoseState['sender'] = {
    running: sd?.running ?? false, tick_ms: sd?.tick_ms ?? null, last_pass_at: sd?.last_pass_at ?? null, last_pass_attempts: sd?.last_pass_attempts ?? null,
    pending, held, oldest_pending_at: oldest,
    summary: `${pending} pending and ${held} held deliveries${oldest ? `; the oldest pending since ${ago(now, oldest)}` : ''}; ${sd?.running ? `sending (last pass ${ago(now, sd.last_pass_at)})` : 'the sender is not running'}.`,
    next_step: held > 0 ? 'Held deliveries wait for their webhook to be fixed (blocked host, missing secret, disabled): see GET /api/v1/diagnose findings webhook_* and the webhook state.'
      : oldestAgeMin > 30 ? 'Deliveries are retrying for over 30 minutes: check the receiver (GET /api/v1/diagnose/network) and the deliveries\' last_error.'
        : pending > 0 && !sd?.running ? 'Pending deliveries but no sender: set MAILMANAGER_WEBHOOKS_ENABLED=true.' : null,
  };
  if (sender.next_step) steps.push(`sender: ${sender.next_step}`);

  // ---- diagnostics stores
  let errors: DiagnoseState['diagnostics']['errors'];
  try { deps.diag?.flush(); errors = errorCounts(dbsOf(deps).diag, null); } catch { errors = null; }
  const ls = deps.diag?.logStore.stats() ?? null;
  const es = deps.diag?.errorLog.stats() ?? null;
  const diagnostics: DiagnoseState['diagnostics'] = {
    log_history: ls ? { enabled: ls.enabled, written: ls.written, dropped: ls.dropped, queued: ls.queued, last_error: ls.last_error } : null,
    error_log: es ? { written: es.written, dropped: es.dropped, pending: es.pending, last_error: es.last_error } : null,
    errors,
    summary: `${errors?.open ?? 0} open error group(s); log history ${ls?.enabled ? `on (${ls.dropped} line(s) dropped)` : 'off'}.`,
    next_step: (errors?.open ?? 0) > 0 ? 'Read the open error groups: GET /api/v1/diagnose/errors?state=open (or mailmanager errors list --state open).'
      : (ls?.dropped ?? 0) > 0 ? 'Log lines were dropped (diag.db busy or not writable): see GET /api/v1/diagnose/storage.' : null,
  };
  if (diagnostics.next_step) steps.push(diagnostics.next_step);

  const failing = accounts.filter(a => a.connection.state === 'failing').length;
  return {
    generated_at: iso(now),
    summary: `${accounts.length} account(s), ${failing} failing; rules ${rules.running ? 'running' : 'not running'}; webhooks ${watcherSec.running ? 'watching' : 'not watching'}, ${pending} pending / ${held} held; ${errors?.open ?? 0} open error group(s).`,
    next_step: steps[0] ?? null,
    tokens_stable: tk.stable,
    process: proc, accounts, rules, watcher: watcherSec, sender, diagnostics,
  };
}

/** What a caller limited to an account allow list sees: its accounts only, no instance-level section. */
export interface ScopedState {
  generated_at: string;
  summary: string;
  next_step: string | null;
  tokens_stable: boolean;
  scoped: true;
  accounts: AccountState[];
  process: null; rules: null; watcher: null; sender: null; diagnostics: null;
}

export function scopeState(s: DiagnoseState, allowed: readonly string[]): ScopedState {
  const set = new Set(allowed);
  const accounts = s.accounts.filter(a => set.has(a.id));
  const failing = accounts.filter(a => a.connection.state === 'failing');
  return {
    generated_at: s.generated_at,
    summary: `${accounts.length} account(s), ${failing.length} failing. Instance-level sections are shown to unrestricted admins only.`,
    next_step: failing.length ? `account ${failing[0].id}: ${failing[0].next_step}` : accounts.find(a => a.next_step)?.next_step ?? null,
    tokens_stable: s.tokens_stable, scoped: true, accounts,
    process: null, rules: null, watcher: null, sender: null, diagnostics: null,
  };
}
