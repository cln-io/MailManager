/**
 * Reading on a real Dovecot: get (summary + parsed body), include html / headers, attachments with sha256, raw
 * bytes identical to what was appended, the text clip, the byte cap (near and over), and that NO read sets \Seen
 * (flags read back through a raw connection before and after).
 */
import { afterAll, beforeAll, expect, it } from '@jest/globals';
import crypto from 'node:crypto';
import { describeIt } from './env.js';
import { build, sized, type Built } from './helpers/mail.js';
import { append, flagsOf, rawSource, resetUser, withRaw } from './helpers/raw.js';
import { ADMIN, alice, IT_MAX_BYTES, startIt, type ItStack } from './helpers/stack.js';
import { encodeMessageId } from '../../src/mail/message-id.js';
import type { MessageRef } from '../../src/types.js';

const CLIP = 500;
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

let s: ItStack;
let uidvalidity = 0;
const seeded: Record<string, Built & { uid: number; id: string }> = {};

async function seed(name: string, b: Built, flags: string[] = []): Promise<void> {
  const r = await withRaw(alice(), c => append(c, 'Read', b.raw, { flags }));
  uidvalidity = r.uidvalidity;
  const ref: MessageRef = { folder: 'Read', uidvalidity: r.uidvalidity, uid: r.uid };
  seeded[name] = { ...b, uid: r.uid, id: encodeMessageId(ref) };
}

describeIt('reading messages on a real server', () => {
  beforeAll(async () => {
    await resetUser(alice());
    await withRaw(alice(), c => c.mailboxCreate('Read'));
    await seed('plain', build({ subject: 'Plain one', text: 'Hello from the plain message.' }));
    await seed('rich', build({
      subject: 'Bericht für Jürgen – Größe',
      from: 'Jürgen Müller <juergen@gamma.example.test>',
      text: 'See the attachments.',
      html: '<p>See the <b>attachments</b>.</p>',
      attachments: [
        { filename: 'notes.txt', contentType: 'text/plain', content: 'line one\nline two\n' },
        { filename: 'pixel.png', contentType: 'image/png', content: PNG },
      ],
    }));
    await seed('long', build({ subject: 'Long body', text: 'abcdefghij'.repeat(300) }));
    await seed('near', sized(IT_MAX_BYTES - 20_000, { subject: 'Near the cap' }));
    await seed('over', sized(IT_MAX_BYTES + 40_000, { subject: 'Over the cap' }));
    s = await startIt([{ id: 'acct', user: alice() }], { MAILMANAGER_TEXT_CLIP_CHARS: String(CLIP) });
  });
  afterAll(async () => { await s?.close(); });

  it('get: summary and parsed text of a plain message', async () => {
    const d = await s.deps.mail.getMessage(ADMIN, 'acct', seeded.plain.id, {});
    expect(d).toMatchObject({ id: seeded.plain.id, subject: 'Plain one', message_id: seeded.plain.messageId, text_truncated: false, attachments: [], has_attachments: false });
    expect(d.text).toContain('Hello from the plain message.');
    expect(d.ref).toEqual({ folder: 'Read', uidvalidity, uid: seeded.plain.uid });
    expect(d.html).toBeUndefined();
    expect(d.headers).toBeUndefined();
  });

  it('include html and headers; decoded subject / sender in the summary, header values as stored (encoded words kept)', async () => {
    const d = await s.deps.mail.getMessage(ADMIN, 'acct', seeded.rich.id, { html: true, headers: true });
    expect(d.subject).toBe('Bericht für Jürgen – Größe');
    expect(d.from).toEqual([{ name: 'Jürgen Müller', address: 'juergen@gamma.example.test' }]);
    expect(d.html).toContain('<b>attachments</b>');
    expect(d.headers!['message-id']).toEqual([seeded.rich.messageId]);
    // docs/LIVE-CHECK.md: header values are returned raw (an encoded word stays encoded).
    expect(d.headers!.subject[0]).toMatch(/^=\?UTF-8\?B\?/);
    expect(d.has_attachments).toBe(true);
  });

  it('attachments: names, types, sizes and sha256 match the bytes; getAttachment returns those bytes', async () => {
    const d = await s.deps.mail.getMessage(ADMIN, 'acct', seeded.rich.id, {});
    expect(d.attachments.map(a => [a.index, a.filename, a.content_type, a.size])).toEqual([
      [0, 'notes.txt', 'text/plain', 18],
      [1, 'pixel.png', 'image/png', PNG.length],
    ]);
    expect(d.attachments[1].sha256).toBe(sha(PNG));
    const bin = await s.deps.mail.getAttachment(ADMIN, 'acct', seeded.rich.id, 1);
    expect(Buffer.compare(bin.bytes, PNG)).toBe(0);
    expect(bin.sha256).toBe(sha(PNG));
    await expect(s.deps.mail.getAttachment(ADMIN, 'acct', seeded.rich.id, 5)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('raw: the bytes are identical to what was appended and to what the server stores', async () => {
    const r = await s.deps.mail.getRaw(ADMIN, 'acct', seeded.rich.id);
    expect(Buffer.compare(r.bytes, seeded.rich.raw)).toBe(0);
    const stored = await withRaw(alice(), c => rawSource(c, 'Read', seeded.rich.uid));
    expect(Buffer.compare(r.bytes, stored)).toBe(0);
    expect(r.sha256).toBe(sha(seeded.rich.raw));
    expect(r.content_type).toBe('message/rfc822');
  });

  it('text clip: a long body is cut at MAILMANAGER_TEXT_CLIP_CHARS and says so', async () => {
    const d = await s.deps.mail.getMessage(ADMIN, 'acct', seeded.long.id, {});
    expect(d.text.length).toBeLessThanOrEqual(CLIP);
    expect(d.text_truncated).toBe(true);
  });

  it('no read sets \\Seen: list, get (with html + headers), raw, attachment — flags unchanged on the server', async () => {
    const before = await withRaw(alice(), c => flagsOf(c, 'Read', seeded.rich.uid));
    expect(before).not.toContain('\\Seen');
    await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Read', limit: 50 });
    await s.deps.mail.getMessage(ADMIN, 'acct', seeded.rich.id, { html: true, headers: true });
    await s.deps.mail.getRaw(ADMIN, 'acct', seeded.rich.id);
    await s.deps.mail.getAttachment(ADMIN, 'acct', seeded.rich.id, 0);
    expect(await withRaw(alice(), c => flagsOf(c, 'Read', seeded.rich.uid))).toEqual(before);
  });

  it('a message just under the byte cap is read whole', async () => {
    const r = await s.deps.mail.getRaw(ADMIN, 'acct', seeded.near.id);
    expect(r.bytes.length).toBe(seeded.near.raw.length);
    expect(r.bytes.length).toBeLessThan(IT_MAX_BYTES);
    expect(r.bytes.length).toBeGreaterThan(IT_MAX_BYTES - 40_000);
  });

  it('a message over the cap → too_large, and the next call on the same account still works', async () => {
    expect(seeded.over.raw.length).toBeGreaterThan(IT_MAX_BYTES);
    const opened = s.opened();
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', seeded.over.id, {})).rejects.toMatchObject({ code: 'too_large' });
    await expect(s.deps.mail.getRaw(ADMIN, 'acct', seeded.over.id)).rejects.toMatchObject({ code: 'too_large' });
    const d = await s.deps.mail.getMessage(ADMIN, 'acct', seeded.plain.id, {});
    expect(d.subject).toBe('Plain one');
    // The announced size is checked before any byte of the body is fetched: the connection survives.
    expect(s.opened()).toBe(opened);
    // The summary of the big message still lists (only the body is capped).
    const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Read', limit: 50 });
    expect(page.messages.find(m => m.subject === 'Over the cap')!.size).toBe(seeded.over.raw.length);
  });

  it('an id from another folder number (UIDVALIDITY) is stale_message_id; a UID that is not there is message_not_found', async () => {
    const stale = encodeMessageId({ folder: 'Read', uidvalidity: uidvalidity + 1, uid: seeded.plain.uid });
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', stale, {})).rejects.toMatchObject({ code: 'stale_message_id' });
    const gone = encodeMessageId({ folder: 'Read', uidvalidity, uid: 999_999 });
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', gone, {})).rejects.toMatchObject({ code: 'message_not_found' });
  });
});
