/**
 * The bundle as the running server builds it (GET /api/v1/diagnose/bundle) and its legend; the offline doctor builds
 * the same format from the data directory (src/diagnose/doctor.ts). See src/diagnose/bundle.ts for what a bundle
 * holds and how it is made paste-safe.
 */
import { buildInfo } from '../build-info.js';
import { dbsOf } from '../db.js';
import { storageReport } from '../storage/ops.js';
import type { Deps } from '../types.js';
import { auditCounts, BUNDLE_FORMAT, buildLegend, collectKnownValues, createScrubber, schemaVersions, sortFindings, type BundleFinding, type KnownValues } from './bundle.js';
import { errorCounts, listErrorGroups } from './error-log.js';
import { queryLogHistory } from './log-store.js';
import type { NetworkReport } from './network.js';
import { listProcessRuns } from './process-runs.js';
import { processTokenizer } from './redact.js';
import { resolveSecrets, scrubSecretsDeep } from './secret-scrub.js';
import { installKey } from './tokens.js';
import { buildDiagnoseReport, envRows } from './report.js';
import { buildState } from './state.js';

export interface BundleOptions {
  /** 'warn' (default): warn and error lines; 'all': every level. */
  logs?: 'warn' | 'all';
  since?: string;
  /** At most this many log lines (default 500, max 2000). */
  logLimit?: number;
  network?: NetworkReport | null;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

export function serverKnownValues(deps: Deps, env: NodeJS.ProcessEnv = process.env): KnownValues {
  const dbs = dbsOf(deps);
  const auth = deps.config.auth;
  return collectKnownValues({
    config: dbs.config, audit: dbs.audit, env,
    authIssuer: auth?.oidcConfigured ? auth.issuer : '', jwksUrl: auth?.oidcConfigured ? auth.jwksUrl : '',
    webhookHosts: (deps.config.webhooks?.allowedHosts ?? []).map(h => h.host),
    apiKeyNames: (auth?.apiKeys ?? []).map(k => k.name),
    gitSha: buildInfo(env).git_sha,
    extraSecrets: tokenKeySecret(deps),
  });
}

/** The diagnose token key (config.db settings) as a secret: it must never leave in any answer. */
function tokenKeySecret(deps: Deps): string[] {
  try { const k = installKey(dbsOf(deps).config, false); return k.stable ? [k.key.toString('hex')] : []; } catch { return []; }
}

/**
 * The resolved-secret scrub of every paste-safe answer that is not a bundle (report, state, network, logs, error
 * log, trace): secrets and secret-shaped text only — ids and names the caller may see stay as they are. The secret
 * list is resolved per call and dropped after it.
 */
export function secretScrubberFor(deps: Deps): <T>(v: T) => T {
  const env = deps.env ?? process.env;
  const forms = resolveSecrets(env, tokenKeySecret(deps)).forms;
  const sha = buildInfo(env).git_sha;
  const keep = new Set<string>(sha ? [sha] : []);
  return <T>(v: T): T => scrubSecretsDeep(v, forms, keep);
}

export function buildServerBundle(deps: Deps, opts: BundleOptions = {}): Record<string, unknown> {
  const env = opts.env ?? deps.env ?? process.env;
  const nowMs = opts.now ?? Date.now();
  const tk = processTokenizer();
  const dbs = dbsOf(deps);
  deps.diag?.flush();
  const section = <T>(fn: () => T): T | { error: string } => { try { return fn(); } catch (e) { return { error: e instanceof Error ? e.name : 'error' }; } };

  const report = section(() => buildDiagnoseReport(deps, null, { env }));
  const state = section(() => buildState(deps, nowMs, tk));
  const storage = section(() => storageReport(deps, { quickCheck: false }));
  const limit = Math.max(1, Math.min(2000, opts.logLimit ?? 500));
  const logs = section(() => queryLogHistory(dbs.diag, { level: opts.logs === 'all' ? undefined : 'warn', since: opts.since, limit }).lines);
  const errors = section(() => ({ counts: errorCounts(dbs.diag, null), groups: listErrorGroups(dbs.diag, { limit: 100 }, null).groups }));
  const runs = section(() => listProcessRuns(dbs.diag, 20));

  const findings: BundleFinding[] = [];
  if (report && 'findings' in report) for (const f of report.findings) findings.push({ ...f, source: 'report' });
  if (state && 'accounts' in state) {
    for (const k of ['process', 'rules', 'watcher', 'sender', 'diagnostics'] as const) {
      const sec = state[k];
      if (sec?.next_step) findings.push({ level: 'warn', code: `state_${k}`, message: sec.summary, fix: sec.next_step, source: 'state' });
    }
    for (const a of state.accounts) if (a.next_step) findings.push({ level: a.connection.state === 'failing' ? 'error' : 'info', code: 'state_account', message: a.summary, fix: a.next_step, source: 'state', account: a.id });
  }
  const net = opts.network ?? null;
  for (const t of net?.targets ?? []) if (t.verdict !== 'reachable') findings.push({ level: 'error', code: `network_${t.verdict.replace('-', '_')}`, message: `${t.target}:${t.port} (${t.kind}) ${t.verdict}: ${t.detail}`, fix: net?.next_step ?? 'See the network section.', source: 'network' });

  const b = buildInfo(env);
  const bundle = {
    format: BUNDLE_FORMAT,
    generated_at: new Date(nowMs).toISOString(),
    source: 'server',
    tokens_stable: tk.stable,
    build: { version: b.version, git_sha: b.git_sha, build_date: b.build_date, node: process.version, platform: process.platform },
    config: { variables: envRows(env) },
    findings: sortFindings(findings),
    report, state, storage,
    network: net ?? { note: 'No network check in this process yet; add ?network=1 for a fresh one.' },
    errors,
    logs: { filter: opts.logs === 'all' ? 'all' : 'warn', since: opts.since ?? null, lines: logs },
    process_runs: runs,
    audit_counts_7d: section(() => auditCounts(dbs.audit, new Date(nowMs - 7 * 86_400_000).toISOString())),
    schema_versions: { config: schemaVersions(dbs.config), history: schemaVersions(dbs.history), audit: schemaVersions(dbs.audit), diag: schemaVersions(dbs.diag) },
  };
  return createScrubber(serverKnownValues(deps, env), tk).deep(bundle);
}

export function buildServerLegend(deps: Deps): { tokens_stable: boolean; entries: Array<{ token: string; class: string; value: string }> } {
  const tk = processTokenizer();
  return { tokens_stable: tk.stable, entries: buildLegend(serverKnownValues(deps, deps.env ?? process.env), tk) };
}
