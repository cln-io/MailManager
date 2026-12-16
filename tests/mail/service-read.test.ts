import { describe, it, expect, afterEach } from '@jest/globals';
import crypto from 'node:crypto';
import { decodeMessageId, encodeMessageId } from '../../src/mail/message-id.js';
import { MailError, type ErrorCode } from '../../src/types.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { READ, rig, type Rig } from './support.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MailError); return (e as MailError).code; }
  throw new Error('expected a MailError');
}

function seed(r: Rig, n: number, folder = 'INBOX'): void {
  for (let i = 1; i <= n; i++) {
    r.fake.addMessage('soc', folder, {
      from: i % 2 ? `Alice Sender <alice${i}@sender.test>` : `bob${i}@other.test`,
      to: 'soc@corp.test',
      subject: i % 3 === 0 ? `Invoice ${i}` : `Hello ${i}`,
      text: `Body number ${i}`,
      flags: i % 4 === 0 ? ['\\Seen'] : [],
      date: new Date(Date.UTC(2026, 11, i)),
    });
  }
}

describe('MailService reads', () => {
  afterEach(() => clearLogs());

  it('lists folders, with counts on request', async () => {
    const r = rig();
    r.fake.addFolder('soc', 'Archive', { specialUse: '\\Archive' });
    seed(r, 3);
    const plain = await r.mail.listFolders(READ, 'soc', { counts: false });
    expect(plain.map(f => f.path)).toEqual(['INBOX', 'Archive']);
    expect(plain[0].messages).toBeUndefined();
    const counts = await r.mail.listFolders(READ, 'soc', { counts: true });
    expect(counts[0]).toMatchObject({ path: 'INBOX', special_use: '\\Inbox', messages: 3, unseen: 3 });
  });

  it('lists newest first with a keyset cursor, never repeating or skipping', async () => {
    const r = rig();
    seed(r, 12);
    const seen: number[] = [];
    let before: number | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 5, before_uid: before });
      seen.push(...res.messages.map(m => m.ref.uid));
      for (const m of res.messages) expect(decodeMessageId(m.id)).toEqual(m.ref);
      if (res.next_before_uid === null) break;
      before = res.next_before_uid;
    }
    expect(seen).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('clamps the limit to 1..200 and defaults the folder to INBOX', async () => {
    const r = rig();
    seed(r, 3);
    expect((await r.mail.listMessages(READ, 'soc', { limit: 0 } as never)).messages).toHaveLength(1);
    expect((await r.mail.listMessages(READ, 'soc', { limit: 10_000 } as never)).messages).toHaveLength(3);
    expect((await r.mail.listMessages(READ, 'soc', {} as never)).folder).toBe('INBOX');
  });

  it('searches by from / to / subject / text / unseen / flagged / dates / message_id', async () => {
    const r = rig();
    seed(r, 12);
    const uids = async (q: Record<string, unknown>): Promise<number[]> =>
      (await r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 50, ...q })).messages.map(m => m.ref.uid);
    expect(await uids({ subject: 'invoice' })).toEqual([12, 9, 6, 3]);
    expect(await uids({ from: 'sender.test' })).toEqual([11, 9, 7, 5, 3, 1]);
    expect(await uids({ from: 'alice sender' })).toHaveLength(6);
    expect(await uids({ to: 'soc@corp' })).toHaveLength(12);
    expect(await uids({ text: 'body number 7' })).toEqual([7]);
    expect(await uids({ unseen: true })).toEqual([11, 10, 9, 7, 6, 5, 3, 2, 1]);
    expect(await uids({ since: '2026-12-10', before: '2026-12-12' })).toEqual([11, 10]);
    expect(await uids({ subject: 'invoice', unseen: true })).toEqual([9, 6, 3]);
    const target = r.fake.messages('soc', 'INBOX')[4];
    expect(await uids({ message_id: target.message_id })).toEqual([5]);
    expect(await uids({ message_id: target.message_id!.slice(1, -1) })).toEqual([5]);
    r.fake.addMessage('soc', 'INBOX', { from: 'x@y.test', subject: 'flag me', flags: ['\\Flagged'] });
    expect(await uids({ flagged: true })).toEqual([13]);
  });

  it('refuses malformed queries with invalid_argument', async () => {
    const r = rig();
    expect(await code(r.mail.listMessages(READ, 'soc', { folder: '', limit: 5, since: 'yesterday' }))).toBe('invalid_argument');
    expect(await code(r.mail.listMessages(READ, 'soc', { folder: 'IN\u0000BOX', limit: 5 }))).toBe('invalid_argument');
    expect(await code(r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 5, before_uid: 0 }))).toBe('invalid_argument');
    expect(await code(r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 5, subject: 'x'.repeat(501) }))).toBe('invalid_argument');
    expect(await code(r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 5, from: 'a\r\nb' }))).toBe('invalid_argument');
  });

  it('a missing folder is folder_not_found', async () => {
    const r = rig();
    expect(await code(r.mail.listMessages(READ, 'soc', { folder: 'Nope', limit: 5 }))).toBe('folder_not_found');
  });

  it('gets a parsed message without changing it (no \\Seen)', async () => {
    const r = rig();
    const ref = r.fake.addMessage('soc', 'INBOX', {
      from: 'Ann <ann@sender.test>', to: ['soc@corp.test', 'Ops <ops@corp.test>'], cc: 'cc@corp.test',
      subject: 'Grüße – quarterly report', text: 'Plain body ✓', html: '<p>Html <b>body</b></p>',
      headers: { 'X-Custom': 'value-1' },
    });
    const id = encodeMessageId(ref);
    const d = await r.mail.getMessage(READ, 'soc', id, {});
    expect(d).toMatchObject({ id, subject: 'Grüße – quarterly report', text: 'Plain body ✓', text_truncated: false, seen: false });
    expect(d.from).toEqual([{ name: 'Ann', address: 'ann@sender.test' }]);
    expect(d.to).toHaveLength(2);
    expect(d.html).toBeUndefined();
    expect(d.headers).toBeUndefined();
    const full = await r.mail.getMessage(READ, 'soc', id, { html: true, headers: true });
    expect(full.html).toContain('<b>body</b>');
    expect(full.html_truncated).toBe(false);
    expect(full.headers?.['x-custom']).toEqual(['value-1']);
    expect(full.headers?.subject?.[0]).toBeDefined();
    expect(r.fake.messages('soc', 'INBOX')[0].flags).toEqual([]);
    expect(r.audit.rows).toEqual([]);
  });

  it('clips the text and says so', async () => {
    const r = rig({ mail: { textClipChars: 100 } });
    const id = encodeMessageId(r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 'long', text: 'é'.repeat(500), html: `<p>${'x'.repeat(500)}</p>` }));
    const d = await r.mail.getMessage(READ, 'soc', id, { html: true });
    expect(d.text).toHaveLength(100);
    expect(d.text_truncated).toBe(true);
    expect(d.html).toHaveLength(100);
    expect(d.html_truncated).toBe(true);
  });

  it('lists attachments with sha256 and serves their bytes (audited)', async () => {
    const r = rig();
    const pdf = crypto.randomBytes(3000);
    const ref = r.fake.addMessage('soc', 'INBOX', {
      from: 'a@x.test', subject: 'with files', text: 'see attached',
      attachments: [{ filename: 'report.pdf', content: pdf, contentType: 'application/pdf' }, { filename: 'notes.txt', content: 'hello notes', contentType: 'text/plain' }],
    });
    const id = encodeMessageId(ref);
    const d = await r.mail.getMessage(READ, 'soc', id, {});
    expect(d.has_attachments).toBe(true);
    expect(d.attachments).toEqual([
      { index: 0, filename: 'report.pdf', content_type: 'application/pdf', size: 3000, sha256: crypto.createHash('sha256').update(pdf).digest('hex'), inline: false },
      expect.objectContaining({ index: 1, filename: 'notes.txt', content_type: 'text/plain', size: 11 }),
    ]);
    const a = await r.mail.getAttachment(READ, 'soc', id, 0, undefined, { via: 'mcp' });
    expect(a.bytes.equals(pdf)).toBe(true);
    expect(a).toMatchObject({ content_type: 'application/pdf', filename: 'report.pdf', sha256: d.attachments[0].sha256 });
    expect(await code(r.mail.getAttachment(READ, 'soc', id, 5))).toBe('not_found');
    expect(await code(r.mail.getAttachment(READ, 'soc', id, -1))).toBe('invalid_argument');
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code, x.via])).toEqual([
      ['message.attachment', 'ok', null, 'mcp'],
      ['message.attachment', 'error', 'not_found', 'rest'],
    ]);
  });

  it('serves the raw bytes (audited, digest only) and enforces the size cap', async () => {
    const r = rig({ mail: { maxMessageBytes: 4096 } });
    const small = encodeMessageId(r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 'small', text: 'tiny' }));
    const big = encodeMessageId(r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 'big', text: 'x'.repeat(10_000) }));
    const raw = await r.mail.getRaw(READ, 'soc', small);
    expect(raw.content_type).toBe('message/rfc822');
    expect(raw.bytes.toString()).toContain('Subject: small');
    expect(raw.sha256).toBe(crypto.createHash('sha256').update(raw.bytes).digest('hex'));
    expect(await code(r.mail.getRaw(READ, 'soc', big))).toBe('too_large');
    expect(await code(r.mail.getMessage(READ, 'soc', big, {}))).toBe('too_large');
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([
      ['message.raw', 'ok', null],
      ['message.raw', 'error', 'too_large'],
    ]);
    expect(r.audit.rows[0].args_digest).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a changed UIDVALIDITY is stale_message_id; a vanished UID is message_not_found', async () => {
    const r = rig();
    const ref = r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' });
    const ref2 = r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 't' });
    r.fake.expunge('soc', 'INBOX', ref2.uid);
    expect(await code(r.mail.getMessage(READ, 'soc', encodeMessageId(ref2), {}))).toBe('message_not_found');
    r.fake.bumpUidValidity('soc', 'INBOX');
    expect(await code(r.mail.getMessage(READ, 'soc', encodeMessageId(ref), {}))).toBe('stale_message_id');
  });

  it('folderStatus and listSince serve the rule engine', async () => {
    const r = rig();
    seed(r, 5);
    const st = await r.mail.folderStatus(READ, 'soc', 'INBOX');
    expect(st).toMatchObject({ uidnext: 6, messages: 5 });
    const since = await r.mail.listSince(READ, 'soc', 'INBOX', 2, 2, ['Message-ID', 'X-Missing'], { via: 'rules' });
    expect(since.map(m => m.ref.uid)).toEqual([3, 4]);
    expect(since[0].headers['message-id']).toEqual([r.fake.messages('soc', 'INBOX')[2].message_id]);
    expect(since[0].headers['x-missing']).toBeUndefined();
    expect(since[0].id).toBe(encodeMessageId(since[0].ref));
    expect(await code(r.mail.listSince(READ, 'soc', 'INBOX', -1, 2, []))).toBe('invalid_argument');
    expect(await code(r.mail.listSince(READ, 'soc', 'INBOX', 0, 2, ['bad header']))).toBe('invalid_argument');
  });

  it('never logs mail text, addresses, folder names or host names', async () => {
    const r = rig();
    r.fake.addFolder('soc', 'Project Nightingale');
    const id = encodeMessageId(r.fake.addMessage('soc', 'Project Nightingale', {
      from: 'Very Secret <ceo@confidential.test>', subject: 'Merger codename Bluebird', text: 'The password is hunter2',
    }));
    await r.mail.listMessages(READ, 'soc', { folder: 'Project Nightingale', limit: 5, subject: 'Bluebird' });
    await r.mail.getMessage(READ, 'soc', id, { html: true, headers: true });
    await r.mail.getRaw(READ, 'soc', id);
    r.fake.failNext('soc', 'mailbox_refused');
    await code(r.mail.getMessage(READ, 'soc', id, {}));
    await code(r.mail.listMessages(READ, 'soc', { folder: 'Nope Folder', limit: 5 }));
    const text = allLogText();
    expect(text).toContain('"ch":"mail"');
    for (const secret of ['Nightingale', 'Bluebird', 'hunter2', 'confidential.test', 'ceo@', 'Nope Folder', 'imap.example.test', 'shared@example.test', 'secret-password']) {
      expect(text).not.toContain(secret);
    }
  });
});
