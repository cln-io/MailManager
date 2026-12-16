/**
 * MAILMANAGER_PGP_KEYS (SCOPE §17): the private keys used to decrypt received mail, keyed by ACCOUNT ID.
 *
 *   { "<account id>": { "private_key": "<armored key or /path>", "passphrase": "<value or /path>" } }
 *   { "<account id>": [ { … }, { … } ] }          // rotation: every key is tried, in order
 *
 * readConfig validates the SHAPE only (never the keys: parsing a key needs the PGP library, which is not loaded
 * while PGP is off). A problem is named by account id and entry position, never by a value. A value starting with
 * `/` is a file, read on EVERY resolveKeys call (rotation without restart). Nothing here ever logs, returns or
 * stores key material; src/mail/pgp/ is the only consumer of resolveKeys.
 *
 * No PGP library import here (this module is loaded with the config, PGP on or off).
 */
import { readSecretFile } from './secrets.js';
import { ACCOUNT_ID_RE, type PgpKeyMaterial } from './types.js';

/** Keys per account (more is a configuration error): every one may be tried for every decryption. */
export const MAX_PGP_KEYS_PER_ACCOUNT = 10;
/** Largest inline armored key accepted in the JSON (a file is bounded at read time by the same number). */
export const MAX_PGP_KEY_CHARS = 256 * 1024;

/** Built from parts so the repository scan for committed private keys never matches this source file. */
export const ARMORED_PRIVATE_KEY_MARKER = ['-----BEGIN PGP', 'PRIVATE KEY BLOCK-----'].join(' ');

interface KeyEntry { privateKey: string; passphrase: string | null }

export type PgpKeyMap = ReadonlyMap<string, readonly KeyEntry[]>;

/** Parses the secret's JSON into account id → entries (values kept as given: armored text, a password or a /path). */
export function parsePgpKeys(raw: string, problems: string[]): Map<string, KeyEntry[]> {
  const map = new Map<string, KeyEntry[]>();
  if (!raw.trim()) return map;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    problems.push('MAILMANAGER_PGP_KEYS is not valid JSON (expected an object keyed by account id)');
    return map;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    problems.push('MAILMANAGER_PGP_KEYS must be a JSON object keyed by account id');
    return map;
  }
  Object.entries(parsed as Record<string, unknown>).forEach(([accountId, value], i) => {
    if (!ACCOUNT_ID_RE.test(accountId)) { problems.push(`MAILMANAGER_PGP_KEYS entry #${i + 1}: key is not an account id`); return; }
    const items = Array.isArray(value) ? value : [value];
    if (items.length === 0) { problems.push(`MAILMANAGER_PGP_KEYS[${accountId}]: the list is empty`); return; }
    if (items.length > MAX_PGP_KEYS_PER_ACCOUNT) { problems.push(`MAILMANAGER_PGP_KEYS[${accountId}]: more than ${MAX_PGP_KEYS_PER_ACCOUNT} keys`); return; }
    const entries: KeyEntry[] = [];
    for (const [j, item] of items.entries()) {
      const at = `MAILMANAGER_PGP_KEYS[${accountId}] key #${j + 1}`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) { problems.push(`${at} is not an object`); return; }
      const e = item as Record<string, unknown>;
      if (Object.keys(e).some(k => k !== 'private_key' && k !== 'passphrase')) { problems.push(`${at} has unknown fields (allowed: private_key, passphrase)`); return; }
      const pk = typeof e.private_key === 'string' ? e.private_key.trim() : '';
      if (!pk) { problems.push(`${at}: private_key must be a non-empty string (an armored private key, or a file path starting with /)`); return; }
      if (!pk.startsWith('/') && (!pk.includes(ARMORED_PRIVATE_KEY_MARKER) || pk.length > MAX_PGP_KEY_CHARS)) {
        problems.push(`${at}: private_key is neither an armored private key nor a file path starting with /`);
        return;
      }
      if (e.passphrase !== undefined && e.passphrase !== null && typeof e.passphrase !== 'string') { problems.push(`${at}: passphrase must be a string`); return; }
      const pass = typeof e.passphrase === 'string' && e.passphrase.length > 0 ? e.passphrase : null;
      entries.push({ privateKey: pk, passphrase: pass });
    }
    if (map.has(accountId)) { problems.push(`MAILMANAGER_PGP_KEYS[${accountId}] is listed twice`); return; }
    map.set(accountId, entries);
  });
  return map;
}

function readValue(v: string): string | null {
  if (!v.startsWith('/')) return v;
  const r = readSecretFile(v);
  if (!('value' in r)) return null;
  return r.value.length > MAX_PGP_KEY_CHARS ? null : r.value;
}

/** The account-bound resolver: only `accountId`'s own entries, every file re-read at this call. */
export function pgpKeyResolver(map: PgpKeyMap): { keyCount: (accountId: string) => number; resolveKeys: (accountId: string) => PgpKeyMaterial[] } {
  return {
    keyCount: accountId => (typeof accountId === 'string' ? map.get(accountId)?.length ?? 0 : 0),
    resolveKeys: accountId => {
      const entries = typeof accountId === 'string' ? map.get(accountId) : undefined;
      if (!entries) return [];
      return entries.map((e): PgpKeyMaterial => {
        const privateKey = readValue(e.privateKey);
        const passphrase = e.passphrase === null ? null : readValue(e.passphrase);
        if (privateKey === null || (e.passphrase !== null && passphrase === null)) return { status: 'unreadable' };
        return { status: 'found', privateKey, passphrase };
      });
    },
  };
}
