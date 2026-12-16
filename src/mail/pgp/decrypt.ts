/**
 * Decrypting one OpenPGP blob with an account's keys (SCOPE §17 items 6–7).
 *
 * Bounds (the ciphertext is attacker-written and already capped by MAILMANAGER_MAX_MESSAGE_BYTES):
 *  - the PLAINTEXT is capped by MAILMANAGER_PGP_MAX_DECRYPTED_BYTES WHILE decompressing: the library's
 *    `maxDecompressedMessageSize` counts the decompressed stream chunk by chunk and throws before the whole output
 *    is buffered (a compression bomb stops at the cap), and the literal data is checked against what is left of
 *    the call's budget → too_large;
 *  - wall clock: the caller's Deadline (MAILMANAGER_IMAP_OP_TIMEOUT_MS and the request's AbortSignal) → timeout.
 *
 * Policy: the library's secure defaults stay (no allowInsecure* / allowUnauthenticated* option). Passphrase-only
 * (SKESK) messages are refused (no `passwords` are ever passed). Signatures are reported as present, never
 * verified. Errors are fixed-text MailErrors; the library's error text is kept as `cause` only, never returned or
 * logged (it can quote user ids).
 */
import { MailError } from '../../types.js';
import type { Deadline } from '../pool.js';
import type { OpenPgpModule } from './lib.js';
import { type KeyLoad, unlockForOneOperation, wipeKey } from './keys.js';
import { ARMOR_BEGIN_MESSAGE, WILDCARD_KEY_ID } from './packets.js';

export const NO_KEY_MESSAGE = 'No configured PGP key of this account matches the message (MAILMANAGER_PGP_KEYS).';
export const FAILED_MESSAGE = 'The message could not be decrypted with the configured key (wrong passphrase, wrong key or damaged message).';
export const TOO_LARGE_MESSAGE = 'The decrypted content is larger than MAILMANAGER_PGP_MAX_DECRYPTED_BYTES.';

/** The plaintext budget of one call, shared by every part it decrypts. */
export class PlaintextBudget {
  constructor(public remaining: number) {}
  take(n: number): void {
    if (n > this.remaining) throw new MailError('too_large', TOO_LARGE_MESSAGE);
    this.remaining -= n;
  }
}

export interface DecryptedBlob {
  data: Buffer;
  /** The decrypted message carried a signature (not verified). */
  signed: boolean;
}

/** Keys of the list that could open a message to these recipient ids (a wildcard recipient: every key). */
export function matchingKeys(loads: readonly KeyLoad[], keyIds: readonly string[]): Array<Extract<KeyLoad, { ok: true }>['key']> {
  const anyKey = keyIds.includes(WILDCARD_KEY_ID);
  return loads.flatMap(l => (l.ok && (anyKey || l.key.ids.some(id => keyIds.includes(id))) ? [l.key] : []));
}

function isDecompressionCap(e: unknown): boolean {
  // Classification only: the library's text is matched here, never returned or logged.
  for (let cur: unknown = e, depth = 0; cur && depth < 5; depth++) {
    const m = (cur as { message?: unknown }).message;
    if (typeof m === 'string' && m.includes('Maximum decompressed message size exceeded')) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Decrypts one blob (armored or binary) with the first matching key that works. The keys are unlocked for this
 * call only and wiped after. Throws no_pgp_key (no key matches), decryption_failed, too_large, timeout.
 */
export async function decryptBlob(
  lib: OpenPgpModule, ciphertext: Buffer, keyIds: readonly string[], loads: readonly KeyLoad[], budget: PlaintextBudget, d: Deadline,
): Promise<DecryptedBlob> {
  const candidates = matchingKeys(loads, keyIds);
  if (!candidates.length) throw new MailError('no_pgp_key', NO_KEY_MESSAGE);
  const config = { maxDecompressedMessageSize: Math.max(1, budget.remaining) };
  const armored = ciphertext.subarray(0, 4096).toString('latin1').includes(ARMOR_BEGIN_MESSAGE);
  const read = (): ReturnType<OpenPgpModule['readMessage']> => (armored
    ? lib.readMessage({ armoredMessage: ciphertext.toString('latin1'), config })
    : lib.readMessage({ binaryMessage: new Uint8Array(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength), config }));
  let lastCause: unknown = null;
  for (const k of candidates) {
    d.throwIfFired();
    const unlocked = await d.race(unlockForOneOperation(lib, k));
    if (!unlocked) { lastCause = new Error('key could not be unlocked'); continue; }
    try {
      // a fresh parse per attempt: a failed attempt leaves no state behind for the next key
      const message = await d.race(read());
      const result = await d.race(lib.decrypt({ message, decryptionKeys: unlocked, format: 'binary', config }));
      // signatures are never verified (no public-key store): their verification promises would reject — observe them
      const sigs = Array.isArray(result.signatures) ? result.signatures : [];
      for (const s of sigs) (s as { verified?: Promise<unknown> }).verified?.catch(() => undefined);
      const data = Buffer.from(result.data as Uint8Array);
      budget.take(data.length);
      return { data, signed: sigs.length > 0 };
    } catch (e) {
      if (e instanceof MailError) throw e;
      if (isDecompressionCap(e)) throw new MailError('too_large', TOO_LARGE_MESSAGE, { cause: e });
      lastCause = e;
    } finally {
      // an unlocked clone is wiped now; a key without passphrase is wiped by the caller when the call ends (wipeLoads)
      if (!k.unprotected) wipeKey(unlocked);
    }
  }
  throw new MailError('decryption_failed', FAILED_MESSAGE, { cause: lastCause });
}
