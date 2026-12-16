/**
 * PGP test material, generated AT TEST TIME with the library (no private key is ever committed, not even a test one:
 * tests/pgp/source-scan.test.ts fails on an armored private key anywhere in the repository).
 *
 *   const k = await testKey('ecc');                       // curve25519, passphrase-protected
 *   const input = await pgpMimeInput(innerMime, [k]);     // a FakeMessageInput carrying RFC 3156 ciphertext
 *   h.fake.addMessage('soc', 'INBOX', input);
 *   env MAILMANAGER_PGP_KEYS = pgpKeysEnv({ soc: k });
 *
 * Identities are test identities only (`Shared Mailbox <shared@pgp.example.test>`).
 */
import * as openpgp from 'openpgp';
import type { PgpConfig, PgpKeyMaterial } from '../../src/types.js';
import type { FakeMessageInput } from './fake-mail.js';
import { pgpMimeEnvelope } from './pgp-envelope.js';

export { ENVELOPE, innerMime, pgpMimeEnvelope, pgpMimeWithOutsidePart, signedMime } from './pgp-envelope.js';

export interface TestKey {
  kind: 'ecc' | 'rsa';
  /** Armored private key (locked with `passphrase` unless it is null). */
  armored: string;
  passphrase: string | null;
  publicKey: openpgp.PublicKey;
  /** Id of the encryption subkey (what a PKESK names), lower-case hex. */
  encryptionKeyId: string;
  fingerprint: string;
}

const cache = new Map<string, Promise<TestKey>>();

/** A fresh key (cached per kind + label within one test file). */
/** `expired: true` = created 10 days ago with a one-day lifetime (already expired, no waiting). */
export function testKey(kind: 'ecc' | 'rsa' = 'ecc', label = 'a', opts: { passphrase?: string | null; expiresInSec?: number; expired?: boolean } = {}): Promise<TestKey> {
  const passphrase = opts.passphrase === undefined ? `pass-${kind}-${label}-Zr7Lq2` : opts.passphrase;
  const id = `${kind}:${label}:${passphrase}:${opts.expiresInSec ?? 0}:${opts.expired === true}`;
  let p = cache.get(id);
  if (!p) {
    p = (async () => {
      const userIDs = [{ name: 'Shared Mailbox', email: `shared-${label}@pgp.example.test` }];
      const date = opts.expired ? new Date(Date.now() - 10 * 86_400_000) : new Date();
      const keyExpirationTime = opts.expired ? 86_400 : opts.expiresInSec ?? 0;
      const gen = kind === 'ecc'
        ? await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs, ...(passphrase ? { passphrase } : {}), keyExpirationTime, date, format: 'armored' })
        : await openpgp.generateKey({ type: 'rsa', rsaBits: 3072, userIDs, ...(passphrase ? { passphrase } : {}), keyExpirationTime, date, format: 'armored' });
      const publicKey = await openpgp.readKey({ armoredKey: gen.publicKey });
      const enc = await publicKey.getEncryptionKey(undefined, date);
      return { kind, armored: gen.privateKey, passphrase, publicKey, encryptionKeyId: enc.getKeyID().toHex(), fingerprint: publicKey.getFingerprint() };
    })();
    cache.set(id, p);
  }
  return p;
}

async function unlocked(k: TestKey): Promise<openpgp.PrivateKey> {
  const key = await openpgp.readPrivateKey({ armoredKey: k.armored });
  return k.passphrase ? openpgp.decryptKey({ privateKey: key, passphrase: k.passphrase }) : key;
}

/** Armored ciphertext of `data` to the given keys, in order (the PKESK order follows the key order). */
export async function encryptTo(data: string | Buffer, keys: TestKey[], opts: { signWith?: TestKey; zlib?: boolean; armor?: boolean } = {}): Promise<string | Buffer> {
  const message = typeof data === 'string' ? await openpgp.createMessage({ text: data }) : await openpgp.createMessage({ binary: new Uint8Array(data) });
  const signingKeys = opts.signWith ? [await unlocked(opts.signWith)] : undefined;
  const config = opts.zlib ? { preferredCompressionAlgorithm: openpgp.enums.compression.zlib } : undefined;
  if (opts.armor === false) {
    const bin = await openpgp.encrypt({ message, encryptionKeys: keys.map(k => k.publicKey), ...(signingKeys ? { signingKeys } : {}), ...(config ? { config } : {}), format: 'binary' });
    return Buffer.from(bin as Uint8Array);
  }
  return openpgp.encrypt({ message, encryptionKeys: keys.map(k => k.publicKey), ...(signingKeys ? { signingKeys } : {}), ...(config ? { config } : {}) }) as Promise<string>;
}

/** Passphrase-only ciphertext (SKESK, no PKESK). */
export async function encryptToPassphrase(text: string): Promise<string> {
  return openpgp.encrypt({ message: await openpgp.createMessage({ text }), passwords: ['a-passphrase'] }) as Promise<string>;
}

export async function pgpMimeInput(inner: string, keys: TestKey[], opts: { signWith?: TestKey; subject?: string } = {}): Promise<FakeMessageInput> {
  return pgpMimeEnvelope(await encryptTo(inner, keys, opts) as string, opts.subject);
}

/** MAILMANAGER_PGP_KEYS for account id → key(s). */
export function pgpKeysEnv(map: Record<string, TestKey | Array<TestKey | { private_key: string; passphrase?: string }>>): string {
  const out: Record<string, unknown> = {};
  for (const [id, v] of Object.entries(map)) {
    const list = Array.isArray(v) ? v : [v];
    out[id] = list.map(k => ('armored' in k ? { private_key: k.armored, ...(k.passphrase ? { passphrase: k.passphrase } : {}) } : k));
  }
  return JSON.stringify(out);
}

/** A PgpConfig for MailService tests (no env): account id → keys. */
export function pgpConfig(map: Record<string, TestKey[] | PgpKeyMaterial[]>, over: Partial<PgpConfig> = {}): PgpConfig {
  const material = (id: string): PgpKeyMaterial[] => (map[id] ?? []).map(k => ('armored' in k ? { status: 'found', privateKey: k.armored, passphrase: k.passphrase } : k));
  return { enabled: true, maxDecryptedBytes: 25 * 1024 * 1024, keyCount: id => (map[id] ?? []).length, resolveKeys: material, ...over };
}
