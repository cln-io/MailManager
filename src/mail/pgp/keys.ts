/**
 * Private keys for decryption (SCOPE §17 item 2). The key material comes from MailConfig.pgp.resolveKeys(accountId)
 * — the account's OWN keys only, every file re-read at that call — and never leaves src/mail/pgp: not returned,
 * not stored, not logged (not even its key ids or fingerprint in a log line).
 *
 * Caching: a PARSED, still passphrase-LOCKED key may be kept for KEY_CACHE_TTL_MS, keyed by the SHA-256 of its armored
 * text (a rotated file has another digest, so it is parsed afresh). An unlocked key is never cached: every operation
 * unlocks its own clone (openpgp.decryptKey clones) and wipes it (clearPrivateParams) when it ends. A key without a
 * passphrase is unlocked as parsed, so it is never cached either. Cost: one key unlock per decryption (measured in
 * docs/PGP.md: a few ms for curve25519, more for RSA 3072).
 */
import crypto from 'node:crypto';
import type { PgpKeyMaterial } from '../../types.js';
import type { OpenPgpModule } from './lib.js';
import type { PrivateKey } from 'openpgp';

const KEY_CACHE_TTL_MS = 60_000;
const KEY_CACHE_MAX = 64;

const cache = new Map<string, { key: PrivateKey; at: number }>();

export interface LoadedKey {
  /** Position in the account's list (0-based). */
  index: number;
  /** Parsed key; LOCKED unless `unprotected`. */
  key: PrivateKey;
  passphrase: string | null;
  /** The key was not passphrase-protected (parsed = unlocked; wipe after use, never cached). */
  unprotected: boolean;
  /** Ids of the primary key and every subkey, lower-case hex. */
  ids: string[];
}

export type KeyLoad = { ok: true; key: LoadedKey } | { ok: false; index: number; reason: 'unreadable' };

function digest(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Wipes an unlocked key's secret parameters (openpgp's own wipe; not in its type declarations). */
export function wipeKey(key: PrivateKey | null | undefined): void {
  if (!key) return;
  try { (key as unknown as { clearPrivateParams?: () => void }).clearPrivateParams?.(); } catch { /* already wiped */ }
}

/** Parses the configured keys of one account (cache for locked keys). Never throws. */
export async function loadKeys(lib: OpenPgpModule, material: readonly PgpKeyMaterial[], now = Date.now()): Promise<KeyLoad[]> {
  const out: KeyLoad[] = [];
  for (const [index, m] of material.entries()) {
    if (m.status !== 'found') { out.push({ ok: false, index, reason: 'unreadable' }); continue; }
    const d = digest(m.privateKey);
    let key: PrivateKey;
    const hit = cache.get(d);
    if (hit && now - hit.at < KEY_CACHE_TTL_MS) key = hit.key;
    else {
      if (hit) cache.delete(d);
      try {
        key = await lib.readPrivateKey({ armoredKey: m.privateKey });
      } catch {
        out.push({ ok: false, index, reason: 'unreadable' });
        continue;
      }
      if (!key.isDecrypted()) {
        if (cache.size >= KEY_CACHE_MAX) cache.delete(cache.keys().next().value as string);
        cache.set(d, { key, at: now });
      }
    }
    const unprotected = key.isDecrypted();
    out.push({ ok: true, key: { index, key, passphrase: m.passphrase, unprotected, ids: key.getKeys().map(k => k.getKeyID().toHex().toLowerCase()) } });
  }
  return out;
}

/**
 * An unlocked clone of the key for ONE operation; the caller wipes it (wipeKey) in a finally. null = cannot unlock
 * (wrong or missing passphrase). An unprotected key is returned as parsed (it was parsed for this operation).
 */
export async function unlockForOneOperation(lib: OpenPgpModule, k: LoadedKey): Promise<PrivateKey | null> {
  if (k.unprotected) return k.key;
  if (k.passphrase === null) return null;
  try {
    return await lib.decryptKey({ privateKey: k.key, passphrase: k.passphrase });
  } catch {
    return null;
  }
}

/** Wipes the keys of a load that were unlocked as parsed (no passphrase); call when the operation ends. */
export function wipeLoads(loads: readonly KeyLoad[]): void {
  for (const l of loads) if (l.ok && l.key.unprotected) wipeKey(l.key.key);
}

/** Test hook: forget every cached (locked) key. */
export function clearKeyCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------- inspection (admin route, diagnose)

export type KeyProblem = 'unreadable' | 'bad_passphrase' | 'expired' | 'no_encryption_subkey';

export interface KeyReport {
  index: number;
  fingerprint: string | null;
  key_ids: string[];
  algorithm: string | null;
  created_at: string | null;
  /** null = never expires (or unknown). */
  expires_at: string | null;
  usable: boolean;
  reason: KeyProblem | null;
}

/** What each configured key is (public facts only) and whether it can decrypt now. Never returns secret material. */
export async function inspectKeys(lib: OpenPgpModule, material: readonly PgpKeyMaterial[], now = new Date()): Promise<KeyReport[]> {
  const loads = await loadKeys(lib, material, now.getTime());
  const out: KeyReport[] = [];
  for (const l of loads) {
    if (!l.ok) {
      out.push({ index: l.index, fingerprint: null, key_ids: [], algorithm: null, created_at: null, expires_at: null, usable: false, reason: 'unreadable' });
      continue;
    }
    const k = l.key;
    const info = k.key.getAlgorithmInfo() as { algorithm: string; bits?: number; curve?: string };
    let expires: Date | number | null;
    try { expires = await k.key.getExpirationTime(); } catch { expires = null; }
    const report: KeyReport = {
      index: k.index,
      fingerprint: k.key.getFingerprint().toLowerCase(),
      key_ids: k.ids,
      algorithm: [info.algorithm, info.bits ? String(info.bits) : info.curve].filter(Boolean).join(' '),
      created_at: k.key.getCreationTime().toISOString(),
      expires_at: expires instanceof Date ? expires.toISOString() : null,
      usable: false,
      reason: null,
    };
    let unlocked: PrivateKey | null = null;
    try {
      if (expires instanceof Date && expires.getTime() <= now.getTime()) report.reason = 'expired';
      else {
        try { await k.key.getEncryptionKey(undefined, now); } catch { report.reason = 'no_encryption_subkey'; }
      }
      if (!report.reason) {
        unlocked = await unlockForOneOperation(lib, k);
        if (!unlocked) report.reason = 'bad_passphrase';
      }
      report.usable = report.reason === null;
    } finally {
      wipeKey(unlocked);
      if (k.unprotected) wipeKey(k.key);
    }
    out.push(report);
  }
  return out;
}
