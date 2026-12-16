/**
 * Parsing a raw message (mailparser) into the parts of a MessageDetail, and helpers for header blocks.
 *
 * Mail content is untrusted input: it is returned as data, clipped to the configured size (with a flag saying
 * so), never logged. Parsing happens after the byte cap was enforced on the fetch (MailService / backend).
 */
import crypto from 'node:crypto';
import { simpleParser, type Attachment, type ParsedMail } from 'mailparser';
import { MailError, type AttachmentInfo, type BinaryResult } from '../types.js';

/** At most this many header lines are returned with include=headers; values are clipped to MAX_HEADER_VALUE_CHARS. */
export const MAX_HEADER_LINES = 500;
export const MAX_HEADER_VALUE_CHARS = 4000;
/** Attachments listed per message (the rest are not listed; their count is not hidden: listing stops). */
export const MAX_ATTACHMENTS = 200;

export interface ParsedParts {
  text: string;
  text_truncated: boolean;
  html?: string;
  html_truncated?: boolean;
  headers?: Record<string, string[]>;
  attachments: AttachmentInfo[];
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
export function clip(s: string, max: number): { value: string; truncated: boolean } {
  if (s.length <= max) return { value: s, truncated: false };
  let end = Math.max(0, max);
  const code = s.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end--;
  return { value: s.slice(0, end), truncated: true };
}

/** mailparser over a raw message (or a decrypted MIME entity); a failure is `internal` with fixed text. */
export async function parseMail(raw: Buffer, html: boolean): Promise<ParsedMail> {
  try {
    return await simpleParser(raw, {
      skipImageLinks: true,
      skipTextLinks: true,
      skipTextToHtml: true,
      // Without HTML requested, the text part is still derived from HTML-only mail (mailparser's html-to-text).
      skipHtmlToText: false,
      keepCidLinks: true,
      maxHtmlLengthToParse: html ? undefined : 2_000_000,
    });
  } catch (e) {
    throw new MailError('internal', 'The message could not be parsed.', { cause: e });
  }
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function attachmentInfo(a: Attachment, index: number): AttachmentInfo {
  const content = Buffer.isBuffer(a.content) ? a.content : Buffer.alloc(0);
  return {
    index,
    filename: typeof a.filename === 'string' && a.filename.length > 0 ? a.filename : null,
    content_type: typeof a.contentType === 'string' && a.contentType ? a.contentType.toLowerCase() : 'application/octet-stream',
    size: content.length,
    sha256: sha256(content),
    inline: a.contentDisposition === 'inline' || a.related === true,
  };
}

/** Lower-case header name → values in order, from mailparser's raw header lines (unfolded, clipped, bounded). */
export function headersFromLines(lines: ReadonlyArray<{ key: string; line: string }>): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  let n = 0;
  for (const { key, line } of lines) {
    if (n++ >= MAX_HEADER_LINES) break;
    const name = String(key).toLowerCase();
    const colon = line.indexOf(':');
    const value = clip(unfold(colon >= 0 ? line.slice(colon + 1) : ''), MAX_HEADER_VALUE_CHARS).value;
    (out[name] ??= []).push(value);
  }
  return out;
}

function unfold(v: string): string {
  return v.replace(/\r?\n(?=[ \t])/g, '').trim();
}

/**
 * A raw header block (as returned for `BODY.PEEK[HEADER.FIELDS (...)]`) → lower-case name → values.
 * Values are unfolded and clipped; encoded words are left as sent.
 */
export function parseHeaderBlock(block: Buffer | string | undefined | null): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  if (!block) return out;
  const text = Buffer.isBuffer(block) ? block.toString('utf8') : block;
  const lines = text.split(/\r?\n(?![ \t])/);
  let n = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (n++ >= MAX_HEADER_LINES) break;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z0-9-]{1,64}$/.test(name)) continue;
    (out[name] ??= []).push(clip(unfold(line.slice(colon + 1)), MAX_HEADER_VALUE_CHARS).value);
  }
  return out;
}

export async function parseMessage(raw: Buffer, opts: { clipChars: number; html?: boolean; headers?: boolean }): Promise<ParsedParts> {
  return partsOf(await parseMail(raw, !!opts.html), opts);
}

/** The MessageDetail parts of an already parsed message. */
export function partsOf(mail: ParsedMail, opts: { clipChars: number; html?: boolean; headers?: boolean }): ParsedParts {
  const text = clip(typeof mail.text === 'string' ? mail.text : '', opts.clipChars);
  const parts: ParsedParts = {
    text: text.value,
    text_truncated: text.truncated,
    attachments: mail.attachments.slice(0, MAX_ATTACHMENTS).map(attachmentInfo),
  };
  if (opts.html) {
    const html = clip(typeof mail.html === 'string' ? mail.html : '', opts.clipChars);
    parts.html = html.value;
    parts.html_truncated = html.truncated;
  }
  if (opts.headers) parts.headers = headersFromLines(mail.headerLines);
  return parts;
}

/** The bytes of attachment `index` (the same numbering as MessageDetail.attachments). */
export async function extractAttachment(raw: Buffer, index: number): Promise<BinaryResult> {
  return attachmentOf(await parseMail(raw, false), index);
}

/** attachment `index` of an already parsed message (not_found when absent). */
export function attachmentOf(mail: ParsedMail, index: number): BinaryResult {
  if (index >= MAX_ATTACHMENTS) throw new MailError('not_found', 'The message has no attachment with this index.');
  const a = mail.attachments[index];
  if (!a) throw new MailError('not_found', 'The message has no attachment with this index.');
  const info = attachmentInfo(a, index);
  return { bytes: Buffer.isBuffer(a.content) ? a.content : Buffer.alloc(0), content_type: info.content_type, filename: info.filename, sha256: info.sha256 };
}

export function sha256Hex(buf: Buffer): string {
  return sha256(buf);
}
