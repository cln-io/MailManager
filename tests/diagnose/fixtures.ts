/**
 * Self-contained fakes for the diagnose tests: a Config, in-memory stores and a MailService stub, with CANARY
 * values planted wherever a private value could hide (host, IMAP user, password, API key, subject, folder name).
 * No module is needed besides src/db.ts.
 */
import { openDb } from '../../src/db.js';
import { MailError } from '../../src/types.js';
import type { Account, AccountStore, AccountTestResult, AuditLog, Config, Deps, MailService, Principal, Rule, RuleEngine, RuleStore } from '../../src/types.js';

export const CANARY = {
  host: 'imap.canary-host.example.test',
  user: 'canary-imap-user@canary-host.example.test',
  password: 'CanaryPassw0rd-zz9',
  apiKey: 'mm_canaryapikey0123456789abcdefghijklmnop',
  subject: 'Canary Subject Quarterly Invoice',
  folder: 'CanaryFolder/Invoices',
  issuer: 'https://canary-issuer.example.test/o/app/',
  token: 'eyJhbGciOiJSUzI1NiJ9.canarytokenpayload.canarysignature',
};

/** Every canary value as a string to search for. */
export const CANARY_VALUES: string[] = Object.values(CANARY).concat(['canary-host', 'CanaryPassw0rd', 'canaryapikey', 'Canary Subject', 'CanaryFolder']);

export function assertNoCanary(text: string): void {
  for (const v of CANARY_VALUES) {
    if (text.toLowerCase().includes(v.toLowerCase())) throw new Error(`canary value leaked: ${v}`);
  }
}

export function makeConfig(over: Partial<Config> = {}): Config {
  const base: Config = {
    port: 3000,
    logLevel: 'info',
    dbPath: ':memory:',
    dbPaths: { config: ':memory:', history: ':memory:', audit: ':memory:', diag: ':memory:' },
    logHistory: { maxLines: 20_000, days: 7, maxBytes: 16 * 1024 * 1024 },
    retentionDays: 30,
    auditMaxRows: 5000,
    auditMinKeepHours: 24,
    auditHardMaxRows: 50000,
    ruleRunsMaxRows: 5000,
    logRingSize: 2000,
    sourceUrl: 'https://git.example.test/mailmanager',
    auth: {
      oidcConfigured: true, issuer: CANARY.issuer, jwksUrl: `${CANARY.issuer}jwks/`, audience: 'mailmanager',
      allowedAlgs: ['RS256'], clockSkewSec: 60, requiredScope: '', groupRead: 'mm-read', groupWrite: 'mm-write', groupAdmin: 'mm-admin',
      apiKeys: [{ name: 'ingest-prod', keySha256: 'a'.repeat(64), role: 'write', accounts: null }],
    },
    api: { publicUrl: 'https://mail.canary-host.example.test', allowedHosts: ['mail.canary-host.example.test'], bodyLimitBytes: 65536, rateLimitPerMin: 120 },
    mail: {
      writesEnabled: false, allowInsecureTls: false, maxMessageBytes: 25 * 1024 * 1024, textClipChars: 20000,
      connectTimeoutMs: 10000, opTimeoutMs: 30000, idleCloseMs: 60000,
      resolveCredential: (username, host) => (username === CANARY.user && host === CANARY.host ? { status: 'found', password: CANARY.password } : { status: 'missing' }),
      pgp: { enabled: false, maxDecryptedBytes: 25 * 1024 * 1024, keyCount: () => 0, resolveKeys: () => [] },
    },
    rules: { enabled: false, minPollSec: 30, maxPerPoll: 200 },
    mcp: {
      enabled: true, resourceUrl: 'https://mail.canary-host.example.test/mcp', resourcePath: '/mcp', resourceMetadataUrl: '',
      issuer: CANARY.issuer, jwksUrl: '', audience: '', alsoAudiences: [], allowedAlgs: ['RS256'], clockSkewSec: 60, requiredScope: '', userGroup: '',
      allowedHosts: [], allowedOrigins: [], bodyLimit: '1mb', bodyLimitBytes: 1048576, rateLimitPerMin: 60, toolTimeoutMs: 30000,
      replyBudgetBytes: 100000, groups: { mail: { enabled: true, scope: '', userGroup: '' }, move: { enabled: false, scope: '', userGroup: '' } },
    },
    ui: { enabled: false, proxySecretSha256: '' },
    webhooks: {
      enabled: false, allowedHosts: [], minPollSec: 30, maxPerPoll: 200, timeoutMs: 10000, maxAttempts: 6, deliveriesMaxRows: 5000, maxBacklog: 1000,
      resolveSecret: () => ({ status: 'missing' }),
    },
    errors: [`MAILMANAGER_OIDC_JWKS_URL is not a URL: ${CANARY.issuer}bad ${CANARY.password}`],
    mcpErrors: [`MAILMANAGER_MCP_RESOURCE_URL host ${CANARY.host} not in MAILMANAGER_ALLOWED_HOSTS`],
    uiErrors: [],
    warnings: [],
  };
  return { ...base, ...over };
}

const NOW = '2026-12-16T10:00:00.000Z';

export function makeAccount(over: Partial<Account> = {}): Account {
  return {
    id: 'soc', name: 'SOC shared box', host: CANARY.host, port: 993, tls: 'implicit', tls_verify: true, username: CANARY.user,
    auth_type: 'password', enabled: true, allow_writes: false, poll_interval_sec: 60, created_at: NOW, updated_at: NOW,
    last_ok_at: null, last_error: null, last_error_at: null, ...over,
  };
}

export function makeRule(over: Partial<Rule> = {}): Rule {
  return {
    id: 1, account_id: 'soc', name: `move ${CANARY.subject}`, enabled: true, priority: 10, folder: CANARY.folder,
    match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: CANARY.subject }] },
    actions: [{ type: 'move', folder: CANARY.folder }], stop: false, mode: 'live', created_at: NOW, updated_at: NOW, ...over,
  };
}

export interface FakeOpts {
  config?: Config;
  accounts?: Account[];
  rules?: Rule[];
  engine?: RuleEngine | null;
  testResult?: AccountTestResult & Record<string, unknown>;
}

export function makeDeps(o: FakeOpts = {}): Deps {
  const accounts = o.accounts ?? [makeAccount()];
  const rules = o.rules ?? [];
  const accountStore: AccountStore = {
    list: () => accounts,
    get: id => accounts.find(a => a.id === id) ?? null,
    create: () => { throw new Error('not used'); },
    update: () => { throw new Error('not used'); },
    remove: () => false, sweepTombstones: () => ({ cleaned: 0, pending: 0 }),
    noteOk: () => {},
    noteError: () => {},
  };
  const ruleStore: RuleStore = {
    list: id => rules.filter(r => r.account_id === id),
    get: (id, rid) => rules.find(r => r.account_id === id && r.id === rid) ?? null,
    create: () => { throw new Error('not used'); },
    update: () => { throw new Error('not used'); },
    remove: () => false,
    accountsWithEnabledRules: () => [...new Set(rules.filter(r => r.enabled).map(r => r.account_id))],
    getCursor: () => null,
    setCursor: () => {},
    recordRun: () => {},
    getProgress: () => null,
    setProgress: () => {},
    listRuns: () => ({ runs: [], next_before_id: null }),
  };
  const audit: AuditLog = { begin: () => ({ done: () => {} }), record: () => {}, list: () => [] };
  const testResult = o.testResult ?? { ok: false, stage: 'login', code: 'mailbox_auth_failed', folders: null, capabilities: ['IMAP4rev1', 'AUTH=PLAIN', `X-${CANARY.host}`, CANARY.password], ms: 123.4, stages: [{ stage: 'credential', ms: 1.2, ok: true }, { stage: 'login', ms: 120.4, ok: false }, { stage: 'bogus' as 'list', ms: 5, ok: true }] };
  const unused = (): never => { throw new Error('not used'); };
  const mail: MailService = {
    // like MailService: the caller's account allow list is enforced here
    testAccount: async (p, id) => {
      if (p.accounts && !p.accounts.includes(id)) throw new MailError('forbidden', 'This caller may not use this account.');
      if (!accounts.some(a => a.id === id)) throw new MailError('account_not_found', 'No such account.');
      return testResult;
    },
    listFolders: unused, createFolder: unused, listMessages: unused, getMessage: unused, getRaw: unused, getAttachment: unused, getDecryptedRaw: unused,
    move: unused, copy: unused, setFlags: unused, prefixSubject: unused, folderStatus: unused, listSince: unused,
    connectionStates: () => Object.fromEntries(accounts.map(a => [a.id, { connected: true, last_used_at: NOW }])),
    drop: async () => {},
    close: async () => {},
  };
  return { config: o.config ?? makeConfig(), db: openDb(':memory:'), accounts: accountStore, rules: ruleStore, audit, mail, engine: o.engine ?? null };
}

export function principal(over: Partial<Principal> = {}): Principal {
  return { kind: 'user', name: 'operator', sub: 'sub-1', role: 'admin', groups: ['mm-admin'], scopes: ['openid'], clientId: 'cli', accounts: null, ...over };
}

/** An environment with canary secret values (the report may say "set", never the value). */
export function canaryEnv(): NodeJS.ProcessEnv {
  return {
    MAILMANAGER_API_KEYS: JSON.stringify([{ name: 'ingest-prod', key: CANARY.apiKey, role: 'write' }]),
    MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify({ [`${CANARY.user}@${CANARY.host}`]: CANARY.password }),
    MAILMANAGER_OIDC_ISSUER: CANARY.issuer,
    MAILMANAGER_PUBLIC_URL: `https://${CANARY.host}`,
    MAILMANAGER_WRITES_ENABLED: 'false',
    MAILMANAGER_TOKEN: CANARY.token,
    SECRETS_DIR: '/nonexistent-secrets-dir-for-tests',
  };
}
