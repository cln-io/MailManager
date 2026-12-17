/**
 * The test harness: the real app (createApp) on an in-memory DB, the fake mailboxes (createFakeMail), a local
 * JWKS, listening on 127.0.0.1. No network beyond loopback.
 *
 *   const h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true' } });
 *   const token = await h.tokenFor('write');                // OAuth access token in group mm-write
 *   const t2 = await h.tokenFor({ groups: [], sub: 'x' });  // any claims (merged over accessClaims())
 *   await request(h.url).get('/api/v1/accounts').set('Authorization', `Bearer ${h.apiKey('admin')}`);
 *   h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'hi' });
 *   await h.close();
 *
 * Defaults (all overridable through `env`):
 *   MAILMANAGER_PUBLIC_URL=https://mailmanager.example.test (REST audience), allowed hosts also 127.0.0.1;
 *   groups mm-read / mm-write / mm-admin; writes, rules and MCP OFF; IMAP credentials for the seeded accounts.
 * Seeded accounts (pass `accounts: []` for none): `soc` (allow_writes: true) and `hr` (allow_writes: false),
 * both on imap.example.test with a credential entry.
 * API keys (h.apiKey(kind)): 'read' | 'write' | 'admin' (all accounts), 'scoped' (role write, accounts ['soc']),
 * 'scopedAdmin' (role admin, accounts ['soc']: a RESTRICTED admin).
 *
 * Web UI (`ui: true`): MAILMANAGER_UI_ENABLED=true with the proxy secret UI_PROXY_SECRET; h.uiHeaders(who) gives the
 * headers Traefik + Authentik would add (proxy secret + X-Authentik-Username / -Uid / -Groups) for a role, for a user
 * in no group ('none'), or for explicit values.
 */
import { createDiagRuntime } from '../../src/diagnose/runtime.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type express from 'express';
import type { JWTPayload } from 'jose';
import { createApp } from '../../src/app.js';
import { readConfig } from '../../src/config.js';
import { join } from 'node:path';
import { closeDatabases, memoryDatabases, openDatabases } from '../../src/db.js';
import { createAccountStore } from '../../src/store/accounts.js';
import { createAuditLog } from '../../src/store/audit.js';
import { createRuleStore } from '../../src/rules/store.js';
import { createRuleEngine } from '../../src/rules/engine.js';
import { createMailService } from '../../src/mail/service.js';
import { createWebhookRuntime, type WebhookRuntimeOptions } from '../../src/webhooks/index.js';
import type { AnyTool } from '../../src/mcp/registry.js';
import type { AccountCreate, Config, Deps, MailBackendFactory, Role } from '../../src/types.js';
import { createFakeMail } from './fake-mail.js';
import { accessClaims, ISSUER, mint, PUBLIC_URL, startJwks, type Keys } from './jwks.js';

export { HOST, PUBLIC_URL } from './jwks.js';

export const GROUPS = { read: 'mm-read', write: 'mm-write', admin: 'mm-admin' } as const;

export type ApiKeyKind = Role | 'scoped' | 'scopedAdmin';
export const API_KEYS: Record<ApiKeyKind, string> = {
  read: 'mm_test_read_0123456789abcdefghijklmnopqr',
  write: 'mm_test_write_0123456789abcdefghijklmnopq',
  admin: 'mm_test_admin_0123456789abcdefghijklmnopq',
  scoped: 'mm_test_scoped_0123456789abcdefghijklmnop',
  scopedAdmin: 'mm_test_scoped_admin_0123456789abcdefghij',
};

/** The UI proxy secret of `ui: true` (tests assert it never appears in a reply or a log line). */
export const UI_PROXY_SECRET = 'ui-proxy-secret-Hq7Zp2Lw9Rt4Xv8Nb3Mk6Jd0';

export interface UiUser { username: string; uid?: string; groups?: string[]; secret?: string | null }

/** The headers the proxy adds for a UI user (a role → the user `ui-<role>` in that role's group). */
export function uiHeaders(who: Role | 'none' | UiUser): Record<string, string> {
  const u: UiUser = typeof who === 'string'
    ? { username: `ui-${who}-person`, uid: `uid${who}0123456789abcdef`, groups: who === 'none' ? ['someone-else'] : [GROUPS[who]] }
    : who;
  const h: Record<string, string> = { 'X-Authentik-Username': u.username };
  if (u.uid !== undefined) h['X-Authentik-Uid'] = u.uid;
  if (u.groups) h['X-Authentik-Groups'] = u.groups.join('|');
  const secret = u.secret === undefined ? UI_PROXY_SECRET : u.secret;
  if (secret !== null) h['X-MailManager-Proxy-Secret'] = secret;
  return h;
}

export const SEED_ACCOUNTS: AccountCreate[] = [
  { id: 'soc', name: 'SOC shared mailbox', host: 'imap.example.test', username: 'soc@example.test', allow_writes: true },
  { id: 'hr', name: 'HR shared mailbox', host: 'imap.example.test', username: 'hr@example.test', allow_writes: false },
];

/** The IMAP passwords of the seeded accounts (tests assert they never appear in a reply or a log line). */
export const SEED_PASSWORDS: Record<string, string> = {
  'soc@example.test@imap.example.test': 'pw-soc-Zq8rT2vLx9',
  'hr@example.test@imap.example.test': 'pw-hr-Kp3mW7nBy4',
};

export function testEnv(keys: Keys, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    MAILMANAGER_DB_PATH: ':memory:',
    SECRETS_DIR: '/nonexistent-secrets-dir',
    MAILMANAGER_PUBLIC_URL: PUBLIC_URL,
    MAILMANAGER_ALLOWED_HOSTS: '127.0.0.1',
    MAILMANAGER_OIDC_ISSUER: ISSUER,
    MAILMANAGER_OIDC_JWKS_URL: keys.jwksUrl,
    MAILMANAGER_GROUP_READ: GROUPS.read,
    MAILMANAGER_GROUP_WRITE: GROUPS.write,
    MAILMANAGER_GROUP_ADMIN: GROUPS.admin,
    MAILMANAGER_API_KEYS: JSON.stringify([
      { name: 'test-read', key: API_KEYS.read, role: 'read' },
      { name: 'test-write', key: API_KEYS.write, role: 'write' },
      { name: 'test-admin', key: API_KEYS.admin, role: 'admin' },
      { name: 'test-scoped', key: API_KEYS.scoped, role: 'write', accounts: ['soc'] },
      { name: 'test-scoped-admin', key: API_KEYS.scopedAdmin, role: 'admin', accounts: ['soc'] },
    ]),
    MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify(SEED_PASSWORDS),
    MAILMANAGER_RATE_LIMIT_PER_MIN: '0',
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]; else env[k] = v;
  }
  return env;
}

export interface HarnessOptions {
  /** Env overrides; a value of undefined removes the default. */
  env?: Record<string, string | undefined>;
  /** Accounts to create (default SEED_ACCOUNTS). */
  accounts?: AccountCreate[];
  now?: () => number;
  /** MCP tool set override (with MAILMANAGER_MCP_ENABLED=true). */
  mcp?: { tools?: readonly AnyTool[] };
  /** Data directory: the four database files on disk there (default: four in-memory files). */
  dataDir?: string;
  /** Web UI on (MAILMANAGER_UI_ENABLED=true, MAILMANAGER_UI_PROXY_SECRET=UI_PROXY_SECRET); `env` still wins. */
  ui?: boolean;
  /** Mailbox backend (default: the fake's factory). The integration suite passes the real imapBackendFactory. */
  factory?: MailBackendFactory;
  /**
   * Webhook runtime options (clock, jitter, fetch). The watcher exists only with MAILMANAGER_WEBHOOKS_ENABLED=true; the
   * harness never starts the watcher's or the sender's timers: tests drive `deps.webhooks.watcher.pollAccount` and
   * `deps.webhooks.sender.runOnce` themselves.
   */
  webhooks?: WebhookRuntimeOptions;
}

export type FakeMail = ReturnType<typeof createFakeMail>;

export interface Harness {
  /** http://127.0.0.1:<port> of the listening app: pass to supertest / fetch. */
  url: string;
  app: express.Application;
  config: Config;
  deps: Deps;
  fake: FakeMail;
  keys: Keys;
  /** An OAuth access token: a role (groups mm-read / mm-write / mm-admin) or claims merged over accessClaims(). */
  tokenFor: (who: Role | JWTPayload) => Promise<string>;
  /** A configured API key: 'read' | 'write' | 'admin' (all accounts), 'scoped' (write, ['soc']), 'scopedAdmin' (admin, ['soc']). Default admin. */
  apiKey: (kind?: ApiKeyKind) => string;
  close: () => Promise<void>;
}

export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const keys = await startJwks();
  const uiEnv = opts.ui ? { MAILMANAGER_UI_ENABLED: 'true', MAILMANAGER_UI_PROXY_SECRET: UI_PROXY_SECRET } : {};
  const dirEnv = opts.dataDir ? { MAILMANAGER_DB_PATH: join(opts.dataDir, 'mailmanager.db') } : {};
  const env = testEnv(keys, { ...uiEnv, ...dirEnv, ...(opts.env ?? {}) });
  const config = readConfig(env);
  // the production layout: four separate files (in memory unless a data directory is given)
  const dbs = opts.dataDir ? openDatabases(config.dbPaths) : memoryDatabases();
  const db = dbs.config;
  const accounts = createAccountStore(db, undefined, { history: dbs.history, diag: dbs.diag });
  try {
    for (const a of opts.accounts ?? SEED_ACCOUNTS) accounts.create(a);
  } catch (e) {
    // A refused account must not leave the JWKS server open (Jest would never exit).
    closeDatabases(dbs);
    await keys.close();
    throw e;
  }
  const audit = createAuditLog(dbs.audit, opts.now);
  const rules = createRuleStore(db, { history: dbs.history });
  const fake = createFakeMail();
  // log history + error log on diag.db; no restart marker / crash hook (one process, many apps). Timers never fire in
  // a test (flushMs): tests call deps.diag.flush() before reading.
  const diag = createDiagRuntime(dbs.diag, { logHistory: config.logHistory, build: { version: 'test', git_sha: null }, flushMs: 3_600_000, ...(opts.now ? { now: opts.now } : {}) });
  const mail = createMailService({ config, accounts, audit, factory: opts.factory ?? fake.factory, observe: ev => diag.trace.record(ev) });
  const engine = config.rules.enabled ? createRuleEngine({ config, accounts, rules, mail }) : null;
  const webhooks = createWebhookRuntime({ config, db, accounts, mail }, opts.webhooks);
  const deps: Deps = { config, db, dbs, accounts, rules, audit, mail, engine, webhooks, diag, env };
  let built: ReturnType<typeof createApp>;
  try {
    built = createApp(deps, { ...(opts.now ? { now: opts.now } : {}), ...(opts.mcp ? { mcp: opts.mcp } : {}) });
  } catch (e) {
    await mail.close();
    diag.stop('test');
    closeDatabases(dbs);
    await keys.close();
    throw e;
  }
  const server = http.createServer(built.app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url, app: built.app, config, deps, fake, keys,
    tokenFor: who => mint(keys.rsa, typeof who === 'string' ? accessClaims({ groups: [GROUPS[who]] }) : accessClaims(who)),
    apiKey: (kind = 'admin') => API_KEYS[kind],
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await engine?.stop();
      await webhooks.watcher?.stop();
      await webhooks.sender.stop();
      await built.close();
      await mail.close();
      diag.stop('test');
      closeDatabases(dbs);
      await keys.close();
    },
  };
}
