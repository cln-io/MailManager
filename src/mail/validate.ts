/**
 * Input checks MailService applies before any mailbox call: folder paths, flags, search terms, Message-IDs.
 * Every refusal is `invalid_argument` with fixed text (never the offending value).
 */
import { MailError } from '../types.js';

export const MAX_FOLDER_PATH_CHARS = 255;
export const MAX_SEARCH_TERM_CHARS = 500;
export const MAX_FLAGS_PER_CALL = 20;
export const MAX_HEADER_NAMES = 30;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** null = acceptable; otherwise a fixed reason (for tests and logs). */
export function folderPathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0) return 'empty';
  if (path.length > MAX_FOLDER_PATH_CHARS) return 'too_long';
  if (CONTROL.test(path)) return 'control_character';
  if (LONE_SURROGATE.test(path)) return 'invalid_unicode';
  return null;
}

export function checkFolderPath(path: unknown, what = 'folder'): string {
  if (folderPathProblem(path) !== null) {
    throw new MailError('invalid_argument', what === 'destination' ? 'The destination folder path is not valid.' : 'The folder path is not valid.');
  }
  return path as string;
}

/** The system flags a caller may set or clear. \Deleted is refused: there is no delete in v1. */
export const SETTABLE_SYSTEM_FLAGS = ['\\Seen', '\\Flagged', '\\Answered', '\\Draft'] as const;
const SYSTEM_BY_LOWER = new Map<string, string>(SETTABLE_SYSTEM_FLAGS.map(f => [f.toLowerCase(), f]));
export const KEYWORD_RE = /^[A-Za-z0-9$_.-]{1,64}$/;

/** Canonical, de-duplicated flag list; throws invalid_argument for \Deleted, unknown system flags or bad keywords. */
export function normalizeFlags(list: unknown): string[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new MailError('invalid_argument', 'Flags must be a list.');
  if (list.length > MAX_FLAGS_PER_CALL) throw new MailError('invalid_argument', 'Too many flags in one call.');
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') throw new MailError('invalid_argument', 'A flag is not valid.');
    let flag: string;
    if (raw.startsWith('\\')) {
      if (raw.toLowerCase() === '\\deleted') throw new MailError('invalid_argument', 'The \\Deleted flag cannot be set or cleared: there is no delete.');
      const sys = SYSTEM_BY_LOWER.get(raw.toLowerCase());
      if (!sys) throw new MailError('invalid_argument', 'A system flag is not one of \\Seen, \\Flagged, \\Answered, \\Draft.');
      flag = sys;
    } else {
      if (!KEYWORD_RE.test(raw)) throw new MailError('invalid_argument', 'A keyword is not valid (letters, digits, $ _ . - only, 1 to 64 characters).');
      flag = raw;
    }
    if (!out.includes(flag)) out.push(flag);
  }
  return out;
}

export const MAX_SUBJECT_PREFIX_CHARS = 40;
/** A prefix with a character outside ASCII travels as ONE RFC 2047 encoded word (75 characters at most). */
export const MAX_SUBJECT_PREFIX_ENCODED_BYTES = 44;
/** Control, format (zero-width, bidi), line / paragraph separator, surrogate, private-use and unassigned characters. */
const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}]/u;

/** null = acceptable; otherwise a fixed reason (for tests and logs). */
export function subjectPrefixProblem(prefix: unknown): string | null {
  if (typeof prefix !== 'string' || prefix.length === 0) return 'empty';
  if (prefix !== prefix.trim()) return 'outer_space';
  if (prefix.length > MAX_SUBJECT_PREFIX_CHARS) return 'too_long';
  if (NOT_PRINTABLE.test(prefix) || LONE_SURROGATE.test(prefix)) return 'not_printable';
  // A prefix must not read as (part of) an RFC 2047 encoded word.
  if (prefix.includes('=?') || prefix.includes('?=')) return 'encoded_word';
  if (/[^\u0020-\u007e]/.test(prefix) && Buffer.byteLength(prefix, 'utf8') > MAX_SUBJECT_PREFIX_ENCODED_BYTES) return 'too_long';
  return null;
}

/**
 * A Subject prefix: 1 to 40 printable characters, no line break or other control character, no space at either
 * end, not an encoded word; with a character outside ASCII at most 44 UTF-8 bytes.
 */
export function checkSubjectPrefix(prefix: unknown): string {
  if (subjectPrefixProblem(prefix) !== null) {
    throw new MailError('invalid_argument', 'The subject prefix is not valid (1 to 40 printable characters, no line break, no space at either end).');
  }
  return prefix as string;
}

/** A SHA-256 digest as 64 lower-case hex characters, or throws. undefined stays undefined. */
export function checkSha256(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new MailError('invalid_argument', `${what} is not a SHA-256 digest (64 lower-case hex characters).`);
  return value;
}

/** A free-text search term (from / to / subject / text): bounded, no control characters. undefined stays undefined. */
export function checkSearchTerm(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > MAX_SEARCH_TERM_CHARS || CONTROL.test(value) || LONE_SURROGATE.test(value)) {
    throw new MailError('invalid_argument', 'A search term is not valid.');
  }
  return value;
}

/** An ISO date (or date-time) for since / before. Returned as a Date at UTC midnight of that day. */
export function checkSearchDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}/.test(value)) {
    throw new MailError('invalid_argument', 'A search date is not a valid ISO date.');
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new MailError('invalid_argument', 'A search date is not a valid ISO date.');
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

export function checkHeaderNames(list: unknown): string[] {
  if (!Array.isArray(list)) throw new MailError('invalid_argument', 'Header names must be a list.');
  if (list.length > MAX_HEADER_NAMES) throw new MailError('invalid_argument', 'Too many header names.');
  const out: string[] = [];
  for (const h of list) {
    if (typeof h !== 'string' || !HEADER_NAME_RE.test(h)) throw new MailError('invalid_argument', 'A header name is not valid.');
    const lower = h.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

/** A positive 32-bit integer, or throws. */
export function checkUid(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    throw new MailError('invalid_argument', `The ${what} is not a valid UID.`);
  }
  return value;
}

/**
 * Canonical Message-ID for an exact comparison: trimmed, one pair of surrounding angle brackets removed.
 * null when absent or empty. Message-IDs are compared case-sensitively (RFC 5322 does not fold them).
 */
export function normalizeMessageId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let v = raw.trim();
  if (v.startsWith('<') && v.endsWith('>')) v = v.slice(1, -1).trim();
  return v.length > 0 && v.length <= 998 ? v : null;
}
