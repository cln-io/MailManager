/**
 * The OpenAPI 3.1 document of the REST API (docs/SCOPE.md §6 and §15), served at GET /api/v1/openapi.json.
 * Hand-built; tests/api/openapi.test.ts holds it to every route the router registers.
 */
import { buildInfo } from '../build-info.js';
import { ERROR_STATUS, type Config } from '../types.js';

type Obj = Record<string, unknown>;

const ref = (name: string): Obj => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: Obj): Obj => ({ 'application/json': { schema } });
const ok = (description: string, schema: Obj): Obj => ({ description, content: json(schema) });
const errors = (...statuses: number[]): Obj => Object.fromEntries(statuses.map(s => [String(s), { $ref: `#/components/responses/E${s}` }]));
const COMMON = [401, 403, 429, 500, 503];

const pathParam = (name: string, description: string, schema: Obj = { type: 'string' }): Obj => ({ name, in: 'path', required: true, description, schema });
const queryParam = (name: string, description: string, schema: Obj = { type: 'string' }): Obj => ({ name, in: 'query', required: false, description, schema });

const ACCOUNT = pathParam('id', 'account id', { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' });
const MID = pathParam('mid', 'opaque message id (m_…)', { type: 'string', pattern: '^m_[A-Za-z0-9_-]+$' });
const RID = pathParam('rid', 'rule id', { type: 'integer', minimum: 1 });
const WID = pathParam('wid', 'webhook id', { type: 'integer', minimum: 1 });
const DID = pathParam('did', 'delivery row id', { type: 'integer', minimum: 1 });
const ERRID = pathParam('id', 'error group id', { type: 'integer' });
const DBNAME = pathParam('db', 'database file', { type: 'string', enum: ['config', 'history', 'audit', 'diag'] });
const UNRESTRICTED = 'admin without an account restriction';

function op(summary: string, role: string | null, extra: Obj, responses: Obj): Obj {
  return {
    summary,
    ...(role ? { description: `Role: ${role}.`, security: [{ bearer: [] }] } : { security: [] }),
    ...extra,
    responses: { ...responses, ...(role ? errors(...COMMON) : {}) },
  };
}

const body = (schema: Obj): Obj => ({ requestBody: { required: true, content: json(schema) } });

export function buildOpenApi(config: Config): Obj {
  const accountFields: Obj = {
    name: { type: 'string', maxLength: 200 },
    host: { type: 'string', maxLength: 253 },
    username: { type: 'string', maxLength: 320 },
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    tls: { type: 'string', enum: ['implicit', 'starttls'] },
    tls_verify: { type: 'boolean' },
    enabled: { type: 'boolean' },
    allow_writes: { type: 'boolean' },
    poll_interval_sec: { type: 'integer', minimum: 5, maximum: 86400 },
  };
  const ruleBody: Obj = { type: 'object', description: 'name, match { mode, conditions[] }, actions[], enabled?, priority?, folder?, stop?, mode? (dry_run | live)' };
  const webhookFields: Obj = {
    name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,39}$' },
    url: { type: 'string', maxLength: 2048, description: 'https (or http to an http:// allow-list entry); no user:password@, no fragment; everything after the origin is a secret' },
    folder: { type: 'string', default: 'INBOX' },
    enabled: { type: 'boolean', default: true },
    payload: { type: 'string', enum: ['ids', 'envelope'], default: 'ids' },
  };
  const webhookBody = (required: string[]): Obj => ({ type: 'object', required, additionalProperties: false, properties: webhookFields });
  const binary = (type: string): Obj => ({ description: 'bytes (Content-Disposition: attachment)', content: { [type]: { schema: { type: 'string', contentMediaType: type } } } });

  const paths: Obj = {
    '/healthz': { get: op('Process up, build info, feature switches', null, {}, { 200: ok('ok', { type: 'object' }) }) },
    '/api/v1/status': { get: op('Accounts with connection state, switches, rule engine state', 'read', {}, { 200: ok('status', { type: 'object' }) }) },
    '/api/v1/openapi.json': { get: op('This document', 'read', {}, { 200: ok('OpenAPI 3.1', { type: 'object' }) }) },
    '/api/v1/accounts': {
      get: op('Accounts the caller may see', 'read', {}, { 200: ok('accounts', { type: 'object', properties: { accounts: { type: 'array', items: ref('Account') } } }) }),
      post: op('Create an account (no password: see MAILMANAGER_IMAP_CREDENTIALS)', 'admin',
        body({ type: 'object', required: ['id', 'name', 'host', 'username'], additionalProperties: false, properties: { id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' }, ...accountFields } }),
        { 201: ok('created', { type: 'object', properties: { account: ref('Account'), credential: { type: 'string', enum: ['found', 'missing', 'unreadable'] } } }), ...errors(400, 409) }),
    },
    '/api/v1/accounts/{id}': {
      get: op('One account', 'read', { parameters: [ACCOUNT] }, { 200: ok('account', { type: 'object', properties: { account: ref('Account'), credential: { type: 'string', enum: ['found', 'missing', 'unreadable'] }, pgp: { type: 'string', enum: ['configured', 'missing', 'disabled'] } } }), ...errors(404) }),
      patch: op('Change fields', 'admin', { parameters: [ACCOUNT], ...body({ type: 'object', additionalProperties: false, properties: accountFields }) }, { 200: ok('account', { type: 'object' }), ...errors(400, 404) }),
      delete: op('Remove the account, its rules and cursors (mail is untouched)', 'admin', { parameters: [ACCOUNT] }, { 200: ok('removed', { type: 'object' }), ...errors(404) }),
    },
    '/api/v1/accounts/{id}/pgp': {
      get: op('Configured PGP keys of the account: fingerprint, key ids, algorithm, created / expires, usable + reason (never key material; PGP on)', 'admin (without an account restriction)', { parameters: [ACCOUNT] }, { 200: ok('key report', ref('PgpKeyReport')), ...errors(404) }),
    },
    '/api/v1/accounts/{id}/test': { post: op('Connect, log in, list folders; reports the stage that failed', 'admin', { parameters: [ACCOUNT] }, { 200: ok('test result', ref('AccountTestResult')), ...errors(404) }) },
    '/api/v1/accounts/{id}/folders': {
      get: op('Folders', 'read', { parameters: [ACCOUNT, queryParam('counts', 'add messages / unseen counts', { type: 'boolean' })] }, { 200: ok('folders', { type: 'object' }), ...errors(404, 502, 504) }),
      post: op('Create a folder', 'write', { parameters: [ACCOUNT], ...body({ type: 'object', required: ['path'], properties: { path: { type: 'string' } } }) }, { 201: ok('created', { type: 'object' }), ...errors(400, 404, 502, 504) }),
    },
    '/api/v1/accounts/{id}/folder-status': {
      get: op('One folder: UIDVALIDITY, UIDNEXT, message count (one STATUS)', 'read', { parameters: [ACCOUNT, queryParam('folder', 'default INBOX')] }, { 200: ok('status', ref('FolderStatus')), ...errors(400, 404, 502, 504) }),
    },
    '/api/v1/accounts/{id}/messages': {
      get: op('List / search messages, newest first (keyset before_uid); with after_uid oldest first (keyset next_after_uid)', 'read', {
        parameters: [ACCOUNT,
          queryParam('folder', 'default INBOX'), queryParam('limit', '1-200, default 50', { type: 'integer', minimum: 1, maximum: 200 }),
          queryParam('before_uid', 'keyset cursor', { type: 'integer', minimum: 1 }),
          queryParam('after_uid', 'ascending mode: UIDs above this, oldest first (0 = from the start); not with before_uid', { type: 'integer', minimum: 0 }),
          queryParam('unseen', '', { type: 'boolean' }),
          queryParam('flagged', '', { type: 'boolean' }), queryParam('from', ''), queryParam('to', ''), queryParam('subject', ''),
          queryParam('text', ''), queryParam('since', 'ISO date'), queryParam('before', 'ISO date'), queryParam('message_id', 'RFC 5322 Message-ID')],
      }, { 200: ok('page', ref('MessagePage')), ...errors(400, 404, 502, 504) }),
    },
    '/api/v1/accounts/{id}/messages/{mid}': {
      get: op('Parsed message (with decrypt=true: the decrypted content, audited)', 'read', { parameters: [ACCOUNT, MID, queryParam('include', 'comma list: html, headers'), queryParam('decrypt', 'PGP: return the decrypted content (MAILMANAGER_PGP_ENABLED)', { type: 'boolean' })] }, { 200: ok('message', ref('MessageDetail')), ...errors(400, 404, 409, 413, 422, 504) }),
    },
    '/api/v1/accounts/{id}/messages/{mid}/decrypted': {
      get: op('Only decrypted bytes, as a download (audited): the decrypted MIME entity (PGP/MIME, message/rfc822) or the plaintext of ONE inline block (block required when there are several)', 'read', { parameters: [ACCOUNT, MID, queryParam('block', 'inline PGP: which armored block (0-based)', { type: 'integer', minimum: 0 })] }, { 200: binary('message/rfc822'), ...errors(404, 409, 413, 422, 504) }),
    },
    '/api/v1/accounts/{id}/messages/{mid}/raw': { get: op('message/rfc822 bytes (audited)', 'read', { parameters: [ACCOUNT, MID] }, { 200: binary('message/rfc822'), ...errors(404, 409, 413) }) },
    '/api/v1/accounts/{id}/messages/{mid}/attachments/{index}': {
      get: op('Attachment bytes, always application/octet-stream (audited); decrypt=true: the attachment as numbered by the decrypted view, decrypted', 'read', { parameters: [ACCOUNT, MID, pathParam('index', 'attachment index', { type: 'integer', minimum: 0 }), queryParam('decrypt', 'PGP: decrypt the attachment', { type: 'boolean' })] }, { 200: binary('application/octet-stream'), ...errors(404, 409, 413, 422, 504) }),
    },
    '/api/v1/accounts/{id}/messages/{mid}/move': { post: op('Move', 'write', { parameters: [ACCOUNT, MID], ...body(ref('MoveBody')) }, { 200: ok('done', ref('WriteResult')), ...errors(400, 404, 409) }) },
    '/api/v1/accounts/{id}/messages/{mid}/copy': { post: op('Copy', 'write', { parameters: [ACCOUNT, MID], ...body(ref('MoveBody')) }, { 200: ok('done', ref('WriteResult')), ...errors(400, 404, 409) }) },
    '/api/v1/accounts/{id}/messages/{mid}/flags': {
      post: op('Add / remove flags', 'write', { parameters: [ACCOUNT, MID], ...body({ type: 'object', properties: { add: { type: 'array', items: { type: 'string' } }, remove: { type: 'array', items: { type: 'string' } }, expect_message_id: { type: 'string' } } }) }, { 200: ok('done', ref('WriteResult')), ...errors(400, 404, 409) }),
    },
    '/api/v1/accounts/{id}/messages/{mid}/subject-prefix': {
      post: op('Put a prefix in front of the Subject: the message is replaced in its folder by a changed copy (new UID, new size; its DKIM signature no longer verifies). dry_run: nothing is written', 'write', { parameters: [ACCOUNT, MID], ...body(ref('SubjectPrefixBody')) }, { 200: ok('done', ref('SubjectPrefixResult')), ...errors(400, 404, 409, 413, 502, 504) }),
    },
    '/api/v1/accounts/{id}/rules': {
      get: op('Rules of the account', 'read', { parameters: [ACCOUNT] }, { 200: ok('rules', { type: 'object' }), ...errors(404) }),
      post: op('Create a rule', 'admin', { parameters: [ACCOUNT], ...body(ruleBody) }, { 201: ok('rule', { type: 'object' }), ...errors(400, 404) }),
    },
    '/api/v1/accounts/{id}/rules/{rid}': {
      get: op('One rule', 'read', { parameters: [ACCOUNT, RID] }, { 200: ok('rule', { type: 'object' }), ...errors(404) }),
      patch: op('Change a rule', 'admin', { parameters: [ACCOUNT, RID], ...body(ruleBody) }, { 200: ok('rule', { type: 'object' }), ...errors(400, 404) }),
      delete: op('Remove a rule', 'admin', { parameters: [ACCOUNT, RID] }, { 200: ok('removed', { type: 'object' }), ...errors(404) }),
    },
    '/api/v1/accounts/{id}/rules/{rid}/test': { post: op('Evaluate against the newest N messages of its folder; never acts', 'admin', { parameters: [ACCOUNT, RID] }, { 200: ok('matches', { type: 'object' }), ...errors(404) }) },
    '/api/v1/accounts/{id}/rule-runs': {
      get: op('What the engine did / would have done (keyset before_id)', 'read', { parameters: [ACCOUNT, queryParam('limit', '', { type: 'integer' }), queryParam('before_id', '', { type: 'integer' }), queryParam('rule_id', '', { type: 'integer' })] }, { 200: ok('runs', { type: 'object' }), ...errors(404) }),
    },
    '/api/v1/accounts/{id}/webhooks': {
      get: op('Webhooks of the account, each with its state (everything after the URL origin is shown as /… except to an unrestricted admin)', 'read', { parameters: [ACCOUNT] }, { 200: ok('webhooks', { type: 'object', properties: { webhooks: { type: 'array', items: ref('Webhook') } } }), ...errors(404) }),
      post: op('Create a webhook', UNRESTRICTED, { parameters: [ACCOUNT], ...body(webhookBody(['name', 'url'])) }, { 201: ok('webhook', ref('Webhook')), ...errors(400, 404, 409) }),
    },
    '/api/v1/accounts/{id}/webhooks/{wid}': {
      get: op('One webhook', 'read', { parameters: [ACCOUNT, WID] }, { 200: ok('webhook', ref('Webhook')), ...errors(404) }),
      patch: op('Change a webhook (every change but enabled: false needs an admin without an account restriction; a rename changes which secret signs)', 'admin', { parameters: [ACCOUNT, WID], ...body(webhookBody([])) }, { 200: ok('webhook', ref('Webhook')), ...errors(400, 404, 409) }),
      delete: op('Remove a webhook and its deliveries', UNRESTRICTED, { parameters: [ACCOUNT, WID] }, { 200: ok('removed', { type: 'object' }), ...errors(404) }),
    },
    '/api/v1/accounts/{id}/webhooks/{wid}/test': {
      post: op('Send a signed ping now (same allow-list and secret checks; works with the global switch off)', UNRESTRICTED, { parameters: [ACCOUNT, WID] }, { 200: ok('result', { type: 'object', properties: { ok: { type: 'boolean' }, status_code: { type: ['integer', 'null'] }, code: { type: ['string', 'null'] }, ms: { type: 'integer' } } }), ...errors(404) }),
    },
    '/api/v1/accounts/{id}/webhook-deliveries': {
      get: op('The delivery outbox, newest first (keyset before_id)', 'read', { parameters: [ACCOUNT, queryParam('limit', '1-200, default 50', { type: 'integer' }), queryParam('before_id', '', { type: 'integer' }), queryParam('webhook_id', '', { type: 'integer' }), queryParam('status', 'pending | delivered | failed | held')] }, { 200: ok('deliveries', { type: 'object', properties: { deliveries: { type: 'array', items: ref('WebhookDelivery') }, next_before_id: { type: ['integer', 'null'] } } }), ...errors(400, 404) }),
    },
    '/api/v1/accounts/{id}/webhook-deliveries/{did}/retry': {
      post: op('Queue a failed delivery again (attempts reset)', UNRESTRICTED, { parameters: [ACCOUNT, DID] }, { 200: ok('queued', { type: 'object' }), ...errors(404, 409) }),
    },
    '/api/v1/audit': {
      get: op('Audit rows (keyset before_id)', 'admin', { parameters: [queryParam('limit', '1-500, default 50', { type: 'integer' }), queryParam('before_id', '', { type: 'integer' }), queryParam('actor', ''), queryParam('action', ''), queryParam('account', '')] }, { 200: ok('rows', { type: 'object', properties: { entries: { type: 'array', items: ref('AuditEntry') }, next_before_id: { type: ['integer', 'null'] } } }) }),
    },
    '/api/v1/diagnose': { get: op('One paste-safe report: build, config check, switches, DB stats, accounts, rule engine, findings', 'admin', {}, { 200: ok('report', { type: 'object' }) }) },
    '/api/v1/diagnose/accounts/{id}/trace': {
      post: op('Start a time-boxed mailbox trace (1-30 minutes; one per account; audited trace.start): every mailbox operation of the account is recorded with its name, status, code, duration, bytes received and folder token — never arguments, search strings, message data or credentials', 'admin', { parameters: [ACCOUNT], ...body({ type: 'object', required: ['minutes'], additionalProperties: false, properties: { minutes: { type: 'integer', minimum: 1, maximum: 30 } } }) }, { 201: ok('trace', { type: 'object' }), ...errors(400, 404, 409) }),
      get: op('The account\'s latest trace and its events (keyset after_id, limit ≤ 1000)', 'admin', { parameters: [ACCOUNT, queryParam('after_id', 'only events with a higher id', { type: 'integer' }), queryParam('limit', '1-1000 (default 500)', { type: 'integer' })] }, { 200: ok('trace', { type: 'object' }), ...errors(400, 404) }),
      delete: op('Stop the running trace (audited trace.stop)', 'admin', { parameters: [ACCOUNT] }, { 200: ok('trace', { type: 'object' }), ...errors(404) }),
    },
    '/api/v1/diagnose/bundle': { get: op('The paste-safe diagnostic bundle: build, config variable names, findings with next steps, report, state, storage, last network check (?network=1 runs a fresh one), error groups, recent log lines (warn+; ?logs=all&since=), process runs, audit counts by action / outcome / actor kind, schema versions. Private values are keyed tokens, secrets [secret]. Unrestricted admin; audited diagnose.bundle', 'admin', { parameters: [queryParam('network', '1 = run a fresh network check', { type: 'string', enum: ['1', 'true'] }), queryParam('logs', 'warn (default) or all', { type: 'string', enum: ['warn', 'all'] }), queryParam('since', 'log lines at or after this ISO time')] }, { 200: ok('bundle', { type: 'object' }), ...errors(400) }) },
    '/api/v1/diagnose/bundle/legend': { get: op('Token → value for this installation (accounts, hosts, user names, folders, callers, webhook URLs); never part of a bundle; never secrets. Unrestricted admin; audited diagnose.legend', 'admin', {}, { 200: ok('legend', { type: 'object' }) }) },
    '/api/v1/diagnose/network': { get: op('Reachability of every target (account mail servers, OIDC issuer and JWKS hosts, webhook allowed hosts): DNS, TCP, TLS (protocol, cipher, certificate expiry, name match, trust), IMAP greeting, with timings; verdict reachable / dns-failed / refused / blocked / tls-error / unknown; a firewall request text. Never logs in. Hosts as keyed tokens. A caller limited to accounts probes only its accounts\' mail servers. One check at a time, one start per 10 s (409 / 429)', 'admin', {}, { 200: ok('network', { type: 'object' }), ...errors(409) }) },
    '/api/v1/diagnose/accounts/{id}/test': { post: op('Staged connection test with per-stage timings; verdict in the network vocabulary', 'admin', { parameters: [ACCOUNT] }, { 200: ok('test', { type: 'object' }), ...errors(404) }) },
    '/api/v1/diagnose/logs': { get: op('Recent log lines from the in-memory ring', 'admin', { parameters: [queryParam('level', ''), queryParam('ch', ''), queryParam('since', ''), queryParam('request_id', ''), queryParam('run_id', ''), queryParam('after', '', { type: 'integer' }), queryParam('limit', '', { type: 'integer' })] }, { 200: ok('lines', { type: 'object' }) }) },
    '/api/v1/diagnose/logs/history': { get: op('Persisted log lines in diag.db (survive restarts), newest first', 'admin', { parameters: [queryParam('level', 'minimum level'), queryParam('ch', 'channel'), queryParam('account', 'account id'), queryParam('request_id', ''), queryParam('run_id', ''), queryParam('since', 'ISO time'), queryParam('until', 'ISO time'), queryParam('q', 'substring of the message template'), queryParam('before_id', 'keyset', { type: 'integer' }), queryParam('limit', '1-1000, default 200', { type: 'integer' }), queryParam('format', 'json (default) or ndjson', { type: 'string', enum: ['json', 'ndjson'] })] }, { 200: ok('lines', { type: 'object', properties: { enabled: { type: 'boolean' }, lines: { type: 'array', items: { type: 'object' } }, next_before_id: { type: ['integer', 'null'] } } }) }) },
    '/api/v1/diagnose/errors': {
      get: op('Error groups (one per distinct error), newest first; scoped like audit', 'admin', { parameters: [queryParam('state', 'open | acknowledged | resolved'), queryParam('ch', ''), queryParam('account', ''), queryParam('since', 'ISO time'), queryParam('before_id', '', { type: 'integer' }), queryParam('limit', '1-500, default 50', { type: 'integer' })] }, { 200: ok('groups', { type: 'object', properties: { counts: { type: 'object' }, groups: { type: 'array', items: ref('ErrorGroup') }, next_before_id: { type: ['integer', 'null'] } } }) }),
      delete: op('Purge the error groups the caller may see (state=resolved or all; audited errors.purge)', 'admin', { parameters: [queryParam('state', 'resolved | all', { type: 'string', enum: ['resolved', 'all'] })] }, { 200: ok('removed', { type: 'object', properties: { removed: { type: 'integer' } } }), ...errors(400) }),
    },
    '/api/v1/diagnose/errors/export': { get: op('Every visible error group with its samples, NDJSON (audited errors.export)', 'admin', {}, { 200: { description: 'NDJSON, one group per line', content: { 'application/x-ndjson': { schema: { type: 'string' } } } } }) },
    '/api/v1/diagnose/errors/{id}': {
      get: op('One error group with its samples', 'admin', { parameters: [ERRID] }, { 200: ok('group', { type: 'object', properties: { error_group: ref('ErrorGroup') } }), ...errors(404) }),
      patch: op('Set the state of an error group (audited errors.state)', 'admin', { parameters: [ERRID], ...body({ type: 'object', required: ['state'], additionalProperties: false, properties: { state: { type: 'string', enum: ['open', 'acknowledged', 'resolved'] } } }) }, { 200: ok('group', { type: 'object', properties: { error_group: ref('ErrorGroup') } }), ...errors(400, 404) }),
    },
    '/api/v1/diagnose/state': { get: op('What the process is doing now: per-account connection health and per-folder progress (keyed folder tokens), rule engine, webhook watcher and sender, process, diagnostics stores; each section with summary and next_step. A caller limited to accounts gets its accounts only (scoped: true) and no instance-level section', 'admin', {}, { 200: ok('state', { type: 'object' }) }) },
    '/api/v1/diagnose/storage': { get: op('Per-file storage facts: sizes, pages, free pages, schema versions, rows, oldest/newest row, caps, last prune, PRAGMA quick_check', 'admin', { parameters: [queryParam('quick_check', 'false = skip the page check', { type: 'string', enum: ['true', 'false'] })] }, { 200: ok('storage', { type: 'object' }) }) },
    '/api/v1/diagnose/storage/{db}/vacuum': { post: op('VACUUM one database file (audited; 409 while busy)', 'admin', { parameters: [DBNAME] }, { 200: ok('result', { type: 'object' }), ...errors(400, 409) }) },
    '/api/v1/diagnose/storage/{db}/checkpoint': { post: op('WAL checkpoint (TRUNCATE) of one database file (audited; 409 while busy)', 'admin', { parameters: [DBNAME] }, { 200: ok('result', { type: 'object' }), ...errors(400, 409) }) },
    '/api/v1/diagnose/storage/{db}/backup': { post: op('VACUUM INTO <db>.backup-<UTC>.db in the data directory (audited; 409 while busy or at 5 backups)', 'admin', { parameters: [DBNAME] }, { 200: ok('result', { type: 'object' }), ...errors(400, 409) }) },
    '/api/v1/diagnose/whoami': { get: op('How this caller was authenticated', 'admin', {}, { 200: ok('who', { type: 'object' }) }) },
  };

  const errorResponses = Object.fromEntries([...new Set(Object.values(ERROR_STATUS))].sort((a, b) => a - b).map(s => [
    `E${s}`, { description: `error (codes: ${Object.entries(ERROR_STATUS).filter(([, v]) => v === s).map(([k]) => k).join(', ')})`, content: json(ref('Error')) },
  ]));

  return {
    openapi: '3.1.0',
    info: { title: 'MailManager API', version: buildInfo().version, description: 'REST API over several IMAP mailboxes. Bearer: an OAuth access token or an API key (mm_…). With MAILMANAGER_UI_ENABLED the same routes are also served under /ui/api/v1 for the web UI, authenticated by the forward-auth proxy instead of a bearer (docs/UI.md); this document describes /api/v1 only.' },
    servers: [{ url: config.api.publicUrl || '/' }],
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'OAuth access token (JWT) or API key starting with mm_' } },
      responses: errorResponses,
      schemas: {
        Error: { type: 'object', required: ['error', 'message', 'retryable'], properties: { error: { type: 'string', enum: Object.keys(ERROR_STATUS) }, message: { type: 'string' }, retryable: { type: 'boolean' }, request_id: { type: 'string', description: 'The X-Request-Id of this request (also a response header)' } } },
        Account: { type: 'object', properties: { id: { type: 'string' }, ...accountFields, pgp: { type: 'string', enum: ['configured', 'missing', 'disabled'], description: 'PGP key state (list replies; the one-account reply has it beside `account`)' }, auth_type: { const: 'password' }, created_at: { type: 'string' }, updated_at: { type: 'string' }, last_ok_at: { type: ['string', 'null'] }, last_error: { type: ['string', 'null'] }, last_error_at: { type: ['string', 'null'] } } },
        AccountTestResult: { type: 'object', properties: { ok: { type: 'boolean' }, stage: { type: ['string', 'null'] }, code: { type: ['string', 'null'] }, folders: { type: ['integer', 'null'] }, capabilities: { type: 'array', items: { type: 'string' } }, ms: { type: 'integer' } } },
        MessagePage: { type: 'object', properties: { folder: { type: 'string' }, uidvalidity: { type: 'integer' }, messages: { type: 'array', items: { type: 'object' } }, next_before_uid: { type: ['integer', 'null'] }, next_after_uid: { type: ['integer', 'null'], description: 'only with after_uid' } } },
        FolderStatus: { type: 'object', required: ['folder', 'uidvalidity', 'uidnext', 'messages'], properties: { folder: { type: 'string' }, uidvalidity: { type: 'integer' }, uidnext: { type: 'integer' }, messages: { type: 'integer' } } },
        PgpInfo: { type: 'object', description: 'PGP state of the message; signatures are never verified (signature is always not_checked). In a decrypt=true reply text / html / attachments hold ONLY content that came out of decryption; coverage says whether that is everything, and what was not encrypted is returned apart (cleartext_outside, attachments with decrypted false) or dropped (unencrypted_parts_omitted, html_omitted).', properties: {
          encrypted: { type: 'boolean' }, kind: { type: ['string', 'null'], enum: ['mime', 'inline', 'attachment', null] }, key_ids: { type: 'array', items: { type: 'string', pattern: '^[0-9a-f]{16}$' } }, can_decrypt: { type: 'boolean' }, decrypted: { type: 'boolean' },
          coverage: { type: 'string', enum: ['full', 'partial', 'none'] },
          blocks: { type: 'array', description: 'decrypt=true, kind inline: one entry per armored block, ONLY its plaintext', items: { type: 'object', properties: { index: { type: 'integer' }, decrypted: { type: 'boolean' }, text: { type: 'string' }, text_truncated: { type: 'boolean' }, code: { type: 'string', enum: ['no_pgp_key', 'decryption_failed'] } } } },
          cleartext_outside: { type: 'string', description: 'decrypt=true, kind inline / attachment: the text body outside the encrypted blocks — NOT encrypted' }, cleartext_outside_truncated: { type: 'boolean' },
          html_omitted: { type: 'boolean' }, unencrypted_parts_omitted: { type: 'integer' },
          signed: { type: 'boolean' }, signature: { const: 'not_checked' } } },
        MessageDetail: { type: 'object', description: 'Envelope fields, text (+ html / headers on request), attachments, pgp', properties: { id: { type: 'string' }, text: { type: 'string' }, text_truncated: { type: 'boolean' }, attachments: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, filename: { type: ['string', 'null'] }, content_type: { type: 'string' }, size: { type: 'integer' }, sha256: { type: 'string' }, inline: { type: 'boolean' }, decrypted: { type: 'boolean', description: 'decrypt=true replies only' } } } }, pgp: ref('PgpInfo') } },
        PgpKeyReport: { type: 'object', properties: { account: { type: 'string' }, enabled: { type: 'boolean' }, keys: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, fingerprint: { type: ['string', 'null'] }, key_ids: { type: 'array', items: { type: 'string' } }, algorithm: { type: ['string', 'null'] }, created_at: { type: ['string', 'null'] }, expires_at: { type: ['string', 'null'] }, usable: { type: 'boolean' }, reason: { type: ['string', 'null'], enum: ['unreadable', 'bad_passphrase', 'expired', 'no_encryption_subkey', null] } } } } } },
        MoveBody: { type: 'object', required: ['destination'], additionalProperties: false, properties: { destination: { type: 'string' }, expect_message_id: { type: 'string' } } },
        WriteResult: { type: 'object', properties: { ok: { const: true }, new_id: { type: ['string', 'null'] } } },
        SubjectPrefixBody: { type: 'object', required: ['prefix'], additionalProperties: false, properties: { prefix: { type: 'string', minLength: 1, maxLength: 40 }, expect_message_id: { type: 'string' }, dry_run: { type: 'boolean' }, expect_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } } },
        SubjectPrefixResult: {
          type: 'object',
          properties: {
            ok: { const: true }, changed: { type: 'boolean' }, dry_run: { type: 'boolean' }, new_id: { type: ['string', 'null'] }, folder: { type: 'string' },
            uidvalidity: { type: 'integer' }, uid: { type: ['integer', 'null'] }, size: { type: 'integer' }, sha256: { type: 'string' }, recovered: { type: 'boolean' },
          },
        },
        Webhook: { type: 'object', properties: { id: { type: 'integer' }, account_id: { type: 'string' }, ...webhookFields, url_has_query: { type: 'boolean' }, state: { type: 'string', enum: ['active', 'disabled', 'blocked_host', 'no_secret', 'engine_off'] }, created_at: { type: 'string' }, updated_at: { type: 'string' }, last_delivery_at: { type: ['string', 'null'] }, last_status_code: { type: ['integer', 'null'] }, last_error: { type: ['string', 'null'] }, consecutive_failures: { type: 'integer' } } },
        WebhookDelivery: { type: 'object', properties: { id: { type: 'integer' }, delivery_id: { type: 'string' }, webhook_id: { type: 'integer' }, account_id: { type: 'string' }, folder: { type: 'string' }, uidvalidity: { type: 'integer' }, uid: { type: 'integer' }, received_at: { type: ['string', 'null'] }, size: { type: 'integer' }, status: { type: 'string', enum: ['pending', 'delivered', 'failed', 'held'] }, attempts: { type: 'integer' }, last_status_code: { type: ['integer', 'null'] }, last_error: { type: ['string', 'null'] }, next_attempt_at: { type: ['string', 'null'] }, created_at: { type: 'string' }, updated_at: { type: 'string' }, delivered_at: { type: ['string', 'null'] } } },
        ErrorGroup: { type: 'object', properties: { id: { type: 'integer' }, fingerprint: { type: 'string' }, level: { type: 'string' }, ch: { type: 'string' }, code: { type: ['string', 'null'] }, template: { type: 'string' }, frame: { type: ['string', 'null'] }, count: { type: 'integer' }, first_seen: { type: 'string' }, last_seen: { type: 'string' }, versions: { type: 'array', items: { type: 'string' } }, last_request_id: { type: ['string', 'null'] }, last_run_id: { type: ['string', 'null'] }, account_id: { type: ['string', 'null'] }, state: { type: 'string', enum: ['open', 'acknowledged', 'resolved'] }, state_at: { type: ['string', 'null'] }, state_by: { type: ['string', 'null'] } } },
        AuditEntry: { type: 'object', properties: { id: { type: 'integer' }, at: { type: 'string' }, actor: { type: 'string' }, actor_sub: { type: 'string' }, actor_kind: { type: 'string' }, via: { type: 'string' }, action: { type: 'string' }, account_id: { type: ['string', 'null'] }, args_digest: { type: 'string' }, outcome: { type: 'string' }, code: { type: ['string', 'null'] }, ms: { type: ['integer', 'null'] }, count: { type: 'integer', minimum: 1 }, last_at: { type: ['string', 'null'] }, request_id: { type: ['string', 'null'] } } },
      },
    },
  };
}
