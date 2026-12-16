/**
 * Paste-safe identifiers for the diagnose report (docs/DIAGNOSE.md).
 *
 * A host appears only as `host-<8 hex>`: the first 8 hex of an HMAC-SHA256 of the lower-cased host, keyed with a
 * random key drawn when the process starts. Inside one process (one report, or two reports of the same run) the same
 * host gives the same token, so "do these two accounts point at the same server?" can be answered; the token is not a
 * plain hash, so it cannot be looked up against a list of candidate host names, and it changes on every restart.
 */
import crypto from 'node:crypto';

const KEY = crypto.randomBytes(32);

export function hostToken(host: string): string {
  const h = crypto.createHmac('sha256', KEY).update(String(host ?? '').trim().toLowerCase()).digest('hex');
  return `host-${h.slice(0, 8)}`;
}

/** Variable names mentioned in a free-text problem line (config errors may quote values; only names are kept). */
const VAR_NAME = /\b(?:MAILMANAGER_[A-Z0-9_]+|PORT|LOG_LEVEL|SECRETS_DIR)\b/g;

export function variableNames(lines: readonly string[]): string[] {
  const names = new Set<string>();
  for (const l of lines) for (const m of String(l).matchAll(VAR_NAME)) names.add(m[0]);
  return [...names].sort();
}

/**
 * IMAP capabilities by allow list only: the server chooses these strings, so a free-form atom could carry a host,
 * a user name or anything else. Known names pass (case-insensitive, shown upper-cased); a parameterised one passes
 * only with a known mechanism / value (APPENDLIMIT: digits); everything else is dropped.
 */
const KNOWN_CAPABILITIES = new Set([
  'IMAP4', 'IMAP4REV1', 'IMAP4REV2', 'IDLE', 'UIDPLUS', 'MOVE', 'CONDSTORE', 'QRESYNC', 'ENABLE', 'NAMESPACE', 'ID',
  'LITERAL+', 'LITERAL-', 'SPECIAL-USE', 'CREATE-SPECIAL-USE', 'STARTTLS', 'LOGINDISABLED', 'SASL-IR', 'QUOTA', 'ACL',
  'RIGHTS=TEKX', 'CHILDREN', 'UNSELECT', 'ESEARCH', 'ESORT', 'SORT', 'SORT=DISPLAY', 'LIST-EXTENDED', 'LIST-STATUS',
  'BINARY', 'CATENATE', 'MULTIAPPEND', 'WITHIN', 'SEARCHRES', 'XLIST', 'METADATA', 'METADATA-SERVER', 'OBJECTID',
  'STATUS=SIZE', 'SAVEDATE', 'PREVIEW', 'UTF8=ACCEPT', 'UTF8=ONLY', 'COMPRESS=DEFLATE', 'X-GM-EXT-1', 'NOTIFY',
  'FILTERS', 'URLAUTH', 'CONVERT', 'I18NLEVEL=1', 'I18NLEVEL=2', 'LANGUAGE', 'REPLACE', 'UNAUTHENTICATE', 'APPENDLIMIT',
]);
const PARAM_CAPABILITY = /^(?:AUTH=(?:PLAIN|LOGIN|XOAUTH2|OAUTHBEARER|CRAM-MD5|DIGEST-MD5|SCRAM-SHA-1(?:-PLUS)?|SCRAM-SHA-256(?:-PLUS)?|GSSAPI|NTLM|EXTERNAL|ANONYMOUS)|THREAD=(?:ORDEREDSUBJECT|REFERENCES|REFS)|CONTEXT=(?:SEARCH|SORT)|APPENDLIMIT=\d{1,12})$/;

export function safeCapabilities(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const c of list) {
    if (typeof c !== 'string' || c.length > 40) continue;
    const u = c.toUpperCase();
    if (KNOWN_CAPABILITIES.has(u) || PARAM_CAPABILITY.test(u)) out.push(u);
    if (out.length >= 100) break;
  }
  return out;
}
