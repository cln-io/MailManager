/**
 * The process-wide diagnostics runtime (docs/DIAGNOSE.md): the persisted log history (log-store.ts), the error log
 * (error-log.ts), the restart marker (process-runs.ts) and the crash hook, all writing to diag.db. Built once in
 * src/index.ts right after storage is open (the harness builds one per test app); handed to the routes as
 * Deps.diag.
 *
 * Crash policy (unchanged by this module): an uncaught exception or an unhandled promise rejection ends the process
 * with exit code 1 (Node's default); the container's restart policy starts it again. The hook is an
 * `uncaughtExceptionMonitor`: it only OBSERVES — one error line, the error group written synchronously, the log
 * queue flushed and the run marked `crashed` — and Node then exits as it would have anyway.
 */
import type { Db, LogHistoryBounds } from '../db.js';
import { addLogTap, log } from '../log.js';
import { createErrorLog, topFrame, type ErrorLog } from './error-log.js';
import { createLogStore, type LogStore } from './log-store.js';
import { HEARTBEAT_MS, startProcessRun, type ProcessRun, type RunHandle } from './process-runs.js';
import { currentRequestId, currentRunId } from './context.js';
import { createTraceStore, type TraceStore } from './trace.js';
import { processTokenizer } from './redact.js';

export interface DiagRuntime {
  db: Db;
  logStore: LogStore;
  errorLog: ErrorLog;
  /** Time-boxed mailbox traces (src/diagnose/trace.ts); MailService reports each operation to trace.record. */
  trace: TraceStore;
  run: RunHandle | null;
  startedAt: number;
  /** Writes everything queued (log lines, error occurrences). */
  flush(): void;
  /** Graceful end: flush, mark the run stopped, stop the timers and taps. */
  stop(reason: string): void;
}

export interface DiagRuntimeOptions {
  logHistory: LogHistoryBounds;
  build: { version: string; git_sha: string | null };
  /** Write a process_runs row and install the crash hook (the server; not the tests' many apps). */
  processRun?: boolean;
  flushMs?: number;
  now?: () => number;
}

let crashHookInstalled: ((err: Error, origin: string) => void) | null = null;

export function createDiagRuntime(db: Db, opts: DiagRuntimeOptions): DiagRuntime {
  const now = opts.now ?? Date.now;
  const logStore = createLogStore(db, opts.logHistory, { flushMs: opts.flushMs, now });
  const errorLog = createErrorLog(db, { version: opts.build.version, flushMs: opts.flushMs, now });
  const trace = createTraceStore(db, processTokenizer, now);
  const untapLines = addLogTap(rec => logStore.push(rec));
  const untapErrors = addLogTap(rec => errorLog.push(rec));
  let run: RunHandle | null = null;
  let beat: NodeJS.Timeout | null = null;
  if (opts.processRun) {
    try {
      run = startProcessRun(db, opts.build, now);
      beat = setInterval(() => { try { run?.heartbeat(); } catch { /* the next beat retries */ } }, HEARTBEAT_MS);
      beat.unref();
    } catch (e) {
      log.db.error('restart marker could not be written', { error: e instanceof Error ? e.name : 'error' });
    }
  }
  const rt: DiagRuntime = {
    db, logStore, errorLog, trace, run, startedAt: now(),
    flush() { logStore.flush(); errorLog.flush(); },
    stop(reason) {
      if (beat) { clearInterval(beat); beat = null; }
      untapLines();
      untapErrors();
      errorLog.stop();
      logStore.stop();
      try { run?.end('stopped', reason); } catch (e) { log.db.error('restart marker could not be completed', { error: e instanceof Error ? e.name : 'error' }); }
      if (crashHookInstalled && opts.processRun) { process.off('uncaughtExceptionMonitor', crashHookInstalled); crashHookInstalled = null; }
    },
  };
  if (opts.processRun) installCrashHook(rt);
  return rt;
}

/** The boot line: version, this run's id, and how the previous run ended (clean or not) and how long it ran. */
export function logBootLine(rt: DiagRuntime): void {
  const prev: ProcessRun | null = rt.run?.previous ?? null;
  log.app.info('process started', {
    run: rt.run?.id ?? null,
    previous: prev ? {
      state: prev.state, clean: prev.state === 'stopped', version: prev.version, started_at: prev.started_at,
      ended_at: prev.ended_at, end_reason: prev.end_reason, uptime_s: prev.uptime_s,
    } : null,
  });
  if (prev && prev.state !== 'stopped') {
    log.app.warn('the previous run did not stop cleanly', { previous_state: prev.state, previous_end_reason: prev.end_reason, previous_uptime_s: prev.uptime_s });
  }
}

function installCrashHook(rt: DiagRuntime): void {
  if (crashHookInstalled) process.off('uncaughtExceptionMonitor', crashHookInstalled);
  crashHookInstalled = (err: Error, origin: string) => {
    try {
      const name = err instanceof Error ? err.name.slice(0, 60) : typeof err;
      const reason = origin === 'unhandledRejection' ? 'unhandled_rejection' : 'uncaught_exception';
      // recorded below with its stack frame; `error_logged` keeps the tap from recording the line a second time
      log.app.error('process crashing', { error: name, code: reason, error_logged: true });
      rt.errorLog.record({
        level: 'error', ch: 'app', code: reason, template: 'process crashing', frame: topFrame(err instanceof Error ? err.stack : undefined),
        account_id: null, request_id: currentRequestId(), run_id: currentRunId(), fields: { error: name, code: reason }, at: new Date().toISOString(),
      }, true);
      rt.logStore.flush();
      rt.run?.end('crashed', reason);
    } catch { /* the crash goes on regardless */ }
  };
  process.on('uncaughtExceptionMonitor', crashHookInstalled);
}
