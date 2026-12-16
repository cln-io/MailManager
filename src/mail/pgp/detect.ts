/**
 * PGP detection WITHOUT decrypting and without the PGP library (SCOPE §17 item 5): from the parsed message's
 * structure and the leading packets of its ciphertext (src/mail/pgp/packets.ts).
 *
 *   mime        RFC 3156: multipart/encrypted; protocol="application/pgp-encrypted" (part 2 = ciphertext) — at the top
 *               level, or nested beside other parts (then those parts are "outside" the container: counted in
 *               outsideParts, never returned as decrypted content)
 *   inline      armored `-----BEGIN PGP MESSAGE-----` block(s) in the text body
 *   attachment  attachments named .pgp / .gpg / .asc or typed application/pgp-encrypted whose bytes start with
 *               OpenPGP session-key packets (an .asc signature or key is not "encrypted")
 *
 * `kind` is the first that applies in this order; key ids are collected from every encrypted element.
 */
import type { ParsedMail } from 'mailparser';
import { armoredBlocks, ARMOR_BEGIN_SIGNED, sessionKeyInfoOf, type SessionKeyInfo } from './packets.js';

/** Inline blocks and encrypted attachments looked at (and, with decrypt, decrypted) per message. */
export const MAX_ENCRYPTED_PARTS = 20;

const ENCRYPTED_NAME = /\.(?:pgp|gpg|asc)$/i;

export interface PgpDetection {
  encrypted: boolean;
  kind: 'mime' | 'inline' | 'attachment' | null;
  keyIds: string[];
  /** Encrypted, but only to a passphrase (SKESK, no PKESK): never decrypted here (no_pgp_key). */
  symmetricOnly: boolean;
  signed: boolean;
  /** kind mime: the ciphertext (attachment index of the encrypted part in mailparser's list). */
  mimeIndex: number | null;
  /** kind mime: the control part ("Version: 1"), when mailparser lists it. */
  controlIndex: number | null;
  /** kind mime: parts outside the multipart/encrypted container (a body counted once, each other attachment). */
  outsideParts: number;
  /** Indexes (mailparser numbering) of encrypted attachments, kind inline / attachment. */
  encryptedAttachments: number[];
  /** Number of armored blocks in the text body. */
  inlineBlocks: number;
  /** More encrypted elements than MAX_ENCRYPTED_PARTS (decrypting refuses with too_large). */
  overLimit: boolean;
}

function contentType(mail: ParsedMail): { value: string; params: Record<string, string> } {
  const ct = mail.headers?.get('content-type') as { value?: unknown; params?: unknown } | string | undefined;
  if (!ct || typeof ct === 'string') return { value: String(ct ?? '').toLowerCase(), params: {} };
  const params: Record<string, string> = {};
  if (ct.params && typeof ct.params === 'object') {
    for (const [k, v] of Object.entries(ct.params as Record<string, unknown>)) if (typeof v === 'string') params[k.toLowerCase()] = v.toLowerCase();
  }
  return { value: typeof ct.value === 'string' ? ct.value.toLowerCase() : '', params };
}

function contentOf(a: ParsedMail['attachments'][number]): Buffer {
  return Buffer.isBuffer(a.content) ? a.content : Buffer.alloc(0);
}

export function detectPgp(mail: ParsedMail): PgpDetection {
  const ct = contentType(mail);
  const keyIds: string[] = [];
  let anyAsym = false;
  let anySym = false;
  const add = (info: SessionKeyInfo | null): boolean => {
    if (!info) return false;
    for (const id of info.keyIds) if (!keyIds.includes(id)) keyIds.push(id);
    if (info.keyIds.length) anyAsym = true;
    if (info.symmetric) anySym = true;
    return true;
  };
  const attachments = Array.isArray(mail.attachments) ? mail.attachments : [];
  let signed = (ct.value === 'multipart/signed' && ct.params.protocol === 'application/pgp-signature')
    || attachments.some(a => String(a.contentType ?? '').toLowerCase() === 'application/pgp-signature');
  const text = typeof mail.text === 'string' ? mail.text : '';
  if (text.includes(ARMOR_BEGIN_SIGNED)) signed = true;

  let kind: PgpDetection['kind'] = null;
  let mimeIndex: number | null = null;
  let controlIndex: number | null = null;
  const isControl = (a: ParsedMail['attachments'][number] | undefined): boolean =>
    !!a && String(a.contentType ?? '').toLowerCase() === 'application/pgp-encrypted' && /^\s*Version:\s*1\s*$/i.test(contentOf(a).subarray(0, 64).toString('latin1'));
  if (ct.value === 'multipart/encrypted' && ct.params.protocol === 'application/pgp-encrypted') {
    let idx = attachments.findIndex(a => String(a.contentType ?? '').toLowerCase() !== 'application/pgp-encrypted');
    if (idx < 0 && attachments.length > 1) idx = 1;
    if (idx >= 0 && add(sessionKeyInfoOf(contentOf(attachments[idx])))) { kind = 'mime'; mimeIndex = idx; }
  } else {
    // a multipart/encrypted container nested beside other parts: control part, then the ciphertext
    for (let i = 0; i + 1 < attachments.length; i++) {
      if (isControl(attachments[i]) && add(sessionKeyInfoOf(contentOf(attachments[i + 1])))) { kind = 'mime'; mimeIndex = i + 1; break; }
    }
  }
  let outsideParts = 0;
  if (kind === 'mime' && mimeIndex !== null) {
    if (isControl(attachments[mimeIndex - 1])) controlIndex = mimeIndex - 1;
    const html = typeof mail.html === 'string' ? mail.html : '';
    if (text.trim() || html.trim()) outsideParts++;
    outsideParts += attachments.filter((_, i) => i !== mimeIndex && i !== controlIndex).length;
  }

  let inlineBlocks = 0;
  const encryptedAttachments: number[] = [];
  let overLimit = false;
  if (kind !== 'mime') {
    const blocks = armoredBlocks(text, MAX_ENCRYPTED_PARTS + 1);
    for (const b of blocks.slice(0, MAX_ENCRYPTED_PARTS)) if (add(sessionKeyInfoOf(Buffer.from(text.slice(b.start, b.end), 'latin1')))) inlineBlocks++;
    if (blocks.length > MAX_ENCRYPTED_PARTS) overLimit = true;
    if (inlineBlocks) kind = 'inline';
    for (const [i, a] of attachments.entries()) {
      const type = String(a.contentType ?? '').toLowerCase();
      const named = typeof a.filename === 'string' && ENCRYPTED_NAME.test(a.filename);
      if (!named && type !== 'application/pgp-encrypted') continue;
      if (encryptedAttachments.length >= MAX_ENCRYPTED_PARTS) { overLimit = true; break; }
      if (add(sessionKeyInfoOf(contentOf(a)))) encryptedAttachments.push(i);
    }
    if (!kind && encryptedAttachments.length) kind = 'attachment';
  }
  return {
    encrypted: kind !== null,
    kind,
    keyIds,
    symmetricOnly: kind !== null && anySym && !anyAsym,
    signed,
    mimeIndex,
    controlIndex,
    outsideParts,
    encryptedAttachments,
    inlineBlocks,
    overLimit,
  };
}
