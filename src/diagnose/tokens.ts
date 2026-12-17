/**
 * Keyed tokens (docs/DIAGNOSE.md "Paste-safe tokens"): every private value a paste-safe answer has to refer to — a
 * host, a mailbox user name, a folder, an API key or caller name, a webhook URL path, a PGP key id — appears as
 * `<class>-<8 hex>`: the first 8 hex of HMAC-SHA256(install key, class + value). The same value always gives the same
 * token on this installation (across restarts, so two bundles can be compared), a token cannot be looked up against
 * a list of candidates without the key, and two installations give different tokens.
 *
 * The install key is 32 random bytes in config.db `settings` (key `diag_token_key`), drawn on first use. The legend
 * (token → value) is only ever served by GET /api/v1/diagnose/bundle/legend to an unrestricted admin; it is never part
 * of a bundle. Without a writable config.db (the offline doctor on a file it may not write) a per-run key is used and
 * the answer says the tokens are not stable.
 */
import crypto from 'node:crypto';
import type { Db } from '../db.js';

export const TOKEN_KEY_SETTING = 'diag_token_key';
export const TOKEN_CLASSES = ['host', 'acct', 'user', 'folder', 'key', 'caller', 'hook', 'pgp', 'text'] as const;
export type TokenClass = typeof TOKEN_CLASSES[number];

export interface InstallKey { key: Buffer; stable: boolean }

/** Reads the install key; draws and stores one when absent and `write` is allowed. */
export function installKey(db: Db | null, write = true): InstallKey {
  if (db) {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(TOKEN_KEY_SETTING) as { value?: string } | undefined;
      if (row?.value && /^[0-9a-f]{64}$/.test(row.value)) return { key: Buffer.from(row.value, 'hex'), stable: true };
      if (write) {
        const fresh = crypto.randomBytes(32).toString('hex');
        db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').run(TOKEN_KEY_SETTING, fresh, new Date().toISOString());
        const again = db.prepare('SELECT value FROM settings WHERE key = ?').get(TOKEN_KEY_SETTING) as { value?: string } | undefined;
        if (again?.value && /^[0-9a-f]{64}$/.test(again.value)) return { key: Buffer.from(again.value, 'hex'), stable: true };
      }
    } catch { /* fall through to a per-run key */ }
  }
  return { key: crypto.randomBytes(32), stable: false };
}

/** Normalizes a value of a class before keying (host names and user names are case-insensitive). */
function norm(cls: TokenClass, value: string): string {
  const v = String(value ?? '').trim();
  return cls === 'host' || cls === 'user' ? v.toLowerCase() : v;
}

export interface Tokenizer {
  stable: boolean;
  token(cls: TokenClass, value: string): string;
  /** token → value of every token this tokenizer produced (for the legend only). */
  legend(): Array<{ token: string; class: TokenClass; value: string }>;
}

export function createTokenizer(k: InstallKey): Tokenizer {
  const seen = new Map<string, { class: TokenClass; value: string }>();
  return {
    stable: k.stable,
    token(cls, value) {
      const v = norm(cls, value);
      const t = `${cls}-${crypto.createHmac('sha256', k.key).update(`${cls}\u0000${v}`).digest('hex').slice(0, 8)}`;
      if (!seen.has(t)) seen.set(t, { class: cls, value: v });
      return t;
    },
    legend() {
      return [...seen].map(([token, x]) => ({ token, class: x.class, value: x.value })).sort((a, b) => a.token.localeCompare(b.token));
    },
  };
}
