/**
 * prefixSubject (src/mail/subject.ts): only the first Subject field changes, byte for byte everything else stays;
 * folded and RFC 2047 subjects, a missing Subject, both line-break styles, idempotence; and the prefix checks.
 */
import { describe, expect, it } from '@jest/globals';
import { simpleParser } from 'mailparser';
import { decodeHeaderValue, prefixSubject, readSubject } from '../../src/mail/subject.js';
import { checkSubjectPrefix, subjectPrefixProblem } from '../../src/mail/validate.js';
import { MailError } from '../../src/types.js';

const P = '[PHISHING]';

function msg(subjectLines: string | null, eol = '\r\n', body = 'Hello\r\n=?UTF-8?B?bm90IGEgaGVhZGVy?=\r\nSubject: not a header\r\n'): Buffer {
  const head = ['Received: from a.example.test by b.example.test; Mon, 1 Jan 2024 00:00:00 +0000', 'From: A <a@example.test>'];
  if (subjectLines !== null) head.push(subjectLines);
  head.push('Message-ID: <one@example.test>', 'DKIM-Signature: v=1; a=rsa-sha256; h=from:subject;', '\tb=abc');
  return Buffer.from(`${head.join(eol)}${eol}${eol}${body}`, 'latin1');
}

/** The message with its Subject field cut out (what must be identical before and after). */
function withoutSubject(raw: Buffer): string {
  return raw.toString('latin1').replace(/^Subject:[^\n]*\n(?:[ \t][^\n]*\n)*/im, '');
}

async function parsedSubject(raw: Buffer): Promise<string | undefined> {
  return (await simpleParser(raw)).subject;
}

describe('prefixSubject', () => {
  it('a plain subject: prefix + one space, every other byte unchanged', async () => {
    const raw = msg('Subject: Your invoice');
    const out = prefixSubject(raw, P);
    expect(out.changed).toBe(true);
    expect(out.raw.toString('latin1')).toContain('\r\nSubject: [PHISHING] Your invoice\r\n');
    expect(withoutSubject(out.raw)).toBe(withoutSubject(raw));
    expect(out.raw.length).toBe(raw.length + P.length + 1);
    expect(await parsedSubject(out.raw)).toBe('[PHISHING] Your invoice');
    expect(readSubject(out.raw)).toBe('[PHISHING] Your invoice');
  });

  it('is idempotent: a second run changes nothing and returns the same bytes', () => {
    const once = prefixSubject(msg('Subject: Your invoice'), P);
    const twice = prefixSubject(once.raw, P);
    expect(twice.changed).toBe(false);
    expect(twice.raw).toBe(once.raw);
  });

  it('only a subject that STARTS with the prefix counts as done ("Re: [PHISHING] x" is prefixed again)', async () => {
    const out = prefixSubject(msg('Subject: Re: [PHISHING] x'), P);
    expect(out.changed).toBe(true);
    expect(await parsedSubject(out.raw)).toBe('[PHISHING] Re: [PHISHING] x');
    expect(prefixSubject(msg('Subject: [phishing] x'), P).changed).toBe(true);     // case-sensitive
  });

  it('a folded subject keeps its folds', async () => {
    const raw = msg('Subject: a rather long subject line that the sender folded\r\n over two\r\n\tor three lines');
    const out = prefixSubject(raw, P);
    expect(out.raw.toString('latin1')).toContain('Subject: [PHISHING] a rather long subject line that the sender folded\r\n over two\r\n\tor three lines\r\n');
    expect(withoutSubject(out.raw)).toBe(withoutSubject(raw));
    expect(await parsedSubject(out.raw)).toBe('[PHISHING] a rather long subject line that the sender folded over two or three lines');
    expect(prefixSubject(out.raw, P).changed).toBe(false);
  });

  it('a first line that would pass 78 characters is folded after the prefix', async () => {
    const long = 'x'.repeat(70);
    const out = prefixSubject(msg(`Subject: ${long}`), P);
    expect(out.raw.toString('latin1')).toContain(`Subject: [PHISHING]\r\n ${long}\r\n`);
    expect(await parsedSubject(out.raw)).toBe(`[PHISHING] ${long}`);
    expect(prefixSubject(out.raw, P).changed).toBe(false);
  });

  it('a subject that starts on a continuation line', async () => {
    const out = prefixSubject(msg('Subject:\r\n folded at once'), P);
    expect(out.raw.toString('latin1')).toContain('Subject: [PHISHING]\r\n folded at once\r\n');
    expect(await parsedSubject(out.raw)).toBe('[PHISHING] folded at once');
  });

  it('RFC 2047 encoded words stay as written; the decoded subject starts with the prefix', async () => {
    const b = `=?UTF-8?B?${Buffer.from('Ihre Rechnung für März').toString('base64')}?=`;
    const q = '=?ISO-8859-1?Q?Gr=FC=DFe_aus?= =?ISO-8859-1?Q?_K=F6ln?=';
    for (const [encoded, text] of [[b, 'Ihre Rechnung für März'], [q, 'Grüße aus Köln']] as const) {
      const raw = msg(`Subject: ${encoded}`);
      const out = prefixSubject(raw, P);
      expect(out.raw.toString('latin1')).toContain(`Subject: [PHISHING] ${encoded}\r\n`);
      expect(await parsedSubject(out.raw)).toBe(`[PHISHING] ${text}`);
      expect(readSubject(out.raw)).toBe(`[PHISHING] ${text}`);
      expect(prefixSubject(out.raw, P).changed).toBe(false);
    }
  });

  it('an already prefixed subject is recognised when the prefix itself is encoded or folded', () => {
    const encoded = `=?UTF-8?Q?=5BPHISHING=5D_caf=C3=A9?=`;
    expect(prefixSubject(msg(`Subject: ${encoded}`), P).changed).toBe(false);
    expect(prefixSubject(msg('Subject:\r\n [PHISHING]\r\n rest'), P).changed).toBe(false);
  });

  it('a prefix outside ASCII travels as one encoded word, in front of plain text and of an encoded word', async () => {
    const prefix = '[HAMEÇONNAGE]';
    const plain = prefixSubject(msg('Subject: Votre facture'), prefix);
    expect(await parsedSubject(plain.raw)).toBe('[HAMEÇONNAGE] Votre facture');
    expect(plain.raw.toString('latin1')).toMatch(/Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= Votre facture\r\n/);
    expect(prefixSubject(plain.raw, prefix).changed).toBe(false);
    const word = `=?UTF-8?B?${Buffer.from('déjà vu').toString('base64')}?=`;
    const enc = prefixSubject(msg(`Subject: ${word}`), prefix);
    expect(await parsedSubject(enc.raw)).toBe('[HAMEÇONNAGE] déjà vu');
    expect(prefixSubject(enc.raw, prefix).changed).toBe(false);
  });

  it('raw 8-bit bytes in a subject survive untouched', () => {
    const raw = Buffer.concat([Buffer.from('From: a@example.test\r\nSubject: caf'), Buffer.from([0xc3, 0xa9]), Buffer.from('\r\n\r\nbody')]);
    const out = prefixSubject(raw, P);
    expect(out.raw.equals(Buffer.concat([Buffer.from('From: a@example.test\r\nSubject: [PHISHING] caf'), Buffer.from([0xc3, 0xa9]), Buffer.from('\r\n\r\nbody')]))).toBe(true);
    expect(readSubject(out.raw)).toBe('[PHISHING] café');
  });

  it('no Subject: one is added as the last header; an empty Subject gets the prefix alone', async () => {
    const raw = msg(null);
    const out = prefixSubject(raw, P);
    expect(out.changed).toBe(true);
    expect(out.raw.toString('latin1')).toContain('\tb=abc\r\nSubject: [PHISHING]\r\n\r\nHello');
    expect(withoutSubject(out.raw)).toBe(raw.toString('latin1'));
    expect(await parsedSubject(out.raw)).toBe('[PHISHING]');
    expect(prefixSubject(out.raw, P).changed).toBe(false);
    const empty = prefixSubject(msg('Subject:'), P);
    expect(empty.raw.toString('latin1')).toContain('\r\nSubject: [PHISHING]\r\nMessage-ID');
    const blank = prefixSubject(msg('Subject:   '), P);
    expect(blank.raw.toString('latin1')).toContain('\r\nSubject: [PHISHING]\r\nMessage-ID');
  });

  it('header-only messages, with and without a final line break', () => {
    expect(prefixSubject(Buffer.from('From: a@example.test'), P).raw.toString()).toBe('From: a@example.test\r\nSubject: [PHISHING]\r\n');
    expect(prefixSubject(Buffer.from('From: a@example.test\r\n'), P).raw.toString()).toBe('From: a@example.test\r\nSubject: [PHISHING]\r\n');
    expect(prefixSubject(Buffer.from('Subject: x'), P).raw.toString()).toBe('Subject: [PHISHING] x');
    expect(prefixSubject(Buffer.alloc(0), P).raw.toString()).toBe('Subject: [PHISHING]\r\n');
  });

  it('bare LF messages keep bare LF', () => {
    const raw = msg('Subject: ' + 'y'.repeat(75), '\n', 'body\n');
    const out = prefixSubject(raw, P);
    expect(out.raw.toString('latin1')).toContain(`\nSubject: [PHISHING]\n ${'y'.repeat(75)}\n`);
    expect(out.raw.includes('\r')).toBe(false);
  });

  it('only the FIRST Subject field changes; a "Subject:" in the body or inside another header does not count', () => {
    const raw = msg('Subject: one\r\nSubject: two\r\nX-Note: see\r\n Subject: not a field');
    const out = prefixSubject(raw, P).raw.toString('latin1');
    expect(out).toContain('Subject: [PHISHING] one\r\nSubject: two\r\nX-Note: see\r\n Subject: not a field\r\n');
    expect(out).toContain('\r\n\r\nHello\r\n=?UTF-8?B?bm90IGEgaGVhZGVy?=\r\nSubject: not a header\r\n');
    const inBody = Buffer.from('From: a@example.test\r\n\r\nSubject: body line\r\n');
    expect(prefixSubject(inBody, P).raw.toString()).toBe('From: a@example.test\r\nSubject: [PHISHING]\r\n\r\nSubject: body line\r\n');
  });

  it('the header name keeps its spelling', () => {
    expect(prefixSubject(Buffer.from('SUBJECT:hello\r\n\r\n'), P).raw.toString()).toBe('SUBJECT: [PHISHING] hello\r\n\r\n');
  });

  it('a large header block is handled in linear time', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `X-H${i}: ${'v'.repeat(40)}`).join('\r\n');
    const raw = Buffer.from(`${many}\r\nSubject: last\r\n\r\nbody`);
    const out = prefixSubject(raw, P);
    expect(out.raw.length).toBe(raw.length + P.length + 1);
  });
});

describe('decodeHeaderValue', () => {
  it('drops white space between encoded words only, tolerates unknown charsets and broken words', () => {
    expect(decodeHeaderValue(' =?UTF-8?Q?a?= =?UTF-8?Q?b?= c =?UTF-8?Q?d?=')).toBe(' ab c d');
    expect(decodeHeaderValue('=?x-nope?Q?abc?=')).toBe('abc');
    expect(decodeHeaderValue('=?UTF-8?Q?broken')).toBe('=?UTF-8?Q?broken');
    expect(decodeHeaderValue('=?UTF-8*en?Q?lang?=')).toBe('lang');
  });
});

describe('checkSubjectPrefix', () => {
  it('accepts short printable prefixes', () => {
    for (const ok of ['[PHISHING]', 'SPAM:', '[EXTERNAL - check]', '⚠', '[HAMEÇONNAGE]', 'x'.repeat(40)]) expect(subjectPrefixProblem(ok)).toBeNull();
  });

  it('refuses empty, long, padded, control, line-break, invisible and encoded-word prefixes — never echoing the value', () => {
    const bad: Array<[unknown, string]> = [
      ['', 'empty'], [undefined, 'empty'], [7, 'empty'], [' [X]', 'outer_space'], ['[X] ', 'outer_space'], ['x'.repeat(41), 'too_long'],
      ['a\r\nBcc: x@example.test', 'not_printable'], ['a\nb', 'not_printable'], ['a\tb', 'not_printable'], ['a\u0000b', 'not_printable'],
      ['a\u200bb', 'not_printable'], ['a\u202eb', 'not_printable'], ['a\u2028b', 'not_printable'], ['a\ud800b', 'not_printable'],
      ['=?UTF-8?Q?x?=', 'encoded_word'], ['x?=', 'encoded_word'], ['é'.repeat(23), 'too_long'],
    ];
    for (const [value, reason] of bad) {
      expect(subjectPrefixProblem(value)).toBe(reason);
      try { checkSubjectPrefix(value); throw new Error('accepted'); } catch (e) {
        expect(e).toBeInstanceOf(MailError);
        expect((e as MailError).code).toBe('invalid_argument');
        if (typeof value === 'string' && value.length > 3) expect((e as MailError).message).not.toContain(value);
      }
    }
  });
});
