/**
 * A small, bounded reader of the LEADING packets of an OpenPGP message (RFC 9580 §4–5): enough to tell an encrypted
 * message from anything else and to list the recipient key ids of its PKESK packets — without the PGP library, so
 * detection works (and costs nothing) while PGP is off. It never decrypts and never looks past the session-key
 * packets: the first packet of another kind ends the walk.
 *
 * Input is attacker-sized: at most READ_LIMIT bytes are decoded, at most MAX_PACKETS packets read.
 */

/** Bytes of a message decoded for detection (PKESK packets are small; 64 KiB holds 100+ RSA-4096 recipients). */
export const READ_LIMIT = 64 * 1024;
const MAX_PACKETS = 200;
const TAG_PKESK = 1;
const TAG_SKESK = 3;
const TAG_MARKER = 10;
const TAG_SED = 9;
const TAG_SEIPD = 18;
const TAG_AEAD = 20;
const ENCRYPTED_DATA_TAGS = new Set([TAG_SED, TAG_SEIPD, TAG_AEAD]);

export const ARMOR_BEGIN_MESSAGE = '-----BEGIN PGP MESSAGE-----';
export const ARMOR_END_MESSAGE = '-----END PGP MESSAGE-----';
export const ARMOR_BEGIN_SIGNED = '-----BEGIN PGP SIGNED MESSAGE-----';
/** An anonymous recipient (RFC 9580 §5.1: wildcard key id). */
export const WILDCARD_KEY_ID = '0000000000000000';

export interface SessionKeyInfo {
  /** PKESK recipient key ids, lower-case hex, de-duplicated, in packet order. */
  keyIds: string[];
  /** At least one SKESK (passphrase) packet. */
  symmetric: boolean;
  /** An encrypted data packet follows the session-key packets. */
  encryptedData: boolean;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** The binary of an armored message (only its first READ_LIMIT bytes), or null when `text` holds no armored message. */
export function dearmorHead(text: string): Buffer | null {
  const begin = text.indexOf(ARMOR_BEGIN_MESSAGE);
  if (begin < 0) return null;
  // skip the rest of the BEGIN line; armor headers then end at the first empty line
  const eol = text.indexOf('\n', begin);
  if (eol < 0) return null;
  let i = eol + 1;
  const lines: string[] = [];
  let inHeaders = true;
  const maxB64 = Math.ceil(READ_LIMIT / 3) * 4;
  let b64Len = 0;
  while (i < text.length && b64Len < maxB64) {
    let nl = text.indexOf('\n', i);
    if (nl < 0) nl = text.length;
    const line = text.slice(i, nl).replace(/\r$/, '').trim();
    i = nl + 1;
    if (inHeaders) {
      if (line === '') inHeaders = false;
      else if (!line.includes(':') && /^[A-Za-z0-9+/=]+$/.test(line)) { inHeaders = false; lines.push(line); b64Len += line.length; }
      continue;
    }
    if (line.startsWith('-----') || line.startsWith('=')) break;
    if (line === '') continue;
    if (!/^[A-Za-z0-9+/=]+$/.test(line)) return null;
    lines.push(line);
    b64Len += line.length;
  }
  let b64 = lines.join('').replace(/=+$/, '');
  if (b64.length > maxB64) b64 = b64.slice(0, maxB64);
  b64 = b64.slice(0, b64.length - (b64.length % 4));
  const bin = Buffer.from(b64, 'base64');
  return bin.length ? bin : null;
}

/** Walks the leading packets of a binary OpenPGP message. null = not an OpenPGP message start. */
export function readSessionKeyPackets(bin: Uint8Array): SessionKeyInfo | null {
  const data = bin.length > READ_LIMIT ? bin.subarray(0, READ_LIMIT) : bin;
  const keyIds: string[] = [];
  let symmetric = false;
  let encryptedData = false;
  let pos = 0;
  let packets = 0;
  while (pos < data.length && packets++ < MAX_PACKETS) {
    const h = data[pos];
    if ((h & 0x80) === 0) return packets === 1 ? null : finish();
    let tag: number;
    let len: number;
    let hdr: number;
    if (h & 0x40) {
      tag = h & 0x3f;
      const o = data[pos + 1];
      if (o === undefined) break;
      if (o < 192) { len = o; hdr = 2; } else if (o < 224) {
        const o2 = data[pos + 2];
        if (o2 === undefined) break;
        len = ((o - 192) << 8) + o2 + 192; hdr = 3;
      } else if (o === 255) {
        if (pos + 6 > data.length) break;
        len = ((data[pos + 2] << 24) >>> 0) + (data[pos + 3] << 16) + (data[pos + 4] << 8) + data[pos + 5]; hdr = 6;
      } else { // partial body length: only data packets use it
        if (ENCRYPTED_DATA_TAGS.has(tag)) encryptedData = true;
        break;
      }
    } else {
      tag = (h >> 2) & 0x0f;
      const lt = h & 0x03;
      if (lt === 0) { len = data[pos + 1] ?? 0; hdr = 2; } else if (lt === 1) { len = ((data[pos + 1] ?? 0) << 8) + (data[pos + 2] ?? 0); hdr = 3; } else if (lt === 2) {
        len = (((data[pos + 1] ?? 0) << 24) >>> 0) + ((data[pos + 2] ?? 0) << 16) + ((data[pos + 3] ?? 0) << 8) + (data[pos + 4] ?? 0); hdr = 5;
      } else {
        if (ENCRYPTED_DATA_TAGS.has(tag)) encryptedData = true;
        break;
      }
    }
    if (packets === 1 && tag !== TAG_PKESK && tag !== TAG_SKESK && tag !== TAG_MARKER) return null;
    const body = data.subarray(pos + hdr, Math.min(data.length, pos + hdr + len));
    if (tag === TAG_PKESK) {
      const id = pkeskKeyId(body);
      if (id && !keyIds.includes(id)) keyIds.push(id);
    } else if (tag === TAG_SKESK) {
      symmetric = true;
    } else if (tag === TAG_MARKER) {
      // ignored by definition
    } else {
      if (ENCRYPTED_DATA_TAGS.has(tag)) encryptedData = true;
      break;
    }
    pos += hdr + len;
  }
  return finish();

  function finish(): SessionKeyInfo | null {
    if (!keyIds.length && !symmetric) return null;
    return { keyIds, symmetric, encryptedData };
  }
}

/** The recipient key id of one PKESK body (v3: 8-byte key id; v6: key version + fingerprint, or anonymous). */
function pkeskKeyId(body: Uint8Array): string | null {
  const version = body[0];
  if (version === 3) return body.length >= 9 ? hex(body.subarray(1, 9)) : null;
  if (version === 6) {
    const n = body[1];
    if (n === undefined) return null;
    if (n === 0) return WILDCARD_KEY_ID;
    const keyVersion = body[2];
    const fpr = body.subarray(3, 2 + n);
    if (keyVersion === 6 && fpr.length === 32) return hex(fpr.subarray(0, 8));
    if (keyVersion === 4 && fpr.length === 20) return hex(fpr.subarray(12, 20));
    return null;
  }
  return null;
}

/** Session-key info of a blob that is either armored or binary OpenPGP; null = neither. */
export function sessionKeyInfoOf(content: Buffer): SessionKeyInfo | null {
  const head = content.subarray(0, Math.min(content.length, READ_LIMIT * 2)).toString('latin1');
  if (head.includes(ARMOR_BEGIN_MESSAGE)) {
    const bin = dearmorHead(head);
    return bin ? readSessionKeyPackets(bin) : null;
  }
  return readSessionKeyPackets(content);
}

/** Every armored message block of a text, as [start, end) offsets (END line included); bounded by `max`. */
export function armoredBlocks(text: string, max: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let from = 0;
  while (out.length < max) {
    const start = text.indexOf(ARMOR_BEGIN_MESSAGE, from);
    if (start < 0) break;
    const endAt = text.indexOf(ARMOR_END_MESSAGE, start + ARMOR_BEGIN_MESSAGE.length);
    if (endAt < 0) break;
    const end = endAt + ARMOR_END_MESSAGE.length;
    out.push({ start, end });
    from = end;
  }
  return out;
}
