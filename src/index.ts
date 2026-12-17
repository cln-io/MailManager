/**
 * Entry point (docs/SCOPE.md §14): readConfig → openStorage (the four files; the legacy split) → stores → MailService (imapBackendFactory) → rule
 * engine when enabled → createApp → listen → engine.start().
 *
 * A configuration with errors does not stop the process: /healthz answers, /api (and /mcp) answer 503, and one
 * startup line names every problem. Storage that cannot be opened (or a legacy split that does not verify) is such a
 * problem too: the process runs on empty in-memory databases so that /healthz and the 503 still answer.
 */
import { installLogRing } from './diagnose/ring.js';
import { configSources, readConfig } from './config.js';
import { log, setChannelLevels, setLogFormat, setLogLevel, setSlowOpMs } from './log.js';
import { closeDatabases } from './db.js';
import { openStorage, pruneAll } from './storage/boot.js';
import { buildInfo } from './build-info.js';
import { createDiagRuntime, logBootLine } from './diagnose/runtime.js';
import { useInstallKey } from './diagnose/redact.js';
import { installKey } from './diagnose/tokens.js';
import { startLoopMonitor } from './diagnose/state.js';
import { createAccountStore } from './store/accounts.js';
import { createAuditLog } from './store/audit.js';
import { createRuleStore } from './rules/store.js';
import { createRuleEngine } from './rules/engine.js';
import { createMailService } from './mail/service.js';
import { imapBackendFactory } from './mail/imap/index.js';
import { createApp } from './app.js';
import { createWebhookRuntime } from './webhooks/index.js';
import type { Deps, RuleEngine } from './types.js';

const config = readConfig(process.env);
// before any startup line, so GET /diagnose/logs shows them (readConfig itself logs nothing)
installLogRing(config.logRingSize);
setLogLevel(config.logLevel);
setChannelLevels(config.logChannelLevels ?? {});
setSlowOpMs(config.slowOpMs ?? 0);
if (setLogFormat(config.logFormat ?? 'json') !== config.logFormat) log.app.warn('LOG_FORMAT=pretty ignored: stdout is not a terminal (JSON lines are written)');
for (const w of config.warnings) log.app.warn(w);
if (config.errors.length) log.app.error('configuration has errors: /api and /mcp answer 503', { problems: config.errors });
if (config.mcp.enabled && config.mcpErrors.length) log.app.error('MCP configuration has errors: /mcp answers 503', { problems: config.mcpErrors });
if (config.ui.enabled && config.uiErrors.length) log.app.error('UI configuration has errors: /ui answers 503', { problems: config.uiErrors });

// the four files (src/db.ts); a legacy single file is split first (src/storage/split.ts, docs/UPGRADING.md)
const { dbs } = openStorage(config);
const db = dbs.config;
// paste-safe tokens keyed per installation (src/diagnose/tokens.ts): the same host / folder token in every answer
useInstallKey(installKey(db));
startLoopMonitor();
// every log table: age bound + row caps (docs/SCOPE.md §9); the stores also cap their own table every 500 inserts
const prune = (): void => {
  pruneAll(dbs, config);
  // rows of deleted accounts in history.db / diag.db not removed yet (src/store/accounts.ts tombstones)
  try {
    const t = accounts.sweepTombstones();
    if (t.cleaned || t.pending) log.db.info('deleted accounts: leftover rows swept', t);
  } catch (e) { log.db.error('deleted-account sweep failed', { error: e instanceof Error ? e.name : 'error' }); }
};

// log history, error log, restart marker and crash hook (src/diagnose/runtime.ts); the boot line says how the
// previous run ended
const diag = createDiagRuntime(dbs.diag, { logHistory: config.logHistory, build: buildInfo(), processRun: true });
logBootLine(diag);

const accounts = createAccountStore(db, undefined, { history: dbs.history, diag: dbs.diag });
prune();
const audit = createAuditLog(dbs.audit, Date.now, { maxRows: config.auditMaxRows, minKeepHours: config.auditMinKeepHours, hardMaxRows: config.auditHardMaxRows });
const rules = createRuleStore(db, { maxRuns: config.ruleRunsMaxRows, history: dbs.history });
const mail = createMailService({ config, accounts, audit, factory: imapBackendFactory, observe: ev => diag.trace.record(ev) });
const engine: RuleEngine | null = config.rules.enabled && !config.errors.length ? createRuleEngine({ config, accounts, rules, mail }) : null;
// webhooks: store + sender always (REST + explicit test); watcher + outbox loop only with MAILMANAGER_WEBHOOKS_ENABLED
const webhooks = createWebhookRuntime({ config, db, accounts, mail });
if (config.errors.length) webhooks.watcher = null;
const deps: Deps = { config, db, dbs, accounts, rules, audit, mail, engine, webhooks, diag };
const { app, close } = createApp(deps);

const sources = configSources.get(config);
const server = app.listen(config.port, () => {
  log.app.info('mailmanager listening', {
    port: config.port, ...buildInfo(), source: config.sourceUrl, configured: config.errors.length === 0,
    writes_enabled: config.mail.writesEnabled, rules_enabled: config.rules.enabled, mcp_enabled: config.mcp.enabled,
    webhooks_enabled: config.webhooks.enabled, webhook_allowed_hosts: config.webhooks.allowedHosts.length,
    webhook_secrets_source: sources?.webhookSecrets ?? 'unset',
    ui_enabled: config.ui.enabled, ui_proxy_secret_source: sources?.uiProxySecret ?? 'unset',
    pgp_enabled: config.mail.pgp.enabled, pgp_keys_source: sources?.pgpKeys ?? 'unset',
    oidc: config.auth.oidcConfigured, api_keys: config.auth.apiKeys.length,
    api_keys_source: sources?.apiKeys ?? 'unset', imap_credentials_source: sources?.imapCredentials ?? 'unset',
    accounts: accounts.list().length, db: config.dbPath === ':memory:' ? 'memory' : 'files',
    log_level: config.logLevel, log_channel_levels: config.logChannelLevels ?? {}, log_format: config.logFormat ?? 'json', slow_op_ms: config.slowOpMs ?? 0,
    config_warnings: config.warnings.length, config_errors: config.errors.length,
  });
  engine?.start();
  if (webhooks.watcher) {
    webhooks.watcher.start();
    webhooks.sender.start();
  }
});

// held webhook deliveries past the retention days expire to failed / expired_held (the sender also does this every
// minute while MAILMANAGER_WEBHOOKS_ENABLED; this covers a server with the switch off)
function expireHeldDeliveries(): void {
  try {
    for (const e of webhooks.store.expireHeld(new Date().toISOString())) {
      log.webhooks.warn('held webhook deliveries expired (failed, expired_held): the webhook stayed undeliverable past the retention days', { account: e.account_id, webhook: e.webhook_id, rows: e.rows });
    }
  } catch (e) {
    log.db.error('held webhook delivery expiry failed', { error: e instanceof Error ? e.name : 'error' });
  }
}
expireHeldDeliveries();
const pruneTimer = setInterval(() => { expireHeldDeliveries(); prune(); }, 24 * 3_600_000);
pruneTimer.unref();

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.app.info('shutting down', { signal });
  clearInterval(pruneTimer);
  server.close(() => {
    void (async () => {
      try {
        await engine?.stop();
        await webhooks.watcher?.stop();
        await webhooks.sender.stop();
        await close();
        await mail.close();
      } catch (e) {
        log.app.error('shutdown step failed', { error: e instanceof Error ? e.name : 'error' });
      }
      log.app.info('shutdown complete', { signal, uptime_s: Math.round(process.uptime()) });
      diag.stop(signal);
      closeDatabases(dbs);
      process.exit(0);
    })();
  });
  setTimeout(() => {
    // the run stays `running`: the next start reports it as not stopped cleanly
    log.app.error('shutdown timed out; exiting', { signal, timeout_ms: 10_000 });
    diag.flush();
    process.exit(1);
  }, 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
