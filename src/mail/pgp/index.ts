/**
 * PGP decryption of received mail (SCOPE §17): what MailService calls. Detection (detect.ts, packets.ts) needs no
 * library; everything that touches a key or a ciphertext loads the library through lib.ts — reached only while
 * MAILMANAGER_PGP_ENABLED is on (MailService refuses pgp_disabled before calling anything here that loads it).
 *
 * Numbering with decrypt: kind `mime` → the attachments of the decrypted MIME entity; otherwise the message's own
 * attachments, the encrypted ones replaced by their decrypted content (each marked decrypted true / false).
 *
 * The rule (SCOPE §17): never present content that did not come out of decryption as decrypted — see decryptView.
 */
import type { ParsedMail } from 'mailparser';
import { MailError, type BinaryResult, type MailConfig, type PgpBlock, type PgpInfo } from '../../types.js';
import type { Deadline } from '../pool.js';
import { attachmentInfo, attachmentOf, clip, MAX_ATTACHMENTS, parseHeaderBlock, parseMail, partsOf, sha256Hex, type ParsedParts } from '../parse.js';
import { decryptBlob, matchingKeys, NO_KEY_MESSAGE, PlaintextBudget } from './decrypt.js';
import type { PgpDetection } from './detect.js';
import { inspectKeys, loadKeys, wipeLoads, type KeyLoad, type KeyReport } from './keys.js';
import { loadPgpLibrary, type OpenPgpModule } from './lib.js';
import { armoredBlocks, sessionKeyInfoOf } from './packets.js';

export { detectPgp, type PgpDetection } from './detect.js';
export { pgpLibraryLoaded } from './lib.js';
export type { KeyReport, KeyProblem } from './keys.js';

type PgpCfg = MailConfig['pgp'];

const ENCRYPTED_EXT = /\.(?:pgp|gpg|asc)$/i;

/** The PgpInfo block of a message (can_decrypt needs the library: only computed with PGP on and keys configured). */
export async function pgpInfoOf(det: PgpDetection, cfg: PgpCfg, accountId: string): Promise<PgpInfo> {
  let canDecrypt = false;
  if (cfg.enabled && det.encrypted && !det.symmetricOnly && cfg.keyCount(accountId) > 0) {
    const lib = await loadPgpLibrary();
    const loads = await loadKeys(lib, cfg.resolveKeys(accountId));
    canDecrypt = matchingKeys(loads, det.keyIds).length > 0;
    wipeLoads(loads);
  }
  return {
    encrypted: det.encrypted,
    kind: det.kind,
    key_ids: det.keyIds,
    can_decrypt: canDecrypt,
    decrypted: false,
    coverage: 'none',
    signed: det.signed,
    signature: 'not_checked',
  };
}

export interface Prepared {
  lib: OpenPgpModule;
  loads: KeyLoad[];
  budget: PlaintextBudget;
}

/**
 * Everything checked before the crypto (and before the audit row of the decryption): passphrase-only → no_pgp_key,
 * no key of THIS account matches → no_pgp_key, too many parts → too_large. The caller wipes with done(p).
 */
export async function prepare(det: PgpDetection, cfg: PgpCfg, accountId: string): Promise<Prepared> {
  if (det.symmetricOnly) throw new MailError('no_pgp_key', 'The message is encrypted to a passphrase only; only messages encrypted to a configured key are decrypted.');
  if (det.overLimit) throw new MailError('too_large', 'The message has more encrypted parts than are decrypted in one call.');
  if (cfg.keyCount(accountId) === 0) throw new MailError('no_pgp_key', NO_KEY_MESSAGE);
  const lib = await loadPgpLibrary();
  const loads = await loadKeys(lib, cfg.resolveKeys(accountId));
  if (!matchingKeys(loads, det.keyIds).length) {
    wipeLoads(loads);
    throw new MailError('no_pgp_key', NO_KEY_MESSAGE);
  }
  return { lib, loads, budget: new PlaintextBudget(cfg.maxDecryptedBytes) };
}

export function done(p: Prepared): void {
  wipeLoads(p.loads);
}

function contentOf(mail: ParsedMail, index: number): Buffer {
  const a = mail.attachments[index];
  return a && Buffer.isBuffer(a.content) ? a.content : Buffer.alloc(0);
}

async function decryptPart(p: Prepared, ciphertext: Buffer, d: Deadline): Promise<{ data: Buffer; signed: boolean }> {
  const ids = sessionKeyInfoOf(ciphertext)?.keyIds ?? [];
  return decryptBlob(p.lib, ciphertext, ids, p.loads, p.budget, d);
}

/** A decrypted RFC 3156 payload that is itself multipart/signed: its first part (the content), and signed = true. */
export function unwrapSigned(entity: Buffer): { entity: Buffer; signed: boolean } {
  const split = entity.indexOf('\r\n\r\n') >= 0 ? entity.indexOf('\r\n\r\n') : entity.indexOf('\n\n');
  if (split < 0) return { entity, signed: false };
  const ct = parseHeaderBlock(entity.subarray(0, split))['content-type']?.[0] ?? '';
  if (!/^\s*multipart\/signed\b/i.test(ct)) return { entity, signed: false };
  const m = /boundary\s*=\s*(?:"([^"\r\n]{1,200})"|([^\s;"]{1,200}))/i.exec(ct);
  const boundary = m ? (m[1] ?? m[2]) : null;
  if (!boundary) return { entity, signed: true };
  const open = entity.indexOf(`--${boundary}`, split);
  if (open < 0) return { entity, signed: true };
  const startLine = entity.indexOf('\n', open);
  if (startLine < 0) return { entity, signed: true };
  const close = entity.indexOf(`\n--${boundary}`, startLine);
  if (close < 0) return { entity, signed: true };
  let end = close;
  if (end > 0 && entity[end - 1] === 0x0d) end--;
  return { entity: entity.subarray(startLine + 1, end), signed: true };
}

/** Between the decrypted blocks of an inline message in `text` (fixed, ours). */
export const PGP_BLOCK_SEPARATOR = '\n\n----- next decrypted PGP block -----\n\n';

/** In `cleartext_outside`, where an encrypted block stood (fixed, ours). */
export const blockMarker = (n: number): string => `[PGP block ${n}]`;

export interface DecryptedView {
  parts: ParsedParts;
  signed: boolean;
  /** The decrypt-only fields of PgpInfo for this reply. */
  info: Pick<PgpInfo, 'decrypted' | 'coverage' | 'blocks' | 'cleartext_outside' | 'cleartext_outside_truncated' | 'html_omitted' | 'unencrypted_parts_omitted'>;
}

/** A failure that leaves the other elements decryptable (anything else — too_large, timeout — ends the call). */
function perElementFailure(e: unknown): 'no_pgp_key' | 'decryption_failed' | null {
  return e instanceof MailError && (e.code === 'no_pgp_key' || e.code === 'decryption_failed') ? e.code : null;
}

function encryptedInlineBlocks(text: string, det: PgpDetection): Array<{ start: number; end: number }> {
  return armoredBlocks(text, det.inlineBlocks + 1)
    .filter(b => sessionKeyInfoOf(Buffer.from(text.slice(b.start, b.end), 'latin1')))
    .slice(0, det.inlineBlocks);
}

/**
 * The decrypt=true view (SCOPE §17 "what decrypted means"): `text` / `html` / attachments hold ONLY content that came
 * out of decryption, and nothing that did not is ever labelled decrypted.
 *   mime        the decrypted entity; parts outside the container dropped (unencrypted_parts_omitted)
 *   inline      blocks[] (each its own plaintext), text = the decrypted blocks joined by PGP_BLOCK_SEPARATOR, the
 *               body outside the blocks apart in cleartext_outside, the outer HTML omitted
 *   attachment  text '' and the body in cleartext_outside, the outer HTML omitted, every attachment listed with
 *               decrypted true / false
 * Decrypted plaintext is never searched for further PGP blocks (no recursion). A block or attachment that does not
 * open (no matching key, failure) is reported per element; when nothing opens at all, the first failure is thrown.
 */
export async function decryptView(
  p: Prepared, mail: ParsedMail, det: PgpDetection, opts: { clipChars: number; html?: boolean; headers?: boolean }, d: Deadline,
): Promise<DecryptedView> {
  if (det.kind === 'mime' && det.mimeIndex !== null) {
    const r = await decryptPart(p, contentOf(mail, det.mimeIndex), d);
    const inner = unwrapSigned(r.data);
    const innerMail = await parseMail(inner.entity, !!opts.html);
    const parts = partsOf(innerMail, { ...opts, headers: false });
    parts.attachments = parts.attachments.map(a => ({ ...a, decrypted: true }));
    if (opts.headers) parts.headers = partsOf(mail, { clipChars: opts.clipChars, headers: true }).headers;
    return {
      parts,
      signed: r.signed || inner.signed,
      info: { decrypted: true, coverage: det.outsideParts ? 'partial' : 'full', unencrypted_parts_omitted: det.outsideParts },
    };
  }

  let signed = false;
  let firstFailure: unknown = null;
  let anyDecrypted = false;
  let anyNotDecrypted = false;

  // inline blocks: each block's plaintext on its own; the text around them apart, as NOT encrypted
  const body = typeof mail.text === 'string' ? mail.text : '';
  const found = det.kind === 'inline' ? encryptedInlineBlocks(body, det) : [];
  const blocks: PgpBlock[] = [];
  for (const [i, b] of found.entries()) {
    try {
      const r = await decryptPart(p, Buffer.from(body.slice(b.start, b.end), 'latin1'), d);
      signed ||= r.signed;
      const t = clip(r.data.toString('utf8'), opts.clipChars);
      blocks.push({ index: i, decrypted: true, text: t.value, text_truncated: t.truncated });
      anyDecrypted = true;
    } catch (e) {
      const code = perElementFailure(e);
      if (!code) throw e;
      firstFailure ??= e;
      anyNotDecrypted = true;
      blocks.push({ index: i, decrypted: false, text: '', text_truncated: false, code });
    }
  }
  let outside = '';
  let at = 0;
  for (const [i, b] of found.entries()) { outside += body.slice(at, b.start) + blockMarker(i); at = b.end; }
  outside += body.slice(at);
  const outsideIsBlank = found.reduce((s, b, i) => s.replace(blockMarker(i), ''), outside).trim() === '';

  const parts = partsOf(mail, { ...opts, html: false });
  const joined = clip(blocks.filter(b => b.decrypted).map(b => b.text).join(PGP_BLOCK_SEPARATOR), opts.clipChars);
  parts.text = joined.value;
  parts.text_truncated = joined.truncated;

  const list = mail.attachments.slice(0, MAX_ATTACHMENTS);
  parts.attachments = parts.attachments.map(a => ({ ...a, decrypted: false }));
  for (const i of det.encryptedAttachments) {
    if (i >= list.length) continue;
    try {
      const r = await decryptPart(p, contentOf(mail, i), d);
      signed ||= r.signed;
      const info = attachmentInfo(list[i], i);
      parts.attachments[i] = { ...info, filename: info.filename ? info.filename.replace(ENCRYPTED_EXT, '') || null : null, content_type: 'application/octet-stream', size: r.data.length, sha256: sha256Hex(r.data), decrypted: true };
      anyDecrypted = true;
    } catch (e) {
      if (!perElementFailure(e)) throw e;
      firstFailure ??= e;
    }
  }
  if (!anyDecrypted) throw firstFailure ?? new MailError('decryption_failed', 'The message could not be decrypted.');
  if (parts.attachments.some(a => !a.decrypted)) anyNotDecrypted = true;
  const html = typeof mail.html === 'string' ? mail.html : '';
  const o = clip(outside, opts.clipChars);
  return {
    parts,
    signed,
    info: {
      decrypted: true,
      coverage: !anyNotDecrypted && outsideIsBlank && !html.trim() ? 'full' : 'partial',
      ...(det.kind === 'inline' ? { blocks } : {}),
      cleartext_outside: o.value,
      cleartext_outside_truncated: o.truncated,
      html_omitted: html.trim() !== '',
    },
  };
}

/** Attachment `index` as numbered by decryptView, decrypted. not_encrypted: that attachment is not encrypted. */
export async function decryptAttachment(p: Prepared, mail: ParsedMail, det: PgpDetection, index: number, d: Deadline): Promise<BinaryResult> {
  if (det.kind === 'mime' && det.mimeIndex !== null) {
    const r = await decryptPart(p, contentOf(mail, det.mimeIndex), d);
    return attachmentOf(await parseMail(unwrapSigned(r.data).entity, false), index);
  }
  const info = attachmentOf(mail, index); // not_found when absent
  if (!det.encryptedAttachments.includes(index)) throw new MailError('not_encrypted', 'This attachment is not PGP-encrypted.');
  const r = await decryptPart(p, contentOf(mail, index), d);
  return { bytes: r.data, content_type: 'application/octet-stream', filename: info.filename ? info.filename.replace(ENCRYPTED_EXT, '') || null : null, sha256: sha256Hex(r.data) };
}

/** Whether getDecryptedRaw has something to return (the message itself is encrypted: kind mime or inline). */
export function hasDecryptableBody(det: PgpDetection): boolean {
  return det.kind === 'mime' || det.kind === 'inline';
}

/**
 * Only decrypted bytes, never a mix: the decrypted MIME entity (mime), or the plaintext of ONE inline block (`block`,
 * required when there are several — invalid_argument without, checked by the caller before the audit row).
 */
export async function decryptRaw(p: Prepared, mail: ParsedMail, det: PgpDetection, block: number | undefined, d: Deadline): Promise<BinaryResult> {
  if (det.kind === 'mime' && det.mimeIndex !== null) {
    const r = await decryptPart(p, contentOf(mail, det.mimeIndex), d);
    return { bytes: r.data, content_type: 'message/rfc822', filename: 'decrypted.eml', sha256: sha256Hex(r.data) };
  }
  if (det.kind !== 'inline') throw new MailError('not_encrypted', 'The message body is not PGP-encrypted.');
  const text = typeof mail.text === 'string' ? mail.text : '';
  const found = encryptedInlineBlocks(text, det);
  const b = found[block ?? 0];
  if (!b) throw new MailError('not_found', 'The message has no PGP block with this index.');
  const bytes = (await decryptPart(p, Buffer.from(text.slice(b.start, b.end), 'latin1'), d)).data;
  return { bytes, content_type: 'text/plain; charset=utf-8', filename: `decrypted-block-${block ?? 0}.txt`, sha256: sha256Hex(bytes) };
}

/** getDecryptedRaw's own argument check (before the crypto and the audit row). */
export function rawBlockProblem(det: PgpDetection, block: number | undefined): string | null {
  if (det.kind !== 'inline') return block === undefined ? null : 'block applies to inline-PGP messages only';
  if (block === undefined) return det.inlineBlocks > 1 ? 'the message has several PGP blocks: name one with block' : null;
  return block >= det.inlineBlocks ? 'the message has no PGP block with this index' : null;
}

/** Per configured key of the account: public facts and whether it can decrypt (admin route, diagnose). PGP on only. */
export async function inspectAccountKeys(cfg: PgpCfg, accountId: string, now = new Date()): Promise<KeyReport[]> {
  if (cfg.keyCount(accountId) === 0) return [];
  return inspectKeys(await loadPgpLibrary(), cfg.resolveKeys(accountId), now);
}
