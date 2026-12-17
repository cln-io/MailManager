/**
 * THE shared contract (docs/SCOPE.md). Every module is written against these types; a change here is a change
 * to every module, so it carries its reason in the commit message.
 *
 * Types only, plus the closed error vocabulary. No imports from other project files (a load-time leaf).
 */
import type { DatabaseSync } from 'node:sqlite';

// ---------------------------------------------------------------- errors

/** The closed error vocabulary of REST replies, MCP tool errors and rule-run outcomes. */
export const ERROR_STATUS = {
  invalid_argument: 400,
  unauthorized: 401,
  forbidden: 403,
  writes_disabled: 403,
  account_writes_disabled: 403,
  account_disabled: 403,
  not_found: 404,
  account_not_found: 404,
  folder_not_found: 404,
  message_not_found: 404,
  rule_not_found: 404,
  pgp_disabled: 403,
  conflict: 409,
  stale_message_id: 409,
  message_changed: 409,
  not_encrypted: 409,
  too_large: 413,
  decryption_failed: 422,
  rate_limited: 429,
  internal: 500,
  mailbox_auth_failed: 502,
  mailbox_refused: 502,
  partial_write: 502,
  no_credential: 503,
  no_pgp_key: 503,
  mailbox_unavailable: 503,
  not_configured: 503,
  timeout: 504,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_STATUS;

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['rate_limited', 'mailbox_unavailable', 'timeout', 'partial_write']);

/**
 * The one error type that crosses module borders. `message` is FIXED text written by this project (never a
 * server reply, never caller input, never mail content): it is returned to callers and may be logged.
 */
export class MailError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(readonly code: ErrorCode, message: string, options?: { cause?: unknown; retryable?: boolean }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'MailError';
    this.status = ERROR_STATUS[code];
    this.retryable = options?.retryable ?? RETRYABLE.has(code);
  }
}

export function isMailError(e: unknown): e is MailError {
  return e instanceof MailError;
}

// ---------------------------------------------------------------- identity

export type Role = 'read' | 'write' | 'admin';
export const ROLE_RANK: Record<Role, number> = { read: 1, write: 2, admin: 3 };

/** Who is calling: from a verified OAuth token or a matched API key only. */
export interface Principal {
  kind: 'user' | 'api_key';
  /** preferred_username of the token, or the API key's `name`. Safe to store in audit rows. */
  name: string;
  /** Token `sub`, or `key:<name>`. The rate-limit and audit identity. */
  sub: string;
  role: Role;
  groups: string[];
  scopes: string[];
  clientId: string;
  /** Account ids this caller may touch; null = all. */
  accounts: string[] | null;
}

/** The engine's own identity (rule actions): role write, all accounts. */
export const RULES_PRINCIPAL_SUB = 'system:rules';

/** The webhook watcher's identity (folder reads, envelopes at send time): role read, all accounts. */
export const WEBHOOKS_PRINCIPAL_SUB = 'system:webhooks';

// ---------------------------------------------------------------- configuration

export interface ApiKeyEntry {
  name: string;
  /** hex SHA-256 of the key; the key itself is not kept. */
  keySha256: string;
  role: Role;
  accounts: string[] | null;
}

export interface AuthConfig {
  /** false: no OIDC variables set; only API keys can authenticate. */
  oidcConfigured: boolean;
  issuer: string;
  jwksUrl: string;
  /** Expected `aud` of REST tokens. */
  audience: string;
  allowedAlgs: string[];
  clockSkewSec: number;
  requiredScope: string;
  groupRead: string;
  groupWrite: string;
  groupAdmin: string;
  apiKeys: ApiKeyEntry[];
}

export interface ApiConfig {
  /** Public base URL (https://mail.example.test), '' when unset. */
  publicUrl: string;
  /** Lower-case host names accepted in the Host header; empty = any (no public URL configured). */
  allowedHosts: string[];
  bodyLimitBytes: number;
  rateLimitPerMin: number;
}

export interface MailConfig {
  writesEnabled: boolean;
  allowInsecureTls: boolean;
  maxMessageBytes: number;
  textClipChars: number;
  connectTimeoutMs: number;
  opTimeoutMs: number;
  idleCloseMs: number;
  /**
   * Resolves the password for user + host (+ port) at connect time (never cached, so a rotated secret file is
   * picked up). null = no entry. Built by src/config.ts from MAILMANAGER_IMAP_CREDENTIALS.
   */
  resolveCredential: (username: string, host: string, port: number) => CredentialResult;
  pgp: PgpConfig;
}

/** One configured PGP key of an account, read at use time (files re-read on every call). */
export type PgpKeyMaterial =
  | { status: 'found'; /** armored private key */ privateKey: string; /** null = the key has no passphrase */ passphrase: string | null }
  | { status: 'unreadable' };

/** PGP decryption of received mail (SCOPE §17); off by default. */
export interface PgpConfig {
  /** MAILMANAGER_PGP_ENABLED: off = the PGP library is never loaded and every decrypt request answers pgp_disabled. */
  enabled: boolean;
  /** MAILMANAGER_PGP_MAX_DECRYPTED_BYTES: plaintext bound, enforced while decrypting / decompressing (over = too_large). */
  maxDecryptedBytes: number;
  /** Keys configured for the account in MAILMANAGER_PGP_KEYS (no file is read). */
  keyCount: (accountId: string) => number;
  /**
   * The account's own keys (never another account's), every file re-read at this call. [] = none configured.
   * The private material is used by src/mail/pgp only: never returned, stored or logged.
   */
  resolveKeys: (accountId: string) => PgpKeyMaterial[];
}

export type CredentialResult =
  | { status: 'found'; password: string }
  | { status: 'missing' }
  | { status: 'unreadable' };

export interface RulesConfig {
  enabled: boolean;
  minPollSec: number;
  maxPerPoll: number;
}

export type ToolKind = 'read' | 'manage';

export interface GroupGate {
  enabled: boolean;
  scope: string;
  userGroup: string;
}

/** The web UI (docs/UI.md, SCOPE §16); off by default. */
export interface UiConfig {
  /** MAILMANAGER_UI_ENABLED: off = every /ui path answers 404 and nothing is mounted. */
  enabled: boolean;
  /**
   * SHA-256 (hex) of MAILMANAGER_UI_PROXY_SECRET, the value Traefik sends as X-MailManager-Proxy-Secret on the UI
   * router only; '' = not set. The secret itself is never kept in the config.
   */
  proxySecretSha256: string;
}

/** One entry of MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: `host` / `host:port` (https) or `http://host:port`. */
export interface WebhookAllowEntry {
  scheme: 'https' | 'http';
  /** Lower-case host name; an IPv6 literal stays bracketed (`[::1]`). */
  host: string;
  port: number;
}

export type WebhookSecretResult =
  | { status: 'found'; secret: string }
  | { status: 'missing' }
  | { status: 'unreadable' };

/** Webhooks (docs/WEBHOOKS.md, SCOPE §17); off by default. */
export interface WebhooksConfig {
  /** MAILMANAGER_WEBHOOKS_ENABLED: off = no watcher, no sender, nothing is ever sent (except an explicit test). */
  enabled: boolean;
  /** MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: the only destinations ever contacted; empty = nothing is delivered. */
  allowedHosts: WebhookAllowEntry[];
  minPollSec: number;
  maxPerPoll: number;
  timeoutMs: number;
  maxAttempts: number;
  /** Row cap of the TERMINAL (delivered / failed) rows of webhook_deliveries (MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS). */
  deliveriesMaxRows: number;
  /**
   * MAILMANAGER_WEBHOOK_MAX_BACKLOG: undelivered (pending + held) rows kept per webhook; over it the OLDEST undelivered
   * row of that webhook is marked failed `backlog_overflow` (docs/WEBHOOKS.md "When an event can be dropped").
   */
  maxBacklog: number;
  /**
   * The signing secret of `<account id>/<webhook name>` (else `*`), from MAILMANAGER_WEBHOOK_SECRETS, re-read on
   * every call (a rotated secret file is picked up at the next send). Never kept in the config, never logged.
   */
  resolveSecret: (accountId: string, name: string) => WebhookSecretResult;
}

export interface McpConfig {
  enabled: boolean;
  /** Public URL of /mcp (the token audience unless `audience` is set). */
  resourceUrl: string;
  resourcePath: string;
  resourceMetadataUrl: string;
  issuer: string;
  jwksUrl: string;
  audience: string;
  /**
   * Also accepted: the REST audience (MAILMANAGER_OIDC_AUDIENCE) while MAILMANAGER_MCP_AUDIENCE is unset, so one
   * token works on /api and /mcp. Empty when MAILMANAGER_MCP_AUDIENCE is set (then only that audience).
   */
  alsoAudiences: string[];
  allowedAlgs: string[];
  clockSkewSec: number;
  requiredScope: string;
  userGroup: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  bodyLimit: string;
  bodyLimitBytes: number;
  rateLimitPerMin: number;
  toolTimeoutMs: number;
  replyBudgetBytes: number;
  /** One gate per tool group of src/groups.ts, keyed by group name. */
  groups: Record<string, GroupGate>;
}

/** Size bounds of the SQLite log tables (docs/SCOPE.md §9; env defaults in src/env-vars.ts). */
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_AUDIT_MAX_ROWS = 5000;
export const DEFAULT_RULE_RUNS_MAX_ROWS = 5000;
export const DEFAULT_WEBHOOK_DELIVERIES_MAX_ROWS = 5000;
/** Undelivered (pending + held) webhook_deliveries rows kept per webhook. */
export const DEFAULT_WEBHOOK_MAX_BACKLOG = 1000;
/** The audit row cap never removes a row younger than this (hours; 0 = no floor). */
export const DEFAULT_AUDIT_MIN_KEEP_HOURS = 24;

export interface Config {
  port: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** LOG_LEVEL_<CHANNEL> overrides (docs/LOGGING.md). */
  logChannelLevels?: Partial<Record<'app' | 'api' | 'mcp' | 'tool' | 'mail' | 'rules' | 'auth' | 'db' | 'webhooks', 'debug' | 'info' | 'warn' | 'error'>>;
  logFormat?: 'json' | 'pretty';
  /** MAILMANAGER_SLOW_OP_MS (0 = off). */
  slowOpMs?: number;
  /** MAILMANAGER_DB_PATH: the single-file database of the first releases (split at boot) and the data directory's source. */
  dbPath: string;
  /**
   * The four database files (src/db.ts): MAILMANAGER_<NAME>_DB_PATH, default `<directory of MAILMANAGER_DB_PATH>/<name>.db`;
   * all ':memory:' when MAILMANAGER_DB_PATH is ':memory:' (tests).
   */
  dbPaths: { config: string; history: string; audit: string; diag: string };
  /** MAILMANAGER_RETENTION_DAYS: rule_runs / audit rows older than this go; 0 = no age bound. */
  retentionDays: number;
  /** MAILMANAGER_AUDIT_MAX_ROWS: newest audit rows kept; 0 = no cap. */
  auditMaxRows: number;
  /** MAILMANAGER_AUDIT_MIN_KEEP_HOURS: the audit cap never removes a row younger than this; 0 = no floor. */
  auditMinKeepHours: number;
  /** MAILMANAGER_AUDIT_HARD_MAX_ROWS: audit rows kept whatever the floor says (≥ 1, ≥ auditMaxRows; default 10 × it). */
  auditHardMaxRows: number;
  /** MAILMANAGER_RULE_RUNS_MAX_ROWS: newest rule_runs rows kept; 0 = no cap. */
  ruleRunsMaxRows: number;
  /** MAILMANAGER_LOG_HISTORY_*: the log lines kept in diag.db (maxLines 0 = no history) and the age bound of the IMAP traces. */
  logHistory: { maxLines: number; days: number; maxBytes: number };
  /** MAILMANAGER_LOG_RING_SIZE: recent log lines kept for GET /diagnose/logs; 0 = off (1-99 count as 100). */
  logRingSize: number;
  /** MAILMANAGER_SOURCE_URL, else the package's repository URL: where users of the service get its source (AGPL-3.0 §13). */
  sourceUrl: string;
  auth: AuthConfig;
  api: ApiConfig;
  mail: MailConfig;
  rules: RulesConfig;
  mcp: McpConfig;
  ui: UiConfig;
  webhooks: WebhooksConfig;
  /** Problems that take /api and /mcp out of service (503). */
  errors: string[];
  /** Problems of the MCP block only (with MAILMANAGER_MCP_ENABLED=true: /mcp answers 503, /api still serves). */
  mcpErrors: string[];
  /** Problems of the UI block only (with MAILMANAGER_UI_ENABLED=true: /ui answers 503, /api still serves). */
  uiErrors: string[];
  warnings: string[];
}

// ---------------------------------------------------------------- accounts

export type TlsMode = 'implicit' | 'starttls';

export interface Account {
  id: string;
  name: string;
  host: string;
  port: number;
  tls: TlsMode;
  tls_verify: boolean;
  username: string;
  auth_type: 'password';
  enabled: boolean;
  allow_writes: boolean;
  poll_interval_sec: number;
  created_at: string;
  updated_at: string;
  last_ok_at: string | null;
  /** A code of ERROR_STATUS, never free text. */
  last_error: ErrorCode | null;
  last_error_at: string | null;
}

export type AccountCreate = Pick<Account, 'id' | 'name' | 'host' | 'username'>
  & Partial<Pick<Account, 'port' | 'tls' | 'tls_verify' | 'enabled' | 'allow_writes' | 'poll_interval_sec'>>;
export type AccountPatch = Partial<Omit<AccountCreate, 'id'>>;

export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

export interface AccountStore {
  list(): Account[];
  get(id: string): Account | null;
  /**
   * Rows of deleted accounts still to be removed from history.db / diag.db (tombstones): retried, at start and
   * daily (src/index.ts). Returns how many were finished and how many are still pending.
   */
  sweepTombstones(): { cleaned: number; pending: number };
  /** Throws MailError('conflict') on a duplicate id (also, retryable, while a deleted account of that id is being cleaned up). */
  create(input: AccountCreate): Account;
  /** Throws MailError('account_not_found'). */
  update(id: string, patch: AccountPatch): Account;
  /** Removes the account with its rules, cursors, rule runs and webhooks (+ deliveries). false = it did not exist. */
  remove(id: string): boolean;
  noteOk(id: string): void;
  noteError(id: string, code: ErrorCode): void;
}

// ---------------------------------------------------------------- messages

export interface MessageRef {
  folder: string;
  uidvalidity: number;
  uid: number;
}

export interface Address {
  name: string;
  address: string;
}

export interface FolderInfo {
  path: string;
  name: string;
  delimiter: string;
  /** \Inbox, \Sent, \Trash, \Junk, \Drafts, \Archive, or null. */
  special_use: string | null;
  selectable: boolean;
  /** Present with counts: true. */
  messages?: number;
  unseen?: number;
  uidvalidity?: number;
  uidnext?: number;
}

/** What an envelope fetch yields (no body). The rule engine matches on this. */
export interface MessageSummary {
  /** Opaque id (src/mail/message-id.ts). */
  id: string;
  ref: MessageRef;
  message_id: string | null;
  subject: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  /** Date header, ISO 8601, or null when absent / unparseable. */
  date: string | null;
  /** Server arrival time (INTERNALDATE), ISO 8601. */
  received_at: string | null;
  size: number;
  flags: string[];
  seen: boolean;
  flagged: boolean;
  /** From BODYSTRUCTURE; null when the server gave none. */
  has_attachments: boolean | null;
}

export interface AttachmentInfo {
  index: number;
  filename: string | null;
  content_type: string;
  size: number;
  sha256: string;
  inline: boolean;
  /**
   * Only in a decrypt=true reply (SCOPE §17): this attachment's bytes came out of decryption. An attachment that was
   * not encrypted stays listed with false — never presented as decrypted.
   */
  decrypted?: boolean;
}

/** One armored block of an inline-PGP message in a decrypt=true reply: ONLY that block's plaintext. */
export interface PgpBlock {
  index: number;
  decrypted: boolean;
  /** The block's plaintext ('' when not decrypted). */
  text: string;
  text_truncated: boolean;
  /** Why it was not decrypted (no_pgp_key / decryption_failed). */
  code?: 'no_pgp_key' | 'decryption_failed';
}

/**
 * PGP state of a message (SCOPE §17). Detected from the message structure without decrypting; signatures are never
 * verified in v1 (`signature` is always 'not_checked': never present such mail as verified).
 */
export interface PgpInfo {
  encrypted: boolean;
  /** mime = RFC 3156 multipart/encrypted; inline = armored block(s) in the text body; attachment = encrypted attachment(s). */
  kind: 'mime' | 'inline' | 'attachment' | null;
  /** Recipient key ids (16 lower-case hex) of the PKESK packets; '0000000000000000' = an anonymous recipient. */
  key_ids: string[];
  /** A configured key of THIS account matches a key id; false when PGP is disabled. */
  can_decrypt: boolean;
  /**
   * At least one part was decrypted in this reply. In a decrypt=true reply `text` (and `html`, kind mime) hold ONLY
   * content that came out of decryption; see `coverage` for whether that is everything.
   */
  decrypted: boolean;
  /**
   * full = everything the message carries as content came out of decryption; partial = some content was NOT
   * encrypted (shown apart: cleartext_outside, attachments with decrypted false, omitted parts); none = nothing was
   * decrypted (every reply without decrypt).
   */
  coverage: 'full' | 'partial' | 'none';
  /** decrypt=true, kind inline: one entry per encrypted armored block. */
  blocks?: PgpBlock[];
  /**
   * decrypt=true, kind inline / attachment: the message's text body OUTSIDE the encrypted blocks (each block replaced
   * by a `[PGP block N]` marker), clipped. NOT encrypted: anyone could have written it.
   */
  cleartext_outside?: string;
  cleartext_outside_truncated?: boolean;
  /** decrypt=true, kind inline / attachment: the outer HTML body is not returned (it cannot be attributed). */
  html_omitted?: boolean;
  /** decrypt=true, kind mime: parts outside the multipart/encrypted container, dropped from the reply. */
  unencrypted_parts_omitted?: number;
  /** A signature is present (visible, or found while decrypting). */
  signed: boolean;
  signature: 'not_checked';
}

export interface MessageDetail extends MessageSummary {
  text: string;
  text_truncated: boolean;
  /** Only with include.html. */
  html?: string;
  html_truncated?: boolean;
  /** Only with include.headers: lower-case name → values in order. */
  headers?: Record<string, string[]>;
  attachments: AttachmentInfo[];
  pgp: PgpInfo;
}

export interface MessageQuery {
  folder: string;
  limit: number;
  /** Keyset: only UIDs below this. */
  before_uid?: number;
  /**
   * Ascending mode (the pull flow of docs/INTEGRATING.md): only UIDs ABOVE this (0 = from the start), oldest first; the
   * page's `next_after_uid` is the next cursor. Never together with before_uid (invalid_argument).
   */
  after_uid?: number;
  unseen?: boolean;
  flagged?: boolean;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  /** ISO date (day precision is what IMAP SEARCH gives). */
  since?: string;
  before?: string;
  message_id?: string;
}

export interface MessagePage {
  folder: string;
  uidvalidity: number;
  messages: MessageSummary[];
  /** Pass as before_uid for the next page; null = no more (always null in ascending mode). */
  next_before_uid: number | null;
  /** Only in ascending mode (after_uid given): pass as after_uid for the next page; null = no more. */
  next_after_uid?: number | null;
}

/** GET /accounts/:id/folder-status: one STATUS of one folder (the pull flow's cursor check). */
export interface FolderStatus {
  folder: string;
  uidvalidity: number;
  uidnext: number;
  messages: number;
}

export interface WriteResult {
  ok: true;
  /** The message's id after a move / copy when the server reported it (UIDPLUS); null = unknown. */
  new_id: string | null;
}

/** POST /accounts/:id/messages/:mid/subject-prefix (docs/SCOPE.md §4 "Subject prefix"). */
export interface SubjectPrefixResult {
  ok: true;
  /** false: the Subject already started with the prefix; nothing was written. */
  changed: boolean;
  /** true: nothing was written; `size` and `sha256` say what the changed message would be. */
  dry_run: boolean;
  /** The message's id after the call: the changed copy's, the unchanged message's own, null on a dry run that would change it. */
  new_id: string | null;
  folder: string;
  uidvalidity: number;
  /** The UID that goes with `new_id` (null with it). */
  uid: number | null;
  /** Size in bytes of the message `new_id` names (on a dry run: of the message the change would store). */
  size: number;
  /** SHA-256 (hex) of those bytes. */
  sha256: string;
  /** true: an identical changed copy was already in the folder (an earlier call stopped half way); none was stored again. */
  recovered: boolean;
}

export interface BinaryResult {
  bytes: Buffer;
  content_type: string;
  filename: string | null;
  sha256: string;
}

export interface AccountTestResult {
  ok: boolean;
  /** The stage that failed, when ok is false. */
  stage: 'credential' | 'connect' | 'tls' | 'login' | 'list' | null;
  code: ErrorCode | null;
  folders: number | null;
  capabilities: string[];
  ms: number;
  /**
   * The steps run, in order, with their time: `credential` (TLS mode + password lookup, no network), then the
   * connection — ONE step of the IMAP client covering connect + TLS + login, named `login` when it succeeds and by
   * the stage that failed otherwise — then `list`. Steps after a failure are absent.
   */
  stages?: Array<{ stage: Exclude<AccountTestResult['stage'], null>; ms: number; ok: boolean }>;
}

// ---------------------------------------------------------------- backend (one open mailbox connection)

/** What MailBackend returns before MailService adds ids. */
export type BackendSummary = Omit<MessageSummary, 'id'>;

export interface BackendRaw {
  raw: Buffer;
  flags: string[];
  received_at: string | null;
  size: number;
}

/**
 * One authenticated connection to one account. Implemented by ImapBackend (imapflow) and by the tests'
 * FakeBackend. Every method throws MailError only. Calls are serialised by MailService (never concurrent on
 * one instance). A read never changes mailbox state (folders are opened read-only; a fetch never sets \Seen).
 */
export interface MailBackend {
  capabilities(): string[];
  listFolders(opts: { counts: boolean }): Promise<FolderInfo[]>;
  /**
   * Newest first; with `query.after_uid` oldest first (UIDs strictly above it) and the cursor in `next_after_uid`.
   * `messages.length < query.limit` or next = null means the end.
   */
  listMessages(query: MessageQuery): Promise<{ uidvalidity: number; messages: BackendSummary[]; next_before_uid: number | null; next_after_uid?: number | null }>;
  /** Folder state for the rule cursor. */
  folderStatus(folder: string): Promise<{ uidvalidity: number; uidnext: number; messages: number }>;
  /** Ascending by UID, UIDs strictly above `afterUid`, at most `limit`, with the named headers. */
  listSince(folder: string, afterUid: number, limit: number, headers: string[]): Promise<{ uidvalidity: number; messages: Array<BackendSummary & { headers: Record<string, string[]> }> }>;
  /** One envelope; throws stale_message_id / message_not_found. */
  getSummary(ref: MessageRef): Promise<BackendSummary>;
  /** The whole message; throws too_large when its size is over maxBytes. */
  fetchRaw(ref: MessageRef, maxBytes: number): Promise<BackendRaw>;
  move(ref: MessageRef, destination: string): Promise<MessageRef | null>;
  copy(ref: MessageRef, destination: string): Promise<MessageRef | null>;
  setFlags(ref: MessageRef, add: string[], remove: string[]): Promise<void>;
  /**
   * Replaces the message at `ref` by `content` in the SAME folder: stores `content` with the original's flags and
   * arrival time, confirms the stored copy, then removes the original — only that one message (UID EXPUNGE).
   * Throws mailbox_refused BEFORE storing anything when the server cannot remove one message by UID (no UIDPLUS),
   * and partial_write when the copy was stored but the original is still there. A copy an earlier call left
   * behind (byte-identical to `content`) is reused instead of stored again (`recovered`).
   */
  replace(ref: MessageRef, content: Buffer): Promise<{ ref: MessageRef; size: number; recovered: boolean }>;
  createFolder(path: string): Promise<void>;
  /** false: the connection is gone and must not be reused. */
  usable(): boolean;
  close(): Promise<void>;
}

export interface MailBackendFactory {
  /** Connects and logs in. Throws MailError (no_credential, mailbox_auth_failed, mailbox_unavailable, timeout…). */
  open(account: Account, config: MailConfig, signal?: AbortSignal): Promise<MailBackend>;
}

// ---------------------------------------------------------------- MailService (the only door to a mailbox)

/** How a request reached MailService (stored in the audit row's `via`). */
export type Via = 'rest' | 'mcp' | 'rules' | 'webhooks';

export interface CallOptions {
  signal?: AbortSignal;
  /** Default 'rest'. */
  via?: Via;
}

/**
 * Every method: resolves the account (account_not_found), checks the principal may touch it (forbidden) and
 * has the role, that the account is enabled (account_disabled), and for writes the two write switches
 * (writes_disabled, account_writes_disabled); then runs on the account's connection, one call at a time.
 * Writes and byte downloads write their own audit row.
 */
export interface MailService {
  testAccount(p: Principal, accountId: string, o?: CallOptions): Promise<AccountTestResult>;
  listFolders(p: Principal, accountId: string, opts: { counts: boolean }, o?: CallOptions): Promise<FolderInfo[]>;
  createFolder(p: Principal, accountId: string, path: string, o?: CallOptions): Promise<{ ok: true }>;
  listMessages(p: Principal, accountId: string, query: MessageQuery, o?: CallOptions): Promise<MessagePage>;
  /** include.decrypt: text / html / attachments are the decrypted content (PGP enabled; audited `message.decrypt`). */
  getMessage(p: Principal, accountId: string, messageId: string, include: { html?: boolean; headers?: boolean; decrypt?: boolean }, o?: CallOptions): Promise<MessageDetail>;
  getRaw(p: Principal, accountId: string, messageId: string, o?: CallOptions): Promise<BinaryResult>;
  /** opts.decrypt: the attachment as numbered by getMessage with decrypt, decrypted (audited). */
  getAttachment(p: Principal, accountId: string, messageId: string, index: number, opts?: { decrypt?: boolean }, o?: CallOptions): Promise<BinaryResult>;
  /** The decrypted MIME entity (kind mime) or decrypted text (kind inline); not_encrypted otherwise (audited). */
  /** opts.block: which armored block of an inline message with several (required then: invalid_argument without). */
  getDecryptedRaw(p: Principal, accountId: string, messageId: string, opts?: { block?: number }, o?: CallOptions): Promise<BinaryResult>;
  move(p: Principal, accountId: string, messageId: string, destination: string, expectMessageId?: string, o?: CallOptions): Promise<WriteResult>;
  copy(p: Principal, accountId: string, messageId: string, destination: string, expectMessageId?: string, o?: CallOptions): Promise<WriteResult>;
  setFlags(p: Principal, accountId: string, messageId: string, add: string[], remove: string[], expectMessageId?: string, o?: CallOptions): Promise<WriteResult>;
  /** Puts `prefix` in front of the message's Subject by replacing the message in its folder (role write; audited). */
  prefixSubject(p: Principal, accountId: string, messageId: string, prefix: string, opts?: { expectMessageId?: string; dryRun?: boolean; expectSha256?: string }, o?: CallOptions): Promise<SubjectPrefixResult>;
  /** Rule engine reads (role read is enough; no audit). */
  folderStatus(p: Principal, accountId: string, folder: string, o?: CallOptions): Promise<{ uidvalidity: number; uidnext: number; messages: number }>;
  listSince(p: Principal, accountId: string, folder: string, afterUid: number, limit: number, headers: string[], o?: CallOptions): Promise<Array<MessageSummary & { headers: Record<string, string[]> }>>;
  /** Connection state per account id, for the status views (never opens a connection). */
  connectionStates(): Record<string, ConnectionState>;
  /** Closes the account's connection (after an account edit / removal). */
  drop(accountId: string): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------- rules

export const RULE_TEXT_OPS = ['contains', 'equals', 'starts_with', 'ends_with', 'domain_is'] as const;
export const RULE_NUMBER_OPS = ['gt', 'lt'] as const;
export type RuleOp = typeof RULE_TEXT_OPS[number] | typeof RULE_NUMBER_OPS[number] | 'is';

export interface RuleCondition {
  /** from | to | cc | subject | message_id | header:<name> | size | has_attachment | age_minutes */
  field: string;
  op: RuleOp;
  value: string | number | boolean;
}

export interface RuleMatch {
  mode: 'all' | 'any';
  conditions: RuleCondition[];
}

export type RuleAction =
  | { type: 'move'; folder: string }
  | { type: 'copy'; folder: string }
  | { type: 'add_flags'; flags: string[] }
  | { type: 'remove_flags'; flags: string[] }
  | { type: 'mark_seen' };

export interface Rule {
  id: number;
  account_id: string;
  name: string;
  enabled: boolean;
  priority: number;
  folder: string;
  match: RuleMatch;
  actions: RuleAction[];
  stop: boolean;
  mode: 'dry_run' | 'live';
  created_at: string;
  updated_at: string;
}

export type RuleCreate = Pick<Rule, 'name' | 'match' | 'actions'>
  & Partial<Pick<Rule, 'enabled' | 'priority' | 'folder' | 'stop' | 'mode'>>;
export type RulePatch = Partial<RuleCreate>;

export type RuleRunOutcome = 'applied' | 'dry_run' | 'skipped_writes_off' | 'failed';

export interface RuleRun {
  id: number;
  at: string;
  rule_id: number;
  account_id: string;
  folder: string;
  /** The folder's UIDVALIDITY when the run was recorded (null on rows from before schema step 2). */
  uidvalidity: number | null;
  uid: number;
  message_id: string | null;
  /** Clipped to 200 chars; the only mail text this service stores. */
  subject: string;
  outcome: RuleRunOutcome;
  /** The actions done or (dry run) that would be done. */
  actions: RuleAction[];
  code: ErrorCode | null;
}

export interface RuleStore {
  list(accountId: string): Rule[];
  get(accountId: string, id: number): Rule | null;
  create(accountId: string, input: RuleCreate): Rule;
  update(accountId: string, id: number, patch: RulePatch): Rule;
  remove(accountId: string, id: number): boolean;
  /** Account ids that have at least one enabled rule. */
  accountsWithEnabledRules(): string[];
  getCursor(accountId: string, folder: string): { uidvalidity: number; last_uid: number } | null;
  /** Also deletes the progress markers of the messages the cursor passed (all of them when uidvalidity changed). */
  setCursor(accountId: string, folder: string, uidvalidity: number, lastUid: number): void;
  /**
   * Writes one rule_runs row (a log). `actionsDone` (live rules): also stores the rule's progress marker for the
   * message in rule_applied, in the same transaction.
   */
  recordRun(run: Omit<RuleRun, 'id' | 'at'>, opts?: { actionsDone?: number }): void;
  /**
   * The engine's idempotency marker (rule_applied, never pruned): how many of the rule's effective actions are
   * done on this message; null = the rule never started on it. Deleted when the cursor passes the message.
   */
  getProgress(ruleId: number, accountId: string, folder: string, uidvalidity: number, uid: number): number | null;
  setProgress(ruleId: number, accountId: string, folder: string, uidvalidity: number, uid: number, actionsDone: number): void;
  /**
   * Newest first. `next_before_id` comes from the last row READ (not the last returned): a corrupt row the store
   * skips never ends the keyset walk early. null = no more rows.
   */
  listRuns(accountId: string, opts: { limit: number; before_id?: number; rule_id?: number }): { runs: RuleRun[]; next_before_id: number | null };
}

/** One account's connection as MailService sees it (in memory since the process started). */
export interface ConnectionState {
  connected: boolean;
  last_used_at: string | null;
  /** Mailbox failures in a row since the last success (0 after one); absent from stubs. */
  consecutive_failures?: number;
  last_error_code?: ErrorCode | null;
  last_error_at?: string | null;
  last_ok_at?: string | null;
}

/** What a poller (rule engine, webhook watcher) knows about its work, for GET /diagnose/state. Folder names are raw: the state builder tokenizes them. */
export interface PollerDetail {
  tick_ms: number;
  last_tick_at: string | null;
  accounts: Record<string, {
    next_due_at: string | null;
    in_flight: boolean;
    folders: Record<string, { uidvalidity: number | null; uidnext: number | null; cursor_uid: number | null; last_poll_at: string | null; last_code: ErrorCode | null }>;
  }>;
}

export interface RuleEngine {
  start(): void;
  stop(): Promise<void>;
  /** One poll of one account now (tests, and POST …/rules/poll if ever added). Returns matches handled. */
  pollAccount(accountId: string): Promise<number>;
  state(): { running: boolean; accounts: Record<string, { last_poll_at: string | null; last_code: ErrorCode | null }> };
  /** Per-folder progress and timing (GET /diagnose/state); optional for stubs. */
  detail?(): PollerDetail;
}

// ---------------------------------------------------------------- webhooks (docs/WEBHOOKS.md)

export type WebhookPayload = 'ids' | 'envelope';
/** active / disabled (the webhook's own switch) / blocked_host / no_secret / engine_off (the global switch). */
export type WebhookState = 'active' | 'disabled' | 'blocked_host' | 'no_secret' | 'engine_off';
export const WEBHOOK_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The closed list of delivery error codes (stored, returned, logged; never a server reply or an error text). */
export const WEBHOOK_ERROR_CODES = [
  'timeout', 'connect_failed', 'tls_failed', 'http_4xx', 'http_5xx', 'redirect_refused', 'blocked_host', 'no_secret',
  'too_many_attempts', 'mailbox_unavailable', 'backlog_overflow', 'expired_held',
] as const;
export type WebhookErrorCode = typeof WEBHOOK_ERROR_CODES[number];

export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed' | 'held';
/**
 * Terminal statuses: the only rows the age / cap prune may remove (src/db.ts PRUNE_SCOPE). pending / held are the
 * outbox's work state and are bounded per webhook by MAILMANAGER_WEBHOOK_MAX_BACKLOG instead.
 */
export const WEBHOOK_TERMINAL_STATUSES = ['delivered', 'failed'] as const;
export const WEBHOOK_OPEN_STATUSES = ['pending', 'held'] as const;

export interface Webhook {
  id: number;
  account_id: string;
  name: string;
  folder: string;
  /** The full URL (the query string is a secret: routes mask it for everyone but an unrestricted admin). */
  url: string;
  enabled: boolean;
  payload: WebhookPayload;
  created_at: string;
  updated_at: string;
  /** The result of the last delivery attempt (not of a test). */
  last_delivery_at: string | null;
  last_status_code: number | null;
  last_error: WebhookErrorCode | null;
  /** Failed attempts in a row since the last success. */
  consecutive_failures: number;
}

export type WebhookCreate = Pick<Webhook, 'name' | 'url'> & Partial<Pick<Webhook, 'folder' | 'enabled' | 'payload'>>;
export type WebhookPatch = Partial<WebhookCreate>;

export interface WebhookDelivery {
  id: number;
  /** Unique per delivery, the same on every attempt: the receiver's idempotency key. */
  delivery_id: string;
  webhook_id: number;
  account_id: string;
  folder: string;
  uidvalidity: number;
  uid: number;
  received_at: string | null;
  size: number;
  status: WebhookDeliveryStatus;
  attempts: number;
  last_status_code: number | null;
  last_error: WebhookErrorCode | null;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
  delivered_at: string | null;
}

/** One message seen by the watcher (ids only, no mail content). */
export interface WebhookArrival {
  uidvalidity: number;
  uid: number;
  received_at: string | null;
  size: number;
}

export interface WebhookStore {
  list(accountId: string): Webhook[];
  get(accountId: string, id: number): Webhook | null;
  byId(id: number): Webhook | null;
  /** Throws invalid_argument (bad field, cap reached) / conflict (name taken) / account_not_found. */
  create(accountId: string, input: WebhookCreate): Webhook;
  update(accountId: string, id: number, patch: WebhookPatch): Webhook;
  remove(accountId: string, id: number): boolean;
  /** Account ids with at least one enabled webhook. */
  accountsWithEnabledWebhooks(): string[];
  getCursor(accountId: string, folder: string): { uidvalidity: number; last_uid: number } | null;
  setCursor(accountId: string, folder: string, uidvalidity: number, lastUid: number): void;
  /**
   * In ONE transaction: one delivery row per (webhook, arrival) — unique (webhook, folder, uidvalidity, uid), a
   * duplicate is ignored — and the cursor moved to `lastUid`. Returns the rows inserted.
   */
  recordArrivals(accountId: string, folder: string, webhookIds: number[], arrivals: WebhookArrival[], uidvalidity: number, lastUid: number): number;
  /** Pending rows due at `nowIso`, oldest first. */
  due(nowIso: string, limit: number): WebhookDelivery[];
  /** Any row by id, terminal or not (REST: show / retry; null when pruned). Never a sender decision. */
  delivery(id: number): WebhookDelivery | null;
  /** A pending / held row by id (null when it is terminal or gone): what the sender decides on. */
  openDelivery(id: number): WebhookDelivery | null;
  /**
   * Held rows created more than the retention days ago → `failed` / `expired_held` (none when retention is 0).
   * Returns the rows expired per webhook.
   */
  expireHeld(nowIso: string): Array<{ webhook_id: number; account_id: string; rows: number }>;
  markDelivered(id: number, statusCode: number, nowIso: string): void;
  /** nextAttemptAt null = give up (status failed). `cause` (default `code`) goes to the webhook's last_error. */
  markFailed(id: number, code: WebhookErrorCode, statusCode: number | null, nextAttemptAt: string | null, nowIso: string, cause?: WebhookErrorCode): void;
  /** pending → held (with the reason) for rows of a webhook that cannot deliver now; held → pending when it can. */
  hold(webhookId: number, code: WebhookErrorCode | null, nowIso: string): number;
  release(webhookId: number, nowIso: string): number;
  /**
   * A failed row back to pending with attempts 0; false when the row is not failed (or not of this account).
   * Throws conflict when the webhook's backlog is full (the retried row would be the oldest and overflow at once).
   */
  retry(accountId: string, id: number, nowIso: string): boolean;
  listDeliveries(accountId: string, opts: { limit: number; before_id?: number; webhook_id?: number; status?: WebhookDeliveryStatus }): { deliveries: WebhookDelivery[]; next_before_id: number | null };
  /** Webhook ids with held rows (the sender re-checks them). */
  heldWebhookIds(): number[];
  /** Deliveries of one account by status, and the oldest pending / held row's time. */
  counts(accountId: string): { by_status: Record<WebhookDeliveryStatus, number>; oldest_pending_at: string | null; dropped: WebhookDropped[] };
}

/** Undelivered rows a webhook lost to the backlog limit or the held expiry, as still visible in the (pruned) history. */
export interface WebhookDropped {
  webhook: number;
  backlog_overflow: number;
  expired_held: number;
  last_at: string | null;
}

export interface WebhookSendResult {
  ok: boolean;
  status_code: number | null;
  code: WebhookErrorCode | null;
  ms: number;
}

export interface WebhookSender {
  /** One signed `ping` now, with every allow-list / secret check; never stored. */
  test(webhook: Webhook): Promise<WebhookSendResult>;
  /** Attempts due deliveries once (tests; the loop calls it). Returns attempts made. */
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
  /** Loop timing (GET /diagnose/state); optional for stubs. */
  detail?(): { running: boolean; tick_ms: number; last_pass_at: string | null; last_pass_attempts: number | null; in_pass: boolean };
}

export interface WebhookWatcher {
  start(): void;
  stop(): Promise<void>;
  /** One poll of one account now (tests). Returns the delivery rows inserted. */
  pollAccount(accountId: string): Promise<number>;
  state(): { running: boolean; accounts: Record<string, { last_poll_at: string | null; last_code: ErrorCode | null }> };
  detail?(): PollerDetail;
}

export interface WebhookRuntime {
  store: WebhookStore;
  sender: WebhookSender;
  /** null when MAILMANAGER_WEBHOOKS_ENABLED is false. */
  watcher: WebhookWatcher | null;
}

// ---------------------------------------------------------------- audit

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  actor_sub: string;
  actor_kind: 'user' | 'api_key' | 'system';
  /** via: rest | mcp | rules | webhooks */
  via: string;
  /** message.move, message.copy, message.flags, message.raw, message.attachment, message.decrypt, folder.create, account.create, … */
  action: string;
  account_id: string | null;
  /** SHA-256 digest of the arguments (never the arguments). */
  args_digest: string;
  outcome: 'started' | 'ok' | 'error' | 'refused';
  code: ErrorCode | null;
  /** Duration of the latest event of the row. */
  ms: number | null;
  /** Events this row stands for (one caller's events folded per 60 s, a successful change only when identical; 1 = not folded). */
  count: number;
  /** Time of the latest folded event (null = count 1). */
  last_at: string | null;
  /** The HTTP request id (X-Request-Id) or background run id of the row's first event; null when none. */
  request_id: string | null;
}

export interface AuditLog {
  /** Writes the row with outcome 'started' and returns a handle that completes it. */
  begin(e: { principal: Principal | null; via: string; action: string; accountId: string | null; args: unknown }): { done: (outcome: 'ok' | 'error' | 'refused', code?: ErrorCode | null) => void };
  /** A one-shot event (a refusal): no 'started' row; folded like a completed one. */
  record(e: { principal: Principal | null; via: string; action: string; accountId: string | null; args: unknown }, outcome: 'ok' | 'error' | 'refused', code?: ErrorCode | null): void;
  list(opts: { limit: number; before_id?: number; actor?: string; action?: string; account_id?: string }): AuditEntry[];
}

// ---------------------------------------------------------------- process-wide dependencies

export type Db = DatabaseSync;

/** Built once in src/index.ts (and by the test harness); handed to routes, tools and the engine. */
export interface Deps {
  config: Config;
  /** config.db (accounts, rules, webhooks and their work state). */
  db: Db;
  /**
   * The four files (src/db.ts). Absent = every file is `db` (tests that open one connection with every table);
   * read it through dbsOf(deps).
   */
  dbs?: Record<'config' | 'history' | 'audit' | 'diag', Db>;
  accounts: AccountStore;
  rules: RuleStore;
  audit: AuditLog;
  mail: MailService;
  /** null when MAILMANAGER_RULES_ENABLED is false. */
  engine: RuleEngine | null;
  /** Webhook store, sender and watcher; absent = built on demand over `db` (src/webhooks/index.ts webhooksOf). */
  webhooks?: WebhookRuntime;
  /** Log history, error log, restart marker (src/diagnose/runtime.ts); absent = none (diagnose answers without them). */
  diag?: import('./diagnose/runtime.js').DiagRuntime;
  /** The environment the config was read from (the bundle's variable names and secret list); default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Name lookup for GET /diagnose/network (tests); default the system resolver. */
  diagNet?: import('./diagnose/network.js').NetDeps;
}
