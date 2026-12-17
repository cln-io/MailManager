/**
 * Every setting of the server, read ONCE from the environment by readConfig(env) (docs/SCOPE.md §11).
 *
 * readConfig never throws. Problems are collected:
 *   errors     → /api (and /mcp) answer 503; /healthz still answers; one startup line names every problem;
 *   mcpErrors  → only /mcp answers 503 (with MAILMANAGER_MCP_ENABLED=true); /api still serves;
 *   uiErrors   → only /ui answers 503 (with MAILMANAGER_UI_ENABLED=true); /api still serves;
 *   warnings   → printed at startup, nothing disabled.
 * A message names the variable and, for a non-secret malformed value, the value; a secret is never echoed.
 *
 * The variable table is src/env-vars.ts; tests/config.test.ts holds this file to exactly that set.
 */
import crypto from 'node:crypto';
import { DEFAULT_SOURCE_URL } from './build-info.js';
import { GROUP_NAMES, TOOL_GROUPS } from './groups.js';
import { mcpEnableVar, mcpScopeVar, mcpUserGroupVar, unknownServerVars } from './env-vars.js';
import { readSecret, readSecretFile, secretSource, type SecretSource } from './secrets.js';
import { parsePgpKeys, pgpKeyResolver } from './pgp-config.js';
import { parseWebhookAllowList } from './webhooks/url.js';
import { webhookSecretResolver } from './webhooks/secrets.js';
import {
  ACCOUNT_ID_RE, DEFAULT_AUDIT_MAX_ROWS, DEFAULT_AUDIT_MIN_KEEP_HOURS, DEFAULT_RETENTION_DAYS, DEFAULT_RULE_RUNS_MAX_ROWS, ROLE_RANK,
  type ApiKeyEntry, type Config, type CredentialResult, type GroupGate, type McpConfig, type Role,
} from './types.js';

/** Asymmetric JWS algorithms only: HS* (signed with a shared secret) and `none` are never accepted. */
export const ASYMMETRIC_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'] as const;
/** Channels a LOG_LEVEL_<CHANNEL> variable can set (not `audit`: the audit record is never dropped). */
export const LOG_LEVEL_CHANNELS = ['app', 'api', 'mcp', 'tool', 'mail', 'rules', 'auth', 'db', 'webhooks'] as const;
export const DEFAULT_SLOW_OP_MS = 5_000;
export const DEFAULT_ALGS = ['RS256', 'ES256'];
/** The scopes the provider is set up with, advertised in the protected-resource metadata. */
export const STANDARD_SCOPES = ['openid', 'email', 'profile', 'offline_access'];
export const API_KEY_PREFIX = 'mm_';
export const API_KEY_MIN_LENGTH = 32;
export const DEFAULT_LOG_RING_SIZE = 2000;
export const UI_PROXY_SECRET_MIN_LENGTH = 32;

const MiB = 1024 * 1024;
const MAX_BODY_LIMIT_BYTES = 16 * MiB;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

const list = (v: string | undefined): string[] => (v ?? '').split(',').map(s => s.trim()).filter(Boolean);

export function parseBool(raw: string | undefined): boolean | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return null;
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  return null;
}

function boolSetting(env: NodeJS.ProcessEnv, name: string, def: boolean, errors: string[]): boolean {
  const raw = env[name];
  const b = parseBool(raw);
  if (b === null && (raw ?? '').trim()) {
    errors.push(`${name}="${(raw ?? '').trim().slice(0, 40)}" is not a boolean (true/false/1/0/yes/no/on/off)`);
    return def;
  }
  return b ?? def;
}

/**
 * The four database files: an explicit MAILMANAGER_<NAME>_DB_PATH, else `<name>.db` next to MAILMANAGER_DB_PATH
 * (its directory is the data directory). Every file needs its own path, different from the legacy file.
 */
export function databasePaths(legacy: string, explicit: Record<'config' | 'history' | 'audit' | 'diag', string | undefined>, errors: string[]): Config['dbPaths'] {
  const memory = legacy === ':memory:';
  const dir = memory ? '' : (legacy.includes('/') ? legacy.slice(0, legacy.lastIndexOf('/')) || '/' : '.');
  const out = {} as Config['dbPaths'];
  for (const name of ['config', 'history', 'audit', 'diag'] as const) {
    const v = (explicit[name] ?? '').trim();
    out[name] = v || (memory ? ':memory:' : `${dir === '/' ? '' : dir}/${name}.db`);
  }
  const files = Object.entries(out).filter(([, p]) => p !== ':memory:');
  const seen = new Map<string, string>();
  for (const [name, p] of files) {
    const other = seen.get(p);
    if (other) errors.push(`MAILMANAGER_${name.toUpperCase()}_DB_PATH and MAILMANAGER_${other.toUpperCase()}_DB_PATH name the same file`);
    seen.set(p, name);
    if (!memory && p === legacy) errors.push(`MAILMANAGER_${name.toUpperCase()}_DB_PATH names the legacy file MAILMANAGER_DB_PATH`);
  }
  return out;
}

function intSetting(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number, errors: string[]): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
    errors.push(`${name}="${raw.slice(0, 40)}" is not an integer between ${min} and ${max}`);
    return def;
  }
  return n;
}

/** "512kb" / "1mb" / "2048" (bytes) → bytes, else null. */
export function parseByteSize(v: string): number | null {
  const m = /^(\d+)\s*(b|kb|mb)?$/.exec(v.trim().toLowerCase());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === 'mb' ? n * MiB : m[2] === 'kb' ? n * 1024 : n;
}

function sizeSetting(env: NodeJS.ProcessEnv, name: string, def: string, errors: string[]): { text: string; bytes: number } {
  const raw = (env[name] ?? '').trim().toLowerCase() || def;
  const bytes = parseByteSize(raw);
  if (bytes === null || bytes < 1024 || bytes > MAX_BODY_LIMIT_BYTES) {
    errors.push(`${name}="${raw.slice(0, 40)}" is not a size between 1kb and 16mb`);
    return { text: def, bytes: parseByteSize(def) ?? 256 * 1024 };
  }
  return { text: raw, bytes };
}

function absoluteUrl(env: NodeJS.ProcessEnv, name: string, errors: string[]): URL | null {
  const raw = (env[name] ?? '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('not http(s)');
    if (u.hash || u.search) throw new Error('no query or fragment allowed');
    if (u.username || u.password) throw new Error('no credentials in the URL');
    return u;
  } catch (e) {
    errors.push(`${name} is not an absolute http(s) URL (${e instanceof Error ? e.message : 'invalid'})`);
    return null;
  }
}

/** Host name of a Host header value, lower-case, port removed ([v6] kept bracketed). */
export function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const i = h.lastIndexOf(':');
  return i >= 0 && h.indexOf(':') === i ? h.slice(0, i) : h;
}

function oneScope(env: NodeJS.ProcessEnv, name: string, errors: string[]): string {
  const v = (env[name] ?? '').trim();
  if (/\s/.test(v)) errors.push(`${name} must be one scope name`);
  return v;
}

// ---------------------------------------------------------------- API keys

const ROLES = Object.keys(ROLE_RANK) as Role[];

export function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Parses MAILMANAGER_API_KEYS (already read from env / file). Entries are named by position, never by key. */
export function parseApiKeys(raw: string, errors: string[]): ApiKeyEntry[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    errors.push('MAILMANAGER_API_KEYS is not valid JSON (expected an array of { name, key, role, accounts? })');
    return [];
  }
  if (!Array.isArray(parsed)) {
    errors.push('MAILMANAGER_API_KEYS must be a JSON array');
    return [];
  }
  const out: ApiKeyEntry[] = [];
  const names = new Set<string>();
  const digests = new Set<string>();
  parsed.forEach((item: unknown, i) => {
    const at = `MAILMANAGER_API_KEYS entry #${i + 1}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`${at} is not an object`); return; }
    const e = item as Record<string, unknown>;
    const extra = Object.keys(e).filter(k => !['name', 'key', 'role', 'accounts'].includes(k));
    if (extra.length) { errors.push(`${at} has unknown fields (allowed: name, key, role, accounts)`); return; }
    if (typeof e.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(e.name)) { errors.push(`${at}: name must be 1-64 letters, digits, . _ -`); return; }
    if (typeof e.key !== 'string' || !e.key.startsWith(API_KEY_PREFIX) || e.key.length < API_KEY_MIN_LENGTH || /\s/.test(e.key)) {
      errors.push(`${at} (${e.name}): key must start with ${API_KEY_PREFIX} and be at least ${API_KEY_MIN_LENGTH} characters without spaces`);
      return;
    }
    if (typeof e.role !== 'string' || !ROLES.includes(e.role as Role)) { errors.push(`${at} (${e.name}): role must be one of ${ROLES.join(', ')}`); return; }
    let accounts: string[] | null = null;
    if (e.accounts !== undefined && e.accounts !== null) {
      if (!Array.isArray(e.accounts) || e.accounts.some(a => typeof a !== 'string' || !ACCOUNT_ID_RE.test(a))) {
        errors.push(`${at} (${e.name}): accounts must be an array of account ids`);
        return;
      }
      accounts = [...new Set(e.accounts as string[])];
    }
    if (names.has(e.name)) { errors.push(`${at}: name ${e.name} is used twice`); return; }
    const digest = sha256Hex(e.key);
    if (digests.has(digest)) { errors.push(`${at} (${e.name}): the same key is listed twice`); return; }
    names.add(e.name);
    digests.add(digest);
    out.push({ name: e.name, keySha256: digest, role: e.role as Role, accounts });
  });
  return out;
}

// ---------------------------------------------------------------- IMAP credentials

/** The user with an address-shaped domain lower-cased; the local part stays exact. */
function canonicalUser(user: string): string {
  const at = user.lastIndexOf('@');
  return at < 0 ? user : `${user.slice(0, at)}@${user.slice(at + 1).toLowerCase()}`;
}

function canonicalHost(host: string): string {
  return host.trim().replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
}

/** The canonical lookup key for (user, host, port?): `user@host` / `user@host:port`, `[v6]` bracketed. */
export function credentialKey(user: string, host: string, port?: number | null): string {
  const h = canonicalHost(host);
  const hostPart = h.includes(':') ? `[${h}]` : h;
  return `${canonicalUser(user)}@${hostPart}${port ? `:${port}` : ''}`;
}

const BRACKETED_HOST_RE = /^\[([0-9A-Fa-f:.]{2,45})\](?::([0-9]{1,5}))?$/;
const HOST_PORT_RE = /^([A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?$/;
const BARE_V6_RE = /^[0-9A-Fa-f:.]{2,45}$/;

/** Canonicalises an operator-typed key (split at the LAST `@`); null = not a `user@host[:port]` key. */
export function normalizeCredentialKey(raw: string): string | null {
  const key = raw.trim();
  const at = key.lastIndexOf('@');
  if (at <= 0 || at === key.length - 1) return null;
  const user = key.slice(0, at);
  const hostPart = key.slice(at + 1);
  if (/\s/.test(user)) return null;
  let host: string;
  let portText: string | undefined;
  const bracketed = BRACKETED_HOST_RE.exec(hostPart);
  if (bracketed) {
    host = bracketed[1];
    portText = bracketed[2];
  } else if (hostPart.split(':').length > 2) {
    if (!BARE_V6_RE.test(hostPart)) return null;
    host = hostPart;
  } else {
    const m = HOST_PORT_RE.exec(hostPart);
    if (!m) return null;
    host = m[1];
    portText = m[2];
  }
  let port: number | null = null;
  if (portText !== undefined) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return credentialKey(user, host, port);
}

/**
 * Parses MAILMANAGER_IMAP_CREDENTIALS into canonical key → value (a password, or a file path starting with `/`).
 * A bad entry is named by its position (`#3`), never by its key (keys carry user and host names).
 */
export function parseCredentials(raw: string, errors: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw.trim()) return map;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    errors.push('MAILMANAGER_IMAP_CREDENTIALS is not valid JSON (expected an object keyed user@host or user@host:port)');
    return map;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('MAILMANAGER_IMAP_CREDENTIALS must be a JSON object keyed user@host or user@host:port');
    return map;
  }
  Object.entries(parsed as Record<string, unknown>).forEach(([k, v], i) => {
    const at = `MAILMANAGER_IMAP_CREDENTIALS entry #${i + 1}`;
    const key = normalizeCredentialKey(k);
    if (!key) { errors.push(`${at}: key is not user@host or user@host:port`); return; }
    if (typeof v !== 'string' || !v.trim()) { errors.push(`${at}: value must be a non-empty string (a password, or a file path starting with /)`); return; }
    if (map.has(key)) { errors.push(`${at}: the same user and host are listed twice`); return; }
    map.set(key, v.trim());
  });
  return map;
}

/**
 * The destination-bound lookup: `user@host:port` wins over `user@host`; the host is case-insensitive. A value
 * starting with `/` is read from that file on EVERY call (a rotated secret file is picked up on the next connect).
 */
export function credentialResolver(map: ReadonlyMap<string, string>): (username: string, host: string, port: number) => CredentialResult {
  return (username, host, port) => {
    if (!username || !host) return { status: 'missing' };
    const value = map.get(credentialKey(username, host, port)) ?? map.get(credentialKey(username, host));
    if (value === undefined) return { status: 'missing' };
    if (!value.startsWith('/')) return { status: 'found', password: value };
    const r = readSecretFile(value);
    return 'value' in r ? { status: 'found', password: r.value } : { status: 'unreadable' };
  };
}

// ---------------------------------------------------------------- readConfig

export interface ConfigSources {
  apiKeys: SecretSource;
  imapCredentials: SecretSource;
  uiProxySecret: SecretSource;
  pgpKeys: SecretSource;
  webhookSecrets: SecretSource;
}

/** Where the two secrets came from, for the startup line (never the values). Filled by readConfig. */
export const configSources = new WeakMap<Config, ConfigSources>();

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const errors: string[] = [];
  const mcpErrors: string[] = [];
  const uiErrors: string[] = [];
  const warnings: string[] = [];

  // ---- core
  const port = intSetting(env, 'PORT', 3000, 1, 65_535, errors);
  const levelRaw = (env.LOG_LEVEL ?? '').trim().toLowerCase();
  const levels = ['debug', 'info', 'warn', 'error'] as const;
  const logLevel = levels.find(l => l === levelRaw) ?? 'info';
  if (levelRaw && !levels.some(l => l === levelRaw)) errors.push(`LOG_LEVEL="${levelRaw.slice(0, 20)}" is not one of ${levels.join(', ')}`);
  const logChannelLevels: Config['logChannelLevels'] = {};
  for (const ch of LOG_LEVEL_CHANNELS) {
    const name = `LOG_LEVEL_${ch.toUpperCase()}`;
    const raw = (env[name] ?? '').trim().toLowerCase();
    if (!raw) continue;
    const l = levels.find(x => x === raw);
    if (l) logChannelLevels[ch] = l; else errors.push(`${name}="${raw.slice(0, 20)}" is not one of ${levels.join(', ')}`);
  }
  const formatRaw = (env.LOG_FORMAT ?? '').trim().toLowerCase();
  const logFormat: Config['logFormat'] = formatRaw === 'pretty' ? 'pretty' : 'json';
  if (formatRaw && formatRaw !== 'json' && formatRaw !== 'pretty') errors.push(`LOG_FORMAT="${formatRaw.slice(0, 20)}" is not json or pretty`);
  const slowOpMs = intSetting(env, 'MAILMANAGER_SLOW_OP_MS', DEFAULT_SLOW_OP_MS, 0, 3_600_000, errors);
  const dbPath = (env.MAILMANAGER_DB_PATH ?? '').trim() || '/data/mailmanager.db';
  const dbPaths = databasePaths(dbPath, {
    config: env.MAILMANAGER_CONFIG_DB_PATH, history: env.MAILMANAGER_HISTORY_DB_PATH, audit: env.MAILMANAGER_AUDIT_DB_PATH, diag: env.MAILMANAGER_DIAG_DB_PATH,
  }, errors);
  const retentionDays = intSetting(env, 'MAILMANAGER_RETENTION_DAYS', DEFAULT_RETENTION_DAYS, 0, 36_500, errors);
  const auditMaxRows = intSetting(env, 'MAILMANAGER_AUDIT_MAX_ROWS', DEFAULT_AUDIT_MAX_ROWS, 0, 10_000_000, errors);
  const auditMinKeepHours = intSetting(env, 'MAILMANAGER_AUDIT_MIN_KEEP_HOURS', DEFAULT_AUDIT_MIN_KEEP_HOURS, 0, 8760, errors);
  // the hard ceiling the floor cannot override: never 0, never below the soft cap
  const auditHardMaxRows = intSetting(env, 'MAILMANAGER_AUDIT_HARD_MAX_ROWS', 10 * (auditMaxRows > 0 ? auditMaxRows : DEFAULT_AUDIT_MAX_ROWS), 1, 100_000_000, errors);
  if (auditMaxRows > 0 && auditHardMaxRows < auditMaxRows) errors.push(`MAILMANAGER_AUDIT_HARD_MAX_ROWS (${auditHardMaxRows}) must be at least MAILMANAGER_AUDIT_MAX_ROWS (${auditMaxRows})`);
  const ruleRunsMaxRows = intSetting(env, 'MAILMANAGER_RULE_RUNS_MAX_ROWS', DEFAULT_RULE_RUNS_MAX_ROWS, 0, 10_000_000, errors);
  const logRingSize = intSetting(env, 'MAILMANAGER_LOG_RING_SIZE', DEFAULT_LOG_RING_SIZE, 0, 50_000, errors);
  const logHistory = {
    maxLines: intSetting(env, 'MAILMANAGER_LOG_HISTORY_MAX_LINES', 20_000, 0, 1_000_000, errors),
    days: intSetting(env, 'MAILMANAGER_LOG_HISTORY_DAYS', 7, 1, 365, errors),
    maxBytes: intSetting(env, 'MAILMANAGER_LOG_HISTORY_MAX_BYTES', 16 * 1024 * 1024, 1024 * 1024, 1024 * 1024 * 1024, errors),
  };

  // ---- source link (AGPL-3.0 §13): an invalid value is a configuration error and falls back to the default
  const sourceUrl = absoluteUrl(env, 'MAILMANAGER_SOURCE_URL', errors)?.href ?? DEFAULT_SOURCE_URL;

  // ---- api
  const publicUrl = absoluteUrl(env, 'MAILMANAGER_PUBLIC_URL', errors);
  if (publicUrl && publicUrl.pathname !== '/') errors.push('MAILMANAGER_PUBLIC_URL must be an origin without a path (the API lives at /api/v1)');
  const extraHosts = list(env.MAILMANAGER_ALLOWED_HOSTS).map(hostnameOf);
  const allowedHosts = [...new Set([...(publicUrl ? [publicUrl.hostname.toLowerCase()] : []), ...extraHosts])];
  if (!allowedHosts.length) warnings.push('no MAILMANAGER_PUBLIC_URL and no MAILMANAGER_ALLOWED_HOSTS: any Host header is accepted (DNS-rebinding defence off)');
  const body = sizeSetting(env, 'MAILMANAGER_BODY_LIMIT', '256kb', errors);
  const api = {
    publicUrl: publicUrl ? publicUrl.origin : '',
    allowedHosts,
    bodyLimitBytes: body.bytes,
    rateLimitPerMin: intSetting(env, 'MAILMANAGER_RATE_LIMIT_PER_MIN', 300, 0, 100_000, errors),
  };

  // ---- auth
  const issuer = (env.MAILMANAGER_OIDC_ISSUER ?? '').trim();
  const jwks = absoluteUrl(env, 'MAILMANAGER_OIDC_JWKS_URL', errors);
  const jwksSet = !!(env.MAILMANAGER_OIDC_JWKS_URL ?? '').trim();
  const oidcConfigured = !!issuer || jwksSet;
  if (oidcConfigured && !issuer) errors.push('MAILMANAGER_OIDC_ISSUER is not set (needed with MAILMANAGER_OIDC_JWKS_URL)');
  if (oidcConfigured && !jwksSet) errors.push('MAILMANAGER_OIDC_JWKS_URL is not set (needed with MAILMANAGER_OIDC_ISSUER)');
  if (jwks && jwks.protocol === 'http:' && !LOOPBACK.has(jwks.hostname)) {
    errors.push('MAILMANAGER_OIDC_JWKS_URL must be https (whoever can alter the key list can mint accepted tokens)');
  }
  const audience = (env.MAILMANAGER_OIDC_AUDIENCE ?? '').trim() || api.publicUrl;
  if (oidcConfigured && !audience) errors.push('MAILMANAGER_OIDC_AUDIENCE is not set (and no MAILMANAGER_PUBLIC_URL to default to)');
  const algs = list(env.MAILMANAGER_OIDC_ALLOWED_ALGS);
  const allowedAlgs = algs.length ? algs : [...DEFAULT_ALGS];
  const badAlgs = allowedAlgs.filter(a => !(ASYMMETRIC_ALGS as readonly string[]).includes(a));
  if (badAlgs.length) errors.push(`MAILMANAGER_OIDC_ALLOWED_ALGS has ${badAlgs.map(a => a.slice(0, 10)).join(', ')}: only asymmetric algorithms are allowed (${ASYMMETRIC_ALGS.join(', ')})`);
  const clockSkewSec = intSetting(env, 'MAILMANAGER_OIDC_CLOCK_SKEW_SEC', 30, 0, 300, errors);

  const keysSecret = readSecret(env, 'MAILMANAGER_API_KEYS');
  if (keysSecret.error) errors.push(keysSecret.error);
  const apiKeys = parseApiKeys(keysSecret.value, errors);
  if (!oidcConfigured && !apiKeys.length) warnings.push('neither OIDC (MAILMANAGER_OIDC_ISSUER / _JWKS_URL) nor MAILMANAGER_API_KEYS is configured: every /api call is refused');

  const auth = {
    oidcConfigured,
    issuer,
    jwksUrl: jwks ? jwks.href : '',
    audience,
    allowedAlgs: badAlgs.length ? allowedAlgs.filter(a => !badAlgs.includes(a)) : allowedAlgs,
    clockSkewSec,
    requiredScope: oneScope(env, 'MAILMANAGER_OIDC_REQUIRED_SCOPE', errors),
    groupRead: (env.MAILMANAGER_GROUP_READ ?? '').trim(),
    groupWrite: (env.MAILMANAGER_GROUP_WRITE ?? '').trim(),
    groupAdmin: (env.MAILMANAGER_GROUP_ADMIN ?? '').trim(),
    apiKeys,
  };
  if (oidcConfigured && !auth.groupRead) warnings.push('MAILMANAGER_GROUP_READ is not set: every valid access token of the issuer may read every account');

  // ---- mail
  const credSecret = readSecret(env, 'MAILMANAGER_IMAP_CREDENTIALS');
  if (credSecret.error) errors.push(credSecret.error);
  const credentials = parseCredentials(credSecret.value, errors);
  const allowInsecureTls = boolSetting(env, 'MAILMANAGER_ALLOW_INSECURE_TLS', false, errors);
  if (allowInsecureTls) warnings.push('MAILMANAGER_ALLOW_INSECURE_TLS=true: accounts with tls_verify false send their password to an unverified server');
  const writesEnabled = boolSetting(env, 'MAILMANAGER_WRITES_ENABLED', false, errors);
  // PGP (SCOPE §17): with PGP on, a bad key secret takes /api out of service; with PGP off it is only a warning
  const pgpEnabled = boolSetting(env, 'MAILMANAGER_PGP_ENABLED', false, errors);
  const pgpProblems: string[] = [];
  const pgpSecret = readSecret(env, 'MAILMANAGER_PGP_KEYS');
  if (pgpSecret.error) pgpProblems.push(pgpSecret.error);
  const pgpKeys = parsePgpKeys(pgpSecret.value, pgpProblems);
  if (pgpEnabled) {
    errors.push(...pgpProblems);
    if (!pgpProblems.length && !pgpKeys.size) warnings.push('MAILMANAGER_PGP_ENABLED=true but MAILMANAGER_PGP_KEYS has no key: every decrypt request answers no_pgp_key');
  } else {
    warnings.push(...pgpProblems.map(p => `${p} (ignored: MAILMANAGER_PGP_ENABLED is off)`));
  }
  const mail = {
    writesEnabled,
    allowInsecureTls,
    maxMessageBytes: intSetting(env, 'MAILMANAGER_MAX_MESSAGE_BYTES', 25 * MiB, 64 * 1024, 512 * MiB, errors),
    textClipChars: intSetting(env, 'MAILMANAGER_TEXT_CLIP_CHARS', 20_000, 100, 10_000_000, errors),
    connectTimeoutMs: intSetting(env, 'MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS', 15_000, 1_000, 300_000, errors),
    opTimeoutMs: intSetting(env, 'MAILMANAGER_IMAP_OP_TIMEOUT_MS', 60_000, 1_000, 900_000, errors),
    idleCloseMs: intSetting(env, 'MAILMANAGER_IMAP_IDLE_CLOSE_MS', 300_000, 1_000, 86_400_000, errors),
    resolveCredential: credentialResolver(credentials),
    pgp: {
      enabled: pgpEnabled,
      maxDecryptedBytes: intSetting(env, 'MAILMANAGER_PGP_MAX_DECRYPTED_BYTES', 25 * MiB, 64 * 1024, 512 * MiB, errors),
      ...pgpKeyResolver(pgpKeys),
    },
  };

  // ---- rules
  const rules = {
    enabled: boolSetting(env, 'MAILMANAGER_RULES_ENABLED', false, errors),
    minPollSec: intSetting(env, 'MAILMANAGER_RULES_MIN_POLL_SEC', 30, 5, 86_400, errors),
    maxPerPoll: intSetting(env, 'MAILMANAGER_RULES_MAX_PER_POLL', 200, 1, 10_000, errors),
  };

  // ---- mcp (its problems go to mcpErrors: they never take /api down)
  const mcpEnabled = boolSetting(env, 'MAILMANAGER_MCP_ENABLED', false, errors);
  const resourceExplicit = absoluteUrl(env, 'MAILMANAGER_MCP_RESOURCE_URL', mcpErrors);
  const resource = resourceExplicit ?? (publicUrl ? new URL('/mcp', publicUrl.origin) : null);
  const resourceUrl = resource ? resource.href.replace(/\/$/, resource.pathname === '/' ? '/' : '') : '';
  const resourcePath = resource ? resource.pathname.replace(/\/$/, '') : '';
  const mcpBody = sizeSetting(env, 'MAILMANAGER_MCP_BODY_LIMIT', '512kb', mcpErrors);
  const allowedOrigins = list(env.MAILMANAGER_MCP_ALLOWED_ORIGINS);
  for (const o of allowedOrigins) {
    if (o.includes('://')) {
      try { new URL(o); } catch { mcpErrors.push(`MAILMANAGER_MCP_ALLOWED_ORIGINS entry "${o.slice(0, 80)}" is not a valid origin`); }
    }
  }
  const groups: Record<string, GroupGate> = {};
  for (const g of GROUP_NAMES) {
    groups[g] = {
      enabled: boolSetting(env, mcpEnableVar(g), TOOL_GROUPS[g]?.default ?? false, mcpErrors),
      scope: oneScope(env, mcpScopeVar(g), mcpErrors),
      userGroup: (env[mcpUserGroupVar(g)] ?? '').trim(),
    };
  }
  const mcpAudience = (env.MAILMANAGER_MCP_AUDIENCE ?? '').trim();
  const mcp: McpConfig = {
    enabled: mcpEnabled,
    resourceUrl,
    resourcePath,
    // RFC 9728 §3.1: the well-known suffix goes between the origin and the resource path
    resourceMetadataUrl: resource ? `${resource.origin}/.well-known/oauth-protected-resource${resourcePath}` : '',
    issuer,
    jwksUrl: auth.jwksUrl,
    audience: mcpAudience || resourceUrl,
    alsoAudiences: !mcpAudience && auth.audience && auth.audience !== resourceUrl ? [auth.audience] : [],
    allowedAlgs: auth.allowedAlgs,
    clockSkewSec,
    requiredScope: oneScope(env, 'MAILMANAGER_MCP_REQUIRED_SCOPE', mcpErrors),
    userGroup: (env.MAILMANAGER_MCP_USER_GROUP ?? '').trim(),
    allowedHosts: [...new Set([...(resource ? [resource.hostname.toLowerCase()] : []), ...allowedHosts])],
    allowedOrigins,
    bodyLimit: mcpBody.text,
    bodyLimitBytes: mcpBody.bytes,
    rateLimitPerMin: intSetting(env, 'MAILMANAGER_MCP_RATE_LIMIT_PER_MIN', 120, 0, 100_000, mcpErrors),
    toolTimeoutMs: intSetting(env, 'MAILMANAGER_MCP_TOOL_TIMEOUT_MS', 45_000, 1_000, 600_000, mcpErrors),
    replyBudgetBytes: intSetting(env, 'MAILMANAGER_MCP_REPLY_BUDGET_BYTES', 25_000, 4_000, 1_000_000, mcpErrors),
    groups,
  };
  if (mcpEnabled) {
    if (!resource) mcpErrors.push('MAILMANAGER_MCP_RESOURCE_URL is not set (and no MAILMANAGER_PUBLIC_URL to default to)');
    if (!issuer || !auth.jwksUrl) mcpErrors.push('MCP needs MAILMANAGER_OIDC_ISSUER and MAILMANAGER_OIDC_JWKS_URL (MCP accepts OAuth access tokens only)');
  }

  // ---- ui (its problems go to uiErrors: they never take /api down). The secret is reduced to its digest at once.
  const uiEnabled = boolSetting(env, 'MAILMANAGER_UI_ENABLED', false, errors);
  const uiSecret = readSecret(env, 'MAILMANAGER_UI_PROXY_SECRET');
  if (uiSecret.error) uiErrors.push(uiSecret.error);
  let proxySecretSha256 = '';
  if (uiSecret.value) {
    if (uiSecret.value.length < UI_PROXY_SECRET_MIN_LENGTH || /\s/.test(uiSecret.value)) {
      uiErrors.push(`MAILMANAGER_UI_PROXY_SECRET must be at least ${UI_PROXY_SECRET_MIN_LENGTH} characters without spaces`);
    } else {
      proxySecretSha256 = sha256Hex(uiSecret.value);
    }
  }
  const ui = { enabled: uiEnabled, proxySecretSha256 };
  if (uiEnabled) {
    if (!proxySecretSha256 && !uiSecret.error && !uiErrors.length) uiErrors.push('MAILMANAGER_UI_PROXY_SECRET is not set (needed with MAILMANAGER_UI_ENABLED=true: the forward-auth headers are trusted only with it)');
    if (!api.publicUrl) warnings.push('MAILMANAGER_UI_ENABLED=true without MAILMANAGER_PUBLIC_URL: the UI cannot check a browser Origin, so every UI change (move, flag, account, rule) is refused 403');
  }

  // ---- webhooks (docs/WEBHOOKS.md): delivery needs the switch AND an allow-list entry AND a signing secret
  const webhooksEnabled = boolSetting(env, 'MAILMANAGER_WEBHOOKS_ENABLED', false, errors);
  const webhookAllow = parseWebhookAllowList(env.MAILMANAGER_WEBHOOK_ALLOWED_HOSTS ?? '', errors);
  const webhooks = {
    enabled: webhooksEnabled,
    allowedHosts: webhookAllow,
    minPollSec: intSetting(env, 'MAILMANAGER_WEBHOOKS_MIN_POLL_SEC', 30, 5, 86_400, errors),
    maxPerPoll: intSetting(env, 'MAILMANAGER_WEBHOOKS_MAX_PER_POLL', 200, 1, 10_000, errors),
    timeoutMs: intSetting(env, 'MAILMANAGER_WEBHOOK_TIMEOUT_MS', 10_000, 500, 120_000, errors),
    maxAttempts: intSetting(env, 'MAILMANAGER_WEBHOOK_MAX_ATTEMPTS', 6, 1, 20, errors),
    deliveriesMaxRows: intSetting(env, 'MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS', 5000, 100, 1_000_000, errors),
    maxBacklog: intSetting(env, 'MAILMANAGER_WEBHOOK_MAX_BACKLOG', 1000, 10, 100_000, errors),
    resolveSecret: webhookSecretResolver(env, errors),
  };
  if (webhooksEnabled && !webhookAllow.length) warnings.push('MAILMANAGER_WEBHOOKS_ENABLED=true without MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: no webhook is delivered (state blocked_host)');

  // Fail closed: an unknown MAILMANAGER_* variable (retired name, typo) is an error, named but never echoed
  for (const name of unknownServerVars(env)) errors.push(`${name} is not a setting of this server (retired name or typo?); remove or rename it`);

  const config: Config = { port, logLevel, logChannelLevels, logFormat, slowOpMs, dbPath, dbPaths, retentionDays, auditMaxRows, auditMinKeepHours, auditHardMaxRows, ruleRunsMaxRows, logRingSize, logHistory, sourceUrl, auth, api, mail, rules, mcp, ui, webhooks, errors, mcpErrors, uiErrors, warnings };
  configSources.set(config, { apiKeys: keysSecret.source, imapCredentials: credSecret.source, uiProxySecret: uiSecret.source, pgpKeys: pgpSecret.source, webhookSecrets: secretSource(env, 'MAILMANAGER_WEBHOOK_SECRETS') });
  return config;
}
