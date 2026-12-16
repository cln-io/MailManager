/**
 * Paste-safe identifiers for the diagnose report (docs/DIAGNOSE.md).
 *
 * A host appears only as `host-<8 hex>`, the keyed token of src/diagnose/tokens.ts: with the per-install key once
 * useInstallKey() was called at startup (the same token in every report, state and bundle of this installation),
 * else with a key drawn when the process starts. The token is not a plain hash, so it cannot be looked up against a
 * list of candidate host names.
 */
import { createTokenizer, type InstallKey, type Tokenizer } from './tokens.js';
import crypto from 'node:crypto';

let shared: Tokenizer = createTokenizer({ key: crypto.randomBytes(32), stable: false });

/** Startup: key every token of this process with the install key (config.db settings). */
export function useInstallKey(k: InstallKey): void {
  shared = createTokenizer(k);
}

/** The process tokenizer (state, report); a bundle makes its own to collect its legend. */
export function processTokenizer(): Tokenizer {
  return shared;
}

export function hostToken(host: string): string {
  return shared.token('host', host);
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
