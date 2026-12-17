/**
 * The Subject header of a raw message, changed in place (docs/SCOPE.md §4 "Subject prefix").
 *
 * `prefixSubject` works on the BYTES of the header block and touches the first Subject field only: every other
 * header and the whole body come back byte for byte. A folded Subject keeps its folds, RFC 2047 encoded words are
 * left as written (the prefix goes in front of them), and a message without a Subject gets one as the last header.
 * A Subject that already starts with the prefix (decoded) is left alone, so the change is safe to repeat.
 *
 * No mail library: the header is read with plain byte scans, linear in the header size.
 */

const LF = 0x0a;
const CR = 0x0d;
const SP = 0x20;
const TAB = 0x09;
const COLON = 0x3a;

/** A line longer than this (characters, without the line break) is folded after the prefix (RFC 5322 "SHOULD"). */
const SOFT_LINE_CHARS = 78;

interface Field {
  /** Offset of the field's first byte. */
  start: number;
  /** Offset just after the field's last line break (or the end of the buffer). */
  end: number;
  /** Offset just after the colon. */
  valueStart: number;
  /** Offset of the last line's line break (= `end` when the field runs to the end of the buffer). */
  valueEnd: number;
}

interface HeaderScan {
  /** Offset where the header block stops: the first byte of the empty line, or the end of the buffer. */
  headerEnd: number;
  /** The first Subject field, when there is one. */
  subject: Field | null;
  /** The line break this message uses (taken from its first header line). */
  eol: '\r\n' | '\n';
}

function isWsp(b: number | undefined): boolean {
  return b === SP || b === TAB;
}

/** Offset just after the line that starts at `from` (its line break included), and where the line's text stops. */
function lineAt(raw: Buffer, from: number): { next: number; textEnd: number } {
  const lf = raw.indexOf(LF, from);
  if (lf === -1) return { next: raw.length, textEnd: raw.length };
  return { next: lf + 1, textEnd: lf > from && raw[lf - 1] === CR ? lf - 1 : lf };
}

function scanHeaders(raw: Buffer): HeaderScan {
  let eol: '\r\n' | '\n' | null = null;
  let subject: Field | null = null;
  let pos = 0;
  while (pos < raw.length) {
    const first = lineAt(raw, pos);
    if (eol === null && first.next > first.textEnd) eol = first.next - first.textEnd === 2 ? '\r\n' : '\n';
    // The empty line that ends the header block.
    if (first.textEnd === pos) return { headerEnd: pos, subject, eol: eol ?? '\r\n' };
    // One field: its first line plus every continuation line (starts with a space or a tab).
    let end = first.next;
    let valueEnd = first.textEnd;
    while (end < raw.length && isWsp(raw[end])) {
      const cont = lineAt(raw, end);
      end = cont.next;
      valueEnd = cont.textEnd;
    }
    if (subject === null && !isWsp(raw[pos])) {
      const colon = raw.indexOf(COLON, pos);
      if (colon !== -1 && colon < first.textEnd) {
        const name = raw.toString('latin1', pos, colon).trimEnd().toLowerCase();
        if (name === 'subject') subject = { start: pos, end, valueStart: colon + 1, valueEnd };
      }
    }
    pos = end;
  }
  return { headerEnd: raw.length, subject, eol: eol ?? '\r\n' };
}

function decodeBytes(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset.toLowerCase()).decode(bytes);
  } catch {
    // An unknown charset label: read as UTF-8 (never throws without `fatal`).
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function decodeQ(text: string): Buffer {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x5f) out.push(SP);
    else if (c === 0x3d && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) { out.push(parseInt(text.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(c & 0xff);
  }
  return Buffer.from(out);
}

const ENCODED_WORD = /=\?([^?\s]{1,60})\?([bBqQ])\?([^?\s]*)\?=/g;

/**
 * A header value as a reader sees it: unfolded, RFC 2047 encoded words decoded (white space between two encoded
 * words dropped), the rest read as UTF-8. `value` is the raw bytes as a latin1 string.
 */
export function decodeHeaderValue(value: string): string {
  const unfolded = value.replace(/\r?\n(?=[ \t])/g, '');
  let out = '';
  let last = 0;
  let afterWord = false;
  ENCODED_WORD.lastIndex = 0;
  for (let m = ENCODED_WORD.exec(unfolded); m !== null; m = ENCODED_WORD.exec(unfolded)) {
    const between = unfolded.slice(last, m.index);
    if (!(afterWord && /^[ \t]*$/.test(between))) out += Buffer.from(between, 'latin1').toString('utf8');
    const charset = m[1].split('*')[0];
    const bytes = m[2].toLowerCase() === 'b' ? Buffer.from(m[3], 'base64') : decodeQ(m[3]);
    out += decodeBytes(bytes, charset);
    last = m.index + m[0].length;
    afterWord = true;
  }
  out += Buffer.from(unfolded.slice(last), 'latin1').toString('utf8');
  return out;
}

/** The decoded Subject of a raw message, or null when it has none. */
export function readSubject(raw: Buffer): string | null {
  const { subject } = scanHeaders(raw);
  if (!subject) return null;
  return decodeHeaderValue(raw.toString('latin1', subject.valueStart, subject.valueEnd)).trim();
}

function isAscii(s: string): boolean {
  return /^[\x20-\x7e]*$/.test(s);
}

/** The prefix as header bytes: as written when ASCII, else one RFC 2047 encoded word (UTF-8, base64). */
function prefixToken(prefix: string, beforeEncodedWord: boolean): string {
  if (isAscii(prefix)) return prefix;
  // White space between two encoded words is dropped by readers, so the separating space goes inside this one.
  return `=?UTF-8?B?${Buffer.from(beforeEncodedWord ? `${prefix} ` : prefix, 'utf8').toString('base64')}?=`;
}

export interface SubjectPrefixOutcome {
  /** The message bytes after the change (the same Buffer when nothing changed). */
  raw: Buffer;
  /** false: the Subject already started with the prefix. */
  changed: boolean;
}

/**
 * Puts `prefix` and one space in front of the message's Subject. `prefix` must have passed `checkSubjectPrefix`
 * (src/mail/validate.ts): this function does not validate it.
 */
export function prefixSubject(raw: Buffer, prefix: string): SubjectPrefixOutcome {
  const scan = scanHeaders(raw);
  const { subject, eol } = scan;
  if (!subject) {
    const head = raw.subarray(0, scan.headerEnd);
    // A header block whose last line has no line break (a message that is headers only) gets one first.
    const needsBreak = head.length > 0 && head[head.length - 1] !== LF;
    const line = Buffer.from(`${needsBreak ? eol : ''}Subject: ${prefixToken(prefix, false)}${eol}`, 'latin1');
    return { raw: Buffer.concat([head, line, raw.subarray(scan.headerEnd)]), changed: true };
  }
  const value = raw.toString('latin1', subject.valueStart, subject.valueEnd);
  if (decodeHeaderValue(value).trimStart().startsWith(prefix)) return { raw, changed: false };

  const name = raw.toString('latin1', subject.start, subject.valueStart);
  // The value without the white space after the colon; its own folds stay.
  const rest = value.replace(/^[ \t]+/, '');
  const token = prefixToken(prefix, rest.startsWith('=?'));
  let field: string;
  if (rest.trim() === '') {
    field = `${name} ${token}`;
  } else if (/^\r?\n/.test(rest)) {
    // The value started on a continuation line: that fold is the separator.
    field = `${name} ${token}${rest}`;
  } else {
    const firstLine = rest.split(/\r?\n/, 1)[0];
    const joined = `${name} ${token} ${firstLine}`;
    field = joined.length <= SOFT_LINE_CHARS ? `${name} ${token} ${rest}` : `${name} ${token}${eol} ${rest}`;
  }
  const tail = raw.subarray(subject.valueEnd);
  return { raw: Buffer.concat([raw.subarray(0, subject.start), Buffer.from(field, 'latin1'), tail]), changed: true };
}
