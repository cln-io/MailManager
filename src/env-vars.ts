/**
 * THE table of every environment variable the server reads (docs/SCOPE.md §11), besides the per-group MCP
 * variables derived from src/groups.ts (`MAILMANAGER_MCP_ENABLE_<GROUP>`, `…_SCOPE_<GROUP>`, `…_USER_GROUP_<GROUP>`).
 * README and .env.example are generated from it (scripts/gen-env.ts), and tests/config.test.ts holds
 * src/config.ts to exactly this set.
 *
 * Fail closed: ANY variable starting with `MAILMANAGER_` that is neither here nor a group variable is a
 * configuration error (/api and /mcp answer 503 naming the variable, never its value): a retired name or a typo
 * must never silently drop an authorization or safety setting.
 */
import { GROUP_NAMES } from './groups.js';

export interface EnvVar {
  name: string;
  default: string;
  secret?: boolean;
  required?: boolean;
  /** Read by the CLI only (src/cli/), never by the server. */
  cliOnly?: boolean;
  meaning: string;
}

export const ENV_VARS: readonly EnvVar[] = [
  // ---- core
  { name: 'PORT', default: '3000', meaning: 'HTTP port' },
  { name: 'LOG_LEVEL', default: 'info', meaning: 'debug / info / warn / error' },
  ...(['app', 'api', 'mcp', 'tool', 'mail', 'rules', 'auth', 'db', 'webhooks'] as const).map(ch => ({ name: `LOG_LEVEL_${ch.toUpperCase()}`, default: '(LOG_LEVEL)', meaning: `level of the ${ch} channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md` })),
  { name: 'LOG_FORMAT', default: 'json', meaning: 'json (one JSON object per line, the contract) or pretty (readable; honoured only when stdout is a terminal, else json)' },
  { name: 'MAILMANAGER_SLOW_OP_MS', default: '5000', meaning: 'a request or mailbox call that takes at least this many ms is logged at warn with slow: true (0 = off; 0-3600000)' },
  { name: 'SECRETS_DIR', default: '/run/secrets', meaning: 'folder searched for a secret named like its variable when the variable is unset' },
  { name: 'MAILMANAGER_DB_PATH', default: '/data/mailmanager.db', meaning: 'the single-file database of earlier releases: split into the four files below at the first start and kept as <name>.migrated-<date> (docs/UPGRADING.md); its directory is the data directory (:memory: in tests)' },
  { name: 'MAILMANAGER_CONFIG_DB_PATH', default: '<data dir>/config.db', meaning: 'accounts, rules, webhooks and the work state that commits with them (cursors, progress markers, the webhook outbox): the file to back up' },
  { name: 'MAILMANAGER_HISTORY_DB_PATH', default: '<data dir>/history.db', meaning: 'what rules did (rule_runs; pruned)' },
  { name: 'MAILMANAGER_AUDIT_DB_PATH', default: '<data dir>/audit.db', meaning: 'the audit table (pruned; the `audit` log channel is the record)' },
  { name: 'MAILMANAGER_DIAG_DB_PATH', default: '<data dir>/diag.db', meaning: 'troubleshooting data: log history, error log, IMAP traces, process runs (disposable: delete it while stopped)' },
  { name: 'MAILMANAGER_RETENTION_DAYS', default: '30', meaning: 'days of rule_runs and audit rows kept (0 = no age bound; the row caps still apply)' },
  { name: 'MAILMANAGER_AUDIT_MAX_ROWS', default: '5000', meaning: 'newest audit rows kept (0 = no cap); pruned at start, daily and every 500 inserts' },
  { name: 'MAILMANAGER_AUDIT_MIN_KEEP_HOURS', default: '24', meaning: 'the audit row cap never removes a row younger than this many hours (0 = no floor; 0-8760); the `audit` log channel is the full record' },
  { name: 'MAILMANAGER_AUDIT_HARD_MAX_ROWS', default: '50000', meaning: 'hard ceiling of the audit table the floor cannot override (default 10 × MAILMANAGER_AUDIT_MAX_ROWS; at least that cap; 0 not allowed); dropping rows inside the floor logs an error' },
  { name: 'MAILMANAGER_RULE_RUNS_MAX_ROWS', default: '5000', meaning: 'newest rule_runs rows kept (0 = no cap); pruned at start, daily and every 500 inserts' },
  { name: 'MAILMANAGER_LOG_HISTORY_MAX_LINES', default: '20000', meaning: 'log lines kept in diag.db for GET /api/v1/diagnose/logs?source=history (0 = no history, the ring only; up to 1000000)' },
  { name: 'MAILMANAGER_LOG_HISTORY_DAYS', default: '7', meaning: 'days of log history (and IMAP traces) kept in diag.db (1-365)' },
  { name: 'MAILMANAGER_LOG_HISTORY_MAX_BYTES', default: '16777216', meaning: 'bytes of stored log lines kept in diag.db (1 MiB - 1 GiB)' },
  { name: 'MAILMANAGER_LOG_RING_SIZE', default: '2000', meaning: 'recent log lines kept in memory for GET /api/v1/diagnose/logs (0 = off; 1-50000, below 100 counts as 100)' },
  // ---- auth
  { name: 'MAILMANAGER_OIDC_ISSUER', default: '', meaning: 'exact `iss` of the identity provider\'s access tokens (unset with the JWKS URL = API keys only)' },
  { name: 'MAILMANAGER_OIDC_JWKS_URL', default: '', meaning: 'JWKS URL of the identity provider (https unless loopback)' },
  { name: 'MAILMANAGER_OIDC_AUDIENCE', default: '', meaning: 'expected `aud` of REST access tokens (default: MAILMANAGER_PUBLIC_URL)' },
  { name: 'MAILMANAGER_OIDC_ALLOWED_ALGS', default: 'RS256,ES256', meaning: 'accepted token algorithms (asymmetric only)' },
  { name: 'MAILMANAGER_OIDC_CLOCK_SKEW_SEC', default: '30', meaning: 'token clock tolerance in seconds' },
  { name: 'MAILMANAGER_OIDC_REQUIRED_SCOPE', default: '', meaning: 'scope every REST access token must carry (empty = none)' },
  { name: 'MAILMANAGER_GROUP_READ', default: '', meaning: 'identity-provider group with role read (unset = every valid token may read)' },
  { name: 'MAILMANAGER_GROUP_WRITE', default: '', meaning: 'identity-provider group with role write (unset = role write is not reachable by token)' },
  { name: 'MAILMANAGER_GROUP_ADMIN', default: '', meaning: 'identity-provider group with role admin (unset = role admin is not reachable by token)' },
  { name: 'MAILMANAGER_API_KEYS', default: '', secret: true, meaning: 'JSON array of server-to-server keys: [{ "name", "key": "mm_…" (>= 32 chars), "role", "accounts"? }]' },
  // ---- api
  { name: 'MAILMANAGER_PUBLIC_URL', default: '', meaning: 'public base URL, e.g. https://mail.example.test (its host is always an allowed Host)' },
  { name: 'MAILMANAGER_ALLOWED_HOSTS', default: '', meaning: 'extra Host names accepted (comma list; with no public URL and no list, any Host)' },
  { name: 'MAILMANAGER_BODY_LIMIT', default: '256kb', meaning: 'REST request body limit, read only after the token check (max 16mb)' },
  { name: 'MAILMANAGER_RATE_LIMIT_PER_MIN', default: '300', meaning: 'REST requests per caller per minute (0 = off)' },
  // ---- mail
  { name: 'MAILMANAGER_WRITES_ENABLED', default: 'false', meaning: 'allow move / copy / flag / create-folder at all (each account also needs allow_writes)' },
  { name: 'MAILMANAGER_IMAP_CREDENTIALS', default: '', secret: true, meaning: 'JSON object keyed user@host or user@host:port; value = password, or a file path starting with / (read at connect time)' },
  { name: 'MAILMANAGER_ALLOW_INSECURE_TLS', default: 'false', meaning: 'permit accounts with tls_verify false (never in production)' },
  { name: 'MAILMANAGER_MAX_MESSAGE_BYTES', default: '26214400', meaning: 'largest message fetched whole (announced size; over = too_large)' },
  { name: 'MAILMANAGER_TEXT_CLIP_CHARS', default: '20000', meaning: 'characters of body text returned (a clipped body says text_truncated)' },
  { name: 'MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS', default: '15000', meaning: 'IMAP connect + login time limit' },
  { name: 'MAILMANAGER_IMAP_OP_TIMEOUT_MS', default: '60000', meaning: 'time limit of one IMAP operation' },
  { name: 'MAILMANAGER_IMAP_IDLE_CLOSE_MS', default: '300000', meaning: 'an unused mailbox connection is closed after this long' },
  // ---- pgp (SCOPE §17, docs/PGP.md)
  { name: 'MAILMANAGER_PGP_ENABLED', default: 'false', meaning: 'decrypt received PGP mail on request (off = the PGP library is never loaded and decrypt requests answer 403 pgp_disabled). Once on, anyone with role read on an account can read its encrypted mail' },
  { name: 'MAILMANAGER_PGP_KEYS', default: '', secret: true, meaning: 'JSON object keyed by account id: { "private_key": armored key or /file, "passphrase"?: value or /file } or an array of those (rotation: every key is tried); files re-read at use time; a key is only ever tried for its own account' },
  { name: 'MAILMANAGER_PGP_MAX_DECRYPTED_BYTES', default: '26214400', meaning: 'largest plaintext of one decryption, enforced while decrypting / decompressing (over = too_large)' },
  // ---- rules
  { name: 'MAILMANAGER_RULES_ENABLED', default: 'false', meaning: 'run the rule poller (rules can be stored and tested either way)' },
  { name: 'MAILMANAGER_RULES_MIN_POLL_SEC', default: '30', meaning: 'floor of an account\'s poll_interval_sec' },
  { name: 'MAILMANAGER_RULES_MAX_PER_POLL', default: '200', meaning: 'messages read per account per poll' },
  // ---- mcp
  { name: 'MAILMANAGER_MCP_ENABLED', default: 'false', meaning: 'serve POST /mcp and the OAuth metadata documents (off = 404)' },
  { name: 'MAILMANAGER_MCP_RESOURCE_URL', default: '', meaning: 'public URL of /mcp (default: MAILMANAGER_PUBLIC_URL + /mcp)' },
  { name: 'MAILMANAGER_MCP_AUDIENCE', default: '', meaning: 'expected `aud` of MCP access tokens; unset = MAILMANAGER_MCP_RESOURCE_URL or the REST audience (MAILMANAGER_OIDC_AUDIENCE), so one token works on /api and /mcp; set = only this value' },
  { name: 'MAILMANAGER_MCP_REQUIRED_SCOPE', default: '', meaning: 'scope every MCP access token must carry (empty = none)' },
  { name: 'MAILMANAGER_MCP_USER_GROUP', default: '', meaning: 'identity-provider group required for any MCP access' },
  { name: 'MAILMANAGER_MCP_ALLOWED_ORIGINS', default: '', meaning: 'allowed browser Origins of /mcp (an absent Origin always passes)' },
  { name: 'MAILMANAGER_MCP_BODY_LIMIT', default: '512kb', meaning: 'MCP request body limit, read only after the token check (max 16mb)' },
  { name: 'MAILMANAGER_MCP_RATE_LIMIT_PER_MIN', default: '120', meaning: 'MCP requests per user per minute (0 = off)' },
  { name: 'MAILMANAGER_MCP_TOOL_TIMEOUT_MS', default: '45000', meaning: 'time limit of one tool call' },
  { name: 'MAILMANAGER_MCP_REPLY_BUDGET_BYTES', default: '25000', meaning: 'byte budget of one tool reply' },
  // ---- ui
  { name: 'MAILMANAGER_UI_ENABLED', default: 'false', meaning: 'serve the web UI under /ui (docs/UI.md; off = 404). Reached through Traefik WITH Authentik forward auth' },
  { name: 'MAILMANAGER_UI_PROXY_SECRET', default: '', secret: true, meaning: 'value Traefik sends as X-MailManager-Proxy-Secret on the UI router only (>= 32 chars); the X-Authentik-* identity headers are trusted only with it. UI enabled without it: /ui answers 503' },
  // ---- webhooks (docs/WEBHOOKS.md)
  { name: 'MAILMANAGER_WEBHOOKS_ENABLED', default: 'false', meaning: 'run the webhook watcher and sender (webhooks can be stored and inspected either way; an explicit test is always allowed)' },
  { name: 'MAILMANAGER_WEBHOOK_ALLOWED_HOSTS', default: '', meaning: 'REQUIRED for delivery: the only destinations a webhook may call, comma list of host (https, 443), host:port (https) or http://host:port; exact, no wildcards or ranges' },
  { name: 'MAILMANAGER_WEBHOOK_SECRETS', default: '', secret: true, meaning: 'JSON object of signing secrets keyed "<account id>/<webhook name>" or "*" (default); value = secret (>= 32 chars) or a file path starting with /; re-read at every send' },
  { name: 'MAILMANAGER_WEBHOOKS_MIN_POLL_SEC', default: '30', meaning: 'floor of an account\'s poll_interval_sec for the webhook watcher' },
  { name: 'MAILMANAGER_WEBHOOKS_MAX_PER_POLL', default: '200', meaning: 'messages read per account and folder per webhook poll' },
  { name: 'MAILMANAGER_WEBHOOK_TIMEOUT_MS', default: '10000', meaning: 'time limit of one webhook request' },
  { name: 'MAILMANAGER_WEBHOOK_MAX_ATTEMPTS', default: '6', meaning: 'attempts per delivery before it is marked failed (backoff 1 m, 5 m, 15 m, 1 h, 6 h)' },
  { name: 'MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS', default: '5000', meaning: 'row cap of the delivered / failed rows of webhook_deliveries (oldest pruned; also MAILMANAGER_RETENTION_DAYS); pending / held rows are never pruned' },
  { name: 'MAILMANAGER_WEBHOOK_MAX_BACKLOG', default: '1000', meaning: 'undelivered (pending + held) deliveries kept per webhook (10-100000); over it the oldest is marked failed (backlog_overflow) - an event is dropped, with a warn line and a diagnose finding' },
  // ---- build info (set by the image build)
  { name: 'MAILMANAGER_VERSION', default: '', meaning: 'build info (set by the image build)' },
  { name: 'MAILMANAGER_GIT_SHA', default: '', meaning: 'build info (set by the image build)' },
  { name: 'MAILMANAGER_BUILD_DATE', default: '', meaning: 'build info (set by the image build)' },
  { name: 'MAILMANAGER_SOURCE_URL', default: '', meaning: 'where users of this service get its source code (AGPL-3.0 section 13), shown by /healthz, /api/v1/status and the UI footer; absolute http(s) URL (default: the repository URL in package.json). Set it to your own repository when you run a modified version' },
  // ---- CLI only
  { name: 'MAILMANAGER_URL', default: '', cliOnly: true, meaning: 'CLI only: base URL of the server (default inside the container http://127.0.0.1:$PORT)' },
  { name: 'MAILMANAGER_TOKEN', default: '', cliOnly: true, secret: true, meaning: 'CLI only: API key or access token (a value starting with / is a file)' },
];

const upper = (group: string): string => group.toUpperCase().replace(/[^A-Z0-9]/g, '_');
export const mcpEnableVar = (group: string): string => `MAILMANAGER_MCP_ENABLE_${upper(group)}`;
export const mcpScopeVar = (group: string): string => `MAILMANAGER_MCP_SCOPE_${upper(group)}`;
export const mcpUserGroupVar = (group: string): string => `MAILMANAGER_MCP_USER_GROUP_${upper(group)}`;

/** The three derived variable names of every MCP tool group. */
export function mcpGroupVarNames(): string[] {
  return GROUP_NAMES.flatMap(g => [mcpEnableVar(g), mcpScopeVar(g), mcpUserGroupVar(g)]);
}

/** Every name the server knows: the table plus the derived group variables. */
export function knownEnvNames(): Set<string> {
  return new Set([...ENV_VARS.map(v => v.name), ...mcpGroupVarNames()]);
}

/** MAILMANAGER_* variables that are set but unknown (names only, sorted). */
export function unknownServerVars(env: NodeJS.ProcessEnv): string[] {
  const known = knownEnvNames();
  return Object.keys(env).filter(n => n.startsWith('MAILMANAGER_') && !known.has(n)).sort();
}

export const ENV_TABLE_BEGIN = '<!-- BEGIN GENERATED: environment (npm run gen:env) -->';
export const ENV_TABLE_END = '<!-- END GENERATED: environment -->';
export const ENV_FILE_BEGIN = '# BEGIN GENERATED: environment (npm run gen:env)';
export const ENV_FILE_END = '# END GENERATED: environment';

export function envMarkdown(): string {
  return ['| variable | default | meaning |', '|---|---|---|',
    ...ENV_VARS.map(v => `| \`${v.name}\` | ${v.required ? 'required' : v.default ? `\`${v.default}\`` : '—'} | ${v.meaning}${v.secret ? ' (secret: docker-secret file supported)' : ''} |`)].join('\n');
}

export function envFile(): string {
  return ENV_VARS.filter(v => !v.cliOnly)
    .map(v => `# ${v.meaning}${v.secret ? ' (secret)' : ''}\n#${v.name}=${v.default}`).join('\n');
}
