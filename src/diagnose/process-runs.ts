/**
 * Restart markers (docs/DIAGNOSE.md "Service restarted"): one `process_runs` row per process start in diag.db.
 * The row is written with state `running` at start, its `last_seen_at` is refreshed every minute, and a graceful
 * shutdown sets `stopped` (end_reason = the signal). An uncaught exception sets `crashed` (synchronously, before
 * the process exits). A row still `running` when the next process starts did not stop cleanly (killed, out of
 * memory, power loss): it becomes `unclean`, ended at its last heartbeat.
 */
import type { Db } from '../db.js';

export const HEARTBEAT_MS = 60_000;
export type RunState = 'running' | 'stopped' | 'crashed' | 'unclean';

export interface ProcessRun {
  id: number;
  started_at: string;
  version: string;
  git_sha: string | null;
  state: RunState;
  last_seen_at: string;
  ended_at: string | null;
  end_reason: string | null;
  /** Seconds from start to end (or to the last heartbeat for a running / unclean row). */
  uptime_s: number;
}

interface Row { id: number | bigint; started_at: string; version: string; git_sha: string | null; state: string; last_seen_at: string; ended_at: string | null; end_reason: string | null }

function toRun(r: Row): ProcessRun {
  const end = Date.parse(r.ended_at ?? r.last_seen_at);
  const states: RunState[] = ['running', 'stopped', 'crashed', 'unclean'];
  return {
    id: Number(r.id), started_at: r.started_at, version: r.version, git_sha: r.git_sha,
    state: states.includes(r.state as RunState) ? r.state as RunState : 'unclean',
    last_seen_at: r.last_seen_at, ended_at: r.ended_at, end_reason: r.end_reason,
    uptime_s: Math.max(0, Math.round((end - Date.parse(r.started_at)) / 1000)) || 0,
  };
}

export interface RunHandle {
  id: number;
  /** The run before this one (after it was marked unclean when it had not stopped), or null on the first start. */
  previous: ProcessRun | null;
  heartbeat(): void;
  end(state: 'stopped' | 'crashed', reason: string): void;
}

export function startProcessRun(db: Db, build: { version: string; git_sha: string | null }, now: () => number = Date.now): RunHandle {
  const at = new Date(now()).toISOString();
  db.prepare("UPDATE process_runs SET state = 'unclean', ended_at = last_seen_at, end_reason = 'not_stopped' WHERE state = 'running'").run();
  const prevRow = db.prepare('SELECT * FROM process_runs ORDER BY id DESC LIMIT 1').get() as unknown as Row | undefined;
  const id = Number(db.prepare("INSERT INTO process_runs (started_at, version, git_sha, state, last_seen_at) VALUES (?, ?, ?, 'running', ?)")
    .run(at, build.version.slice(0, 60), build.git_sha?.slice(0, 40) ?? null, at).lastInsertRowid);
  const beat = db.prepare("UPDATE process_runs SET last_seen_at = ? WHERE id = ? AND state = 'running'");
  const fin = db.prepare("UPDATE process_runs SET state = ?, ended_at = ?, last_seen_at = ?, end_reason = ? WHERE id = ? AND state = 'running'");
  return {
    id,
    previous: prevRow ? toRun(prevRow) : null,
    heartbeat() { beat.run(new Date(now()).toISOString(), id); },
    end(state, reason) {
      const t = new Date(now()).toISOString();
      fin.run(state, t, t, reason.slice(0, 60), id);
    },
  };
}

/** Newest runs first (diagnose state, bundle, doctor). */
export function listProcessRuns(db: Db, limit = 20): ProcessRun[] {
  return (db.prepare('SELECT * FROM process_runs ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 200)) as unknown as Row[]).map(toRun);
}
