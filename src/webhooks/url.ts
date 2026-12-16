/**
 * Where a webhook may call (docs/WEBHOOKS.md "SSRF controls"). Pure functions, no I/O.
 *
 * The URL is operator input over an API, and this service sits inside the network: a webhook is delivered only to
 * a destination named in MAILMANAGER_WEBHOOK_ALLOWED_HOSTS (env only: whoever can change the environment already
 * owns the process; an API caller cannot widen it).
 *
 *   allow list entry   `host`            https, port 443
 *                      `host:port`       https, that port
 *                      `http://host:port` plain http to exactly that host and port (port required)
 *   matching           exact, case-insensitive host; no wildcards, no IP ranges, no suffix match
 *   stored URL         http(s), no userinfo, no fragment, at most 2048 characters; the query is allowed but SECRET
 */
import { MailError, type WebhookAllowEntry } from '../types.js';

export const WEBHOOK_URL_MAX = 2048;

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const V6_RE = /^\[[0-9a-f:.]{2,45}\]$/;

function hostOk(host: string): boolean {
  return host.length <= 253 && (HOST_RE.test(host) || V6_RE.test(host));
}

/** `host[:port]` → { host, port? }; null when malformed. IPv6 literals must be bracketed. */
function splitHostPort(s: string): { host: string; port: number | null } | null {
  const m = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (!hostOk(host)) return null;
  let port: number | null = null;
  if (m[2] !== undefined) {
    port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return { host, port };
}

/**
 * Parses MAILMANAGER_WEBHOOK_ALLOWED_HOSTS. A malformed entry is a configuration error naming its position (the
 * value is not echoed: an allow list is internal topology).
 */
export function parseWebhookAllowList(raw: string, errors: string[]): WebhookAllowEntry[] {
  const out: WebhookAllowEntry[] = [];
  const seen = new Set<string>();
  raw.split(',').map(s => s.trim()).filter(Boolean).forEach((entry, i) => {
    const at = `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS entry #${i + 1}`;
    let scheme: 'https' | 'http' = 'https';
    let rest = entry;
    if (/^http:\/\//i.test(entry)) { scheme = 'http'; rest = entry.slice(7); } else if (/^https:\/\//i.test(entry)) { rest = entry.slice(8); }
    rest = rest.replace(/\/$/, '');
    const hp = splitHostPort(rest);
    if (!hp) { errors.push(`${at} is not host, host:port or http://host:port (no paths, wildcards or ranges)`); return; }
    if (scheme === 'http' && hp.port === null) { errors.push(`${at}: an http:// entry needs an explicit port (http://host:port)`); return; }
    const e: WebhookAllowEntry = { scheme, host: hp.host, port: hp.port ?? 443 };
    const key = `${e.scheme}://${e.host}:${e.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(e);
  });
  return out;
}

/**
 * Validates a webhook URL for storing (create / PATCH). Throws invalid_argument with fixed text. Returns the URL
 * as parsed (`URL#href`, so the stored form is canonical).
 */
export function checkWebhookUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new MailError('invalid_argument', 'invalid request: url');
  const text = raw.trim();
  if (text.length > WEBHOOK_URL_MAX) throw new MailError('invalid_argument', `invalid request: url is longer than ${WEBHOOK_URL_MAX} characters`);
  let u: URL;
  try { u = new URL(text); } catch { throw new MailError('invalid_argument', 'invalid request: url is not an absolute URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new MailError('invalid_argument', 'invalid request: url must be https (or http to an http:// allow-list entry)');
  if (u.username || u.password || /^[a-z]+:\/\/[^/?#]*@/i.test(text)) throw new MailError('invalid_argument', 'invalid request: url must not carry credentials (user:password@)');
  if (u.hash || text.includes('#')) throw new MailError('invalid_argument', 'invalid request: url must not have a fragment');
  if (!u.hostname || !hostOk(u.hostname.toLowerCase())) throw new MailError('invalid_argument', 'invalid request: url host is not valid');
  return u.href;
}

/** The effective destination of a stored URL; null when it does not parse (then never delivered). */
export function destinationOf(url: string): WebhookAllowEntry | null {
  try {
    const u = new URL(url);
    const scheme = u.protocol === 'https:' ? 'https' : u.protocol === 'http:' ? 'http' : null;
    if (!scheme || u.username || u.password || u.hash) return null;
    const host = u.hostname.toLowerCase();
    if (!hostOk(host)) return null;
    return { scheme, host, port: u.port ? Number(u.port) : scheme === 'https' ? 443 : 80 };
  } catch { return null; }
}

/** True when the URL's scheme + host + port is exactly one allow-list entry. */
export function isAllowed(url: string, allow: readonly WebhookAllowEntry[]): boolean {
  const d = destinationOf(url);
  if (!d) return false;
  return allow.some(e => e.scheme === d.scheme && e.host === d.host && e.port === d.port);
}

/** The URL with its query replaced by `?…` (the query is a secret: it often carries a receiver token). */
/**
 * The URL as callers who are not unrestricted admins see it: the origin and a fixed placeholder. The WHOLE URL after
 * the origin is treated as secret (receivers put tokens in the path as well as in the query).
 */
export function maskWebhookUrl(url: string): string {
  const origin = webhookOrigin(url);
  return origin ? `${origin}/…` : '(invalid)';
}

/** "<scheme>://<host[:port]>" of a stored URL (default port omitted), or '' — the signed body's `destination`. */
export function webhookOrigin(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch { return ''; }
}

/** The host of a stored URL (for the diagnose host token only; never logged or returned). */
export function hostOfUrl(url: string): string {
  return destinationOf(url)?.host ?? '';
}
