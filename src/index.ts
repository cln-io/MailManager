/**
 * Entry point (docs/SCOPE.md §14): readConfig → openDb → stores → MailService (imapBackendFactory) → rule
 * engine when enabled → createApp → listen → engine.start().
 *
 * A configuration with errors does not stop the process: /healthz answers, /api (and /mcp) answer 503, and one
 * startup line names every problem. A database that cannot be opened is such a problem too: the process runs on
 * an in-memory database so that /healthz and the 503 still answer.
 */
import { installLogRing } from './diagnose/ring.js';
import { configSources, readConfig } from './config.js';
import { log, setLogLevel } from './log.js';
import { openDb, pruneOld } from './db.js';
import { buildInfo } from './build-info.js';
import { createAccountStore } from './store/accounts.js';
import { createAuditLog } from './store/audit.js';
import { createRuleStore } from './rules/store.js';
import { createRuleEngine } from './rules/engine.js';
import { createMailService } from './mail/service.js';
import { imapBackendFactory } from './mail/imap/index.js';
import { createApp } from './app.js';
import { createWebhookRuntime } from './webhooks/index.js';
import type { Db, Deps, RuleEngine } from './types.js';

const config = readConfig(process.env);
// before any startup line, so GET /diagnose/logs shows them (readConfig itself logs nothing)
installLogRing(config.logRingSize);
setLogLevel(config.logLevel);
for (const w of config.warnings) log.app.warn(w);
if (config.errors.length) log.app.error('configuration has errors: /api and /mcp answer 503', { problems: config.errors });
if (config.mcp.enabled && config.mcpErrors.length) log.app.error('MCP configuration has errors: /mcp answers 503', { problems: config.mcpErrors });
if (config.ui.enabled && config.uiErrors.length) log.app.error('UI configuration has errors: /ui answers 503', { problems: config.uiErrors });

let db: Db;
try {
  db = openDb(config.dbPath);
} catch (e) {
  config.errors.push(`database ${config.dbPath === ':memory:' ? ':memory:' : 'file'} cannot be opened (${e instanceof Error ? e.name : 'error'})`);
  log.app.error('database cannot be opened: running on an in-memory database, /api answers 503', { error: e instanceof Error ? e.name : 'error' });
  db = openDb(':memory:');
}
// the two log tables: age bound + row caps (docs/SCOPE.md §9); the stores also cap their own table every 500 inserts
const pruneBounds = { days: config.retentionDays, auditMaxRows: config.auditMaxRows, auditMinKeepHours: config.auditMinKeepHours, auditHardMaxRows: config.auditHardMaxRows, ruleRunsMaxRows: config.ruleRunsMaxRows, webhookDeliveriesMaxRows: config.webhooks.deliveriesMaxRows };
function prune(): void {
  try {
    const n = pruneOld(db, pruneBounds);
    if (n.rule_runs + n.audit + n.webhook_deliveries) log.db.info('old rows pruned', { rule_runs: n.rule_runs, audit: n.audit, webhook_deliveries: n.webhook_deliveries });
  } catch (e) {
    log.db.error('prune failed', { error: e instanceof Error ? e.name : 'error' });
  }
}
prune();

const accounts = createAccountStore(db);
const audit = createAuditLog(db, Date.now, { maxRows: config.auditMaxRows, minKeepHours: config.auditMinKeepHours, hardMaxRows: config.auditHardMaxRows });
const rules = createRuleStore(db, { maxRuns: config.ruleRunsMaxRows });
const mail = createMailService({ config, accounts, audit, factory: imapBackendFactory });
const engine: RuleEngine | null = config.rules.enabled && !config.errors.length ? createRuleEngine({ config, accounts, rules, mail }) : null;
// webhooks: store + sender always (REST + explicit test); watcher + outbox loop only with MAILMANAGER_WEBHOOKS_ENABLED
const webhooks = createWebhookRuntime({ config, db, accounts, mail });
if (config.errors.length) webhooks.watcher = null;
const deps: Deps = { config, db, accounts, rules, audit, mail, engine, webhooks };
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
    accounts: accounts.list().length, db: config.dbPath === ':memory:' ? 'memory' : 'file',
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
      try { db.close(); } catch { /* already closed */ }
      process.exit(0);
    })();
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
