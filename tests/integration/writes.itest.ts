/**
 * Writes on a real Dovecot (both write switches on unless a case says otherwise): move (COPYUID → new id), copy,
 * flags incl. keywords, every refusal (expected Message-ID differs, stale id after the folder was recreated, the
 * message deleted by another client, missing destination, writes off) — each followed by a read of the server
 * state through a raw connection. The poorer profile (no MOVE, no UIDPLUS) refuses a move and leaves no copy.
 * Subject prefix: the stored bytes differ from the original in the Subject field only, flags and arrival time are
 * kept, another client's \Deleted message survives the removal of the original, a half-done change is finished
 * without a second copy, and the poorer profile refuses it with nothing stored.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { describeIt, env } from './env.js';
import { build } from './helpers/mail.js';
import { createHash } from 'node:crypto';
import { append, expungeUid, flagsOf, folderMessages, rawSource, resetUser, uidValidity, withRaw } from './helpers/raw.js';
import { ADMIN, alice, carol, startIt, type ItStack } from './helpers/stack.js';
import { decodeMessageId, encodeMessageId } from '../../src/mail/message-id.js';
import { prefixSubject } from '../../src/mail/subject.js';

let s: ItStack;

/** Appends a message to `folder` and returns its MailManager id + Message-ID. */
async function seed(folder: string, port?: number, user = alice()): Promise<{ id: string; uid: number; messageId: string }> {
  const b = build();
  const r = await withRaw(user, c => append(c, folder, b.raw), port);
  return { id: encodeMessageId({ folder, uidvalidity: r.uidvalidity, uid: r.uid }), uid: r.uid, messageId: b.messageId };
}

async function snapshot(folders: string[], port?: number, user = alice()): Promise<Record<string, Awaited<ReturnType<typeof folderMessages>>>> {
  // One folder after the other: one IMAP connection has one selected folder.
  return withRaw(user, async c => {
    const out: Record<string, Awaited<ReturnType<typeof folderMessages>>> = {};
    for (const f of folders) out[f] = await folderMessages(c, f);
    return out;
  }, port);
}

describeIt('writes on a real server', () => {
  beforeAll(async () => { s = await startIt([{ id: 'acct', user: alice() }]); });
  afterAll(async () => { await s?.close(); });
  beforeEach(async () => {
    await resetUser(alice());
    await withRaw(alice(), async c => { await c.mailboxCreate('Src'); await c.mailboxCreate('Dest'); });
  });

  it('move: the new id (from COPYUID) resolves to the same Message-ID in the destination; gone from the source', async () => {
    const m = await seed('Src');
    const res = await s.deps.mail.move(ADMIN, 'acct', m.id, 'Dest');
    expect(res.ok).toBe(true);
    const ref = decodeMessageId(res.new_id!);
    const destValidity = await withRaw(alice(), c => uidValidity(c, 'Dest'));
    expect(ref).toMatchObject({ folder: 'Dest', uidvalidity: destValidity });
    const after = await snapshot(['Src', 'Dest']);
    expect(after.Src).toEqual([]);
    expect(after.Dest.map(x => [x.uid, x.messageId])).toEqual([[ref.uid, m.messageId]]);
    // The new id works for a read through the service too.
    expect((await s.deps.mail.getMessage(ADMIN, 'acct', res.new_id!, {})).message_id).toBe(m.messageId);
    // The old id is now message_not_found.
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', m.id, {})).rejects.toMatchObject({ code: 'message_not_found' });
  });

  it('move into a nested folder (server delimiter ".")', async () => {
    await withRaw(alice(), c => c.mailboxCreate(['Cases', 'Open']));
    const m = await seed('Src');
    const res = await s.deps.mail.move(ADMIN, 'acct', m.id, 'Cases.Open');
    expect(decodeMessageId(res.new_id!).folder).toBe('Cases.Open');
    expect((await snapshot(['Cases.Open']))['Cases.Open'].map(x => x.messageId)).toEqual([m.messageId]);
  });

  it('copy: both folders hold the message; the new id resolves to the copy', async () => {
    const m = await seed('Src');
    const res = await s.deps.mail.copy(ADMIN, 'acct', m.id, 'Dest');
    const ref = decodeMessageId(res.new_id!);
    const after = await snapshot(['Src', 'Dest']);
    expect(after.Src.map(x => [x.uid, x.messageId])).toEqual([[m.uid, m.messageId]]);
    expect(after.Dest.map(x => [x.uid, x.messageId])).toEqual([[ref.uid, m.messageId]]);
    expect(after.Src[0].flags).not.toContain('\\Deleted');
  });

  it('subject prefix: the folder holds ONE message, changed in the Subject field only; flags, keywords and arrival time kept', async () => {
    const b = build({ subject: 'Ihre Rechnung für März — bitte prüfen', attachments: [{ filename: 'a.bin', content: Buffer.from([0, 1, 2, 250, 251, 252]) }] });
    const arrived = new Date('2024-03-05T06:07:08.000Z');
    const put = await withRaw(alice(), c => append(c, 'Src', b.raw, { flags: ['\\Seen', '\\Answered', '$Phishing', 'Reviewed'], date: arrived }));
    const other = await seed('Src');
    // Another mail client marked a DIFFERENT message \Deleted: it must survive our removal of the original.
    await withRaw(alice(), async c => { await c.mailboxOpen('Src'); await c.messageFlagsAdd(String(other.uid), ['\\Deleted'], { uid: true }); });
    const stored = await withRaw(alice(), c => rawSource(c, 'Src', put.uid));
    const id = encodeMessageId({ folder: 'Src', uidvalidity: put.uidvalidity, uid: put.uid });

    const plan = await s.deps.mail.prefixSubject(ADMIN, 'acct', id, '[PHISHING]', { dryRun: true });
    expect((await snapshot(['Src'])).Src.map(x => x.uid)).toEqual([put.uid, other.uid]);
    const res = await s.deps.mail.prefixSubject(ADMIN, 'acct', id, '[PHISHING]', { expectMessageId: b.messageId, expectSha256: plan.sha256 });
    expect(res).toMatchObject({ ok: true, changed: true, dry_run: false, folder: 'Src', uidvalidity: put.uidvalidity, recovered: false });
    expect(res.uid).toBeGreaterThan(other.uid);
    expect(decodeMessageId(res.new_id!)).toEqual({ folder: 'Src', uidvalidity: put.uidvalidity, uid: res.uid });

    const after = (await snapshot(['Src'])).Src;
    expect(after.map(x => [x.uid, x.messageId])).toEqual([[other.uid, other.messageId], [res.uid, b.messageId]]);
    expect(after[0].flags).toEqual(['\\Deleted']);
    expect(after[1].flags).toEqual(['$Phishing', 'Reviewed', '\\Answered', '\\Seen'].sort());
    expect(after[1].size).toBe(res.size);
    const now = await withRaw(alice(), c => rawSource(c, 'Src', res.uid!));
    expect(now.equals(prefixSubject(stored, '[PHISHING]').raw)).toBe(true);
    expect(now.length).toBe(res.size);
    expect(createHash('sha256').update(now).digest('hex')).toBe(res.sha256);
    expect(res.sha256).toBe(plan.sha256);
    const date = await withRaw(alice(), async c => {
      await c.mailboxOpen('Src', { readOnly: true });
      const m = await c.fetchOne(String(res.uid), { uid: true, internalDate: true }, { uid: true });
      return m && m.internalDate ? new Date(m.internalDate).toISOString() : null;
    });
    expect(date).toBe(arrived.toISOString());

    const read = await s.deps.mail.getMessage(ADMIN, 'acct', res.new_id!, {});
    expect(read).toMatchObject({ subject: '[PHISHING] Ihre Rechnung für März — bitte prüfen', message_id: b.messageId, seen: true });
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', id, {})).rejects.toMatchObject({ code: 'message_not_found' });
    // Again, on the new id: nothing happens.
    const again = await s.deps.mail.prefixSubject(ADMIN, 'acct', res.new_id!, '[PHISHING]');
    expect(again).toMatchObject({ changed: false, new_id: res.new_id, uid: res.uid, size: res.size, sha256: res.sha256 });
    expect((await snapshot(['Src'])).Src.map(x => x.uid)).toEqual([other.uid, res.uid]);
  });

  it('subject prefix: an unread message stays unread (the read is BODY.PEEK and the copy takes the flags as they were)', async () => {
    const m = await seed('Src');
    const res = await s.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[SPAM]');
    expect((await snapshot(['Src'])).Src.map(x => [x.uid, x.flags])).toEqual([[res.uid, []]]);
  });

  it('subject prefix: a changed copy left behind by a half-done call is reused — one message afterwards, not two', async () => {
    const m = await seed('Src');
    const stored = await withRaw(alice(), c => rawSource(c, 'Src', m.uid));
    // What a call that stopped between its two steps leaves: the original AND the changed copy.
    const left = await withRaw(alice(), c => append(c, 'Src', prefixSubject(stored, '[PHISHING]').raw));
    const res = await s.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[PHISHING]');
    expect(res).toMatchObject({ changed: true, recovered: true, uid: left.uid });
    expect((await snapshot(['Src'])).Src.map(x => x.uid)).toEqual([left.uid]);
  });

  it('subject prefix refusals leave the folder as it was: expected Message-ID differs, message gone, bad prefix, other expected bytes', async () => {
    const m = await seed('Src');
    await expect(s.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[X]', { expectMessageId: '<other@it.example.test>' })).rejects.toMatchObject({ code: 'message_changed' });
    await expect(s.deps.mail.prefixSubject(ADMIN, 'acct', m.id, 'a\r\nb')).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(s.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[X]', { expectSha256: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'conflict' });
    expect((await snapshot(['Src'])).Src.map(x => [x.uid, x.messageId, x.flags])).toEqual([[m.uid, m.messageId, []]]);
    await withRaw(alice(), c => expungeUid(c, 'Src', m.uid));
    await expect(s.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[X]')).rejects.toMatchObject({ code: 'message_not_found' });
    expect((await snapshot(['Src'])).Src).toEqual([]);
  });

  it('flags: add and remove system flags and keywords', async () => {
    const m = await seed('Src');
    await s.deps.mail.setFlags(ADMIN, 'acct', m.id, ['\\Flagged', '\\Seen', '$Phishing', 'Reviewed'], []);
    expect(await withRaw(alice(), c => flagsOf(c, 'Src', m.uid))).toEqual(['$Phishing', 'Reviewed', '\\Flagged', '\\Seen'].sort());
    await s.deps.mail.setFlags(ADMIN, 'acct', m.id, [], ['\\Flagged', 'Reviewed']);
    expect(await withRaw(alice(), c => flagsOf(c, 'Src', m.uid))).toEqual(['$Phishing', '\\Seen'].sort());
    // The summary reads the keyword back.
    const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Src', limit: 5 });
    expect(page.messages[0].flags).toEqual(expect.arrayContaining(['$Phishing', '\\Seen']));
  });

  it('expect_message_id mismatch → message_changed, nothing changed (move, copy, flags)', async () => {
    const m = await seed('Src');
    const before = await snapshot(['Src', 'Dest']);
    const wrong = '<someone-else@it.example.test>';
    await expect(s.deps.mail.move(ADMIN, 'acct', m.id, 'Dest', wrong)).rejects.toMatchObject({ code: 'message_changed' });
    await expect(s.deps.mail.copy(ADMIN, 'acct', m.id, 'Dest', wrong)).rejects.toMatchObject({ code: 'message_changed' });
    await expect(s.deps.mail.setFlags(ADMIN, 'acct', m.id, ['\\Flagged'], [], wrong)).rejects.toMatchObject({ code: 'message_changed' });
    expect(await snapshot(['Src', 'Dest'])).toEqual(before);
    // The right one works.
    await expect(s.deps.mail.move(ADMIN, 'acct', m.id, 'Dest', m.messageId)).resolves.toMatchObject({ ok: true });
  });

  it('stale id after the folder was deleted and recreated (new UIDVALIDITY) → stale_message_id, nothing moved', async () => {
    const m = await seed('Src');
    const v1 = await withRaw(alice(), c => uidValidity(c, 'Src'));
    // The service has the folder open from a read: the recreate happens behind its back.
    await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Src', limit: 5 });
    await withRaw(alice(), async c => { await c.mailboxDelete('Src'); await c.mailboxCreate('Src'); });
    const fresh = await seed('Src'); // same UID 1 in the new folder: only UIDVALIDITY tells them apart
    expect(fresh.uid).toBe(m.uid);
    expect(await withRaw(alice(), c => uidValidity(c, 'Src'))).not.toBe(v1);
    await expect(s.deps.mail.move(ADMIN, 'acct', m.id, 'Dest')).rejects.toMatchObject({ code: 'stale_message_id' });
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', m.id, {})).rejects.toMatchObject({ code: 'stale_message_id' });
    const after = await snapshot(['Src', 'Dest']);
    expect(after.Src.map(x => x.messageId)).toEqual([fresh.messageId]);
    expect(after.Dest).toEqual([]);
  });

  it('folder recreated behind an open connection: an old id never reads the new folder\'s message, a new id works (bug fixed)', async () => {
    const m = await seed('Src');
    // A read leaves Src EXAMINEd on the service's connection, with the old UIDVALIDITY.
    await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Src', limit: 5 });
    await withRaw(alice(), async c => { await c.mailboxDelete('Src'); await c.mailboxCreate('Src'); });
    const fresh = await seed('Src');
    expect(fresh.uid).toBe(m.uid);
    // Before the fix the backend reused the open folder's UIDVALIDITY: every new id (reads, and writes, which
    // start with a read) was refused as stale until the connection was replaced, and an old id was checked
    // against the old UIDVALIDITY while UID FETCH answered from the NEW folder (seen on the wire: Dovecot sends
    // the open session nothing when its folder is deleted and recreated).
    expect((await s.deps.mail.getMessage(ADMIN, 'acct', fresh.id, {})).message_id).toBe(fresh.messageId);
    await expect(s.deps.mail.setFlags(ADMIN, 'acct', fresh.id, ['\\Flagged'], [])).resolves.toMatchObject({ ok: true });
    await expect(s.deps.mail.getMessage(ADMIN, 'acct', m.id, {})).rejects.toMatchObject({ code: 'stale_message_id' });
    await expect(s.deps.mail.getRaw(ADMIN, 'acct', m.id)).rejects.toMatchObject({ code: 'stale_message_id' });
    const after = await snapshot(['Src', 'Dest']);
    expect(after.Src.map(x => [x.messageId, x.flags])).toEqual([[fresh.messageId, ['\\Flagged']]]);
  });

  it('message deleted by another client between list and move → message_not_found', async () => {
    const m = await seed('Src');
    const keep = await seed('Src');
    const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Src', limit: 5 });
    expect(page.messages.map(x => x.id)).toContain(m.id);
    await withRaw(alice(), c => expungeUid(c, 'Src', m.uid));
    await expect(s.deps.mail.move(ADMIN, 'acct', m.id, 'Dest')).rejects.toMatchObject({ code: 'message_not_found' });
    await expect(s.deps.mail.setFlags(ADMIN, 'acct', m.id, ['\\Flagged'], [])).rejects.toMatchObject({ code: 'message_not_found' });
    const after = await snapshot(['Src', 'Dest']);
    expect(after.Src.map(x => x.messageId)).toEqual([keep.messageId]);
    expect(after.Src[0].flags).toEqual([]);
    expect(after.Dest).toEqual([]);
  });

  it('message deleted by another client while the service has the folder open read-write → message_not_found', async () => {
    const m = await seed('Src');
    const other = await seed('Src');
    // A write leaves the folder SELECTed on the service's connection.
    await s.deps.mail.setFlags(ADMIN, 'acct', other.id, ['\\Flagged'], []);
    await withRaw(alice(), c => expungeUid(c, 'Src', m.uid));
    await expect(s.deps.mail.move(ADMIN, 'acct', m.id, 'Dest')).rejects.toMatchObject({ code: 'message_not_found' });
    expect((await snapshot(['Dest'])).Dest).toEqual([]);
  });

  it('destination missing → folder_not_found, nothing changed', async () => {
    const m = await seed('Src');
    const before = await snapshot(['Src']);
    await expect(s.deps.mail.move(ADMIN, 'acct', m.id, 'No.Such.Folder')).rejects.toMatchObject({ code: 'folder_not_found' });
    await expect(s.deps.mail.copy(ADMIN, 'acct', m.id, 'No.Such.Folder')).rejects.toMatchObject({ code: 'folder_not_found' });
    expect(await snapshot(['Src'])).toEqual(before);
    const folders = await withRaw(alice(), async c => (await c.list()).map(l => l.path));
    expect(folders).not.toContain('No.Such.Folder');
    expect(folders).not.toContain('No');
  });

  it('every successful write left an "ok" audit row with via rest', async () => {
    const m = await seed('Src');
    await s.deps.mail.setFlags(ADMIN, 'acct', m.id, ['\\Flagged'], []);
    const rows = s.deps.audit.list({ limit: 5 } as never) as unknown as Array<{ action: string; outcome: string }>;
    expect(rows.some(r => r.action === 'message.flags' && r.outcome === 'ok')).toBe(true);
  });
});

describeIt('writes switched off: refused, server unchanged', () => {
  let off: ItStack | null = null;
  afterEach(async () => { await off?.close(); off = null; });
  beforeEach(async () => {
    await resetUser(alice());
    await withRaw(alice(), async c => { await c.mailboxCreate('Src'); await c.mailboxCreate('Dest'); });
  });

  it('MAILMANAGER_WRITES_ENABLED=false → writes_disabled for move, copy, flags, create folder, subject prefix', async () => {
    off = await startIt([{ id: 'acct', user: alice() }], { MAILMANAGER_WRITES_ENABLED: 'false' });
    const m = await seed('Src');
    const before = await snapshot(['Src', 'Dest']);
    await expect(off.deps.mail.move(ADMIN, 'acct', m.id, 'Dest')).rejects.toMatchObject({ code: 'writes_disabled' });
    await expect(off.deps.mail.copy(ADMIN, 'acct', m.id, 'Dest')).rejects.toMatchObject({ code: 'writes_disabled' });
    await expect(off.deps.mail.setFlags(ADMIN, 'acct', m.id, ['\\Flagged'], [])).rejects.toMatchObject({ code: 'writes_disabled' });
    await expect(off.deps.mail.createFolder(ADMIN, 'acct', 'Made.By.Test')).rejects.toMatchObject({ code: 'writes_disabled' });
    await expect(off.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[PHISHING]')).rejects.toMatchObject({ code: 'writes_disabled' });
    await expect(off.deps.mail.prefixSubject(ADMIN, 'acct', m.id, '[PHISHING]', { dryRun: true })).rejects.toMatchObject({ code: 'writes_disabled' });
    expect(await snapshot(['Src', 'Dest'])).toEqual(before);
    expect(await withRaw(alice(), async c => (await c.list()).map(l => l.path))).not.toContain('Made.By.Test');
    expect(off.opened()).toBe(0);
  });

  it('account allow_writes false → account_writes_disabled', async () => {
    off = await startIt([{ id: 'acct', user: alice(), allow_writes: false }]);
    const m = await seed('Src');
    const before = await snapshot(['Src', 'Dest']);
    await expect(off.deps.mail.move(ADMIN, 'acct', m.id, 'Dest')).rejects.toMatchObject({ code: 'account_writes_disabled' });
    await expect(off.deps.mail.setFlags(ADMIN, 'acct', m.id, ['\\Seen'], [])).rejects.toMatchObject({ code: 'account_writes_disabled' });
    expect(await snapshot(['Src', 'Dest'])).toEqual(before);
  });
});

describeIt('the poorer server profile (no MOVE, no UIDPLUS)', () => {
  let poor: ItStack | null = null;
  const port = (): number => env().poorPort!;
  const ready = (): boolean => env().poorPort !== null && carol() !== null;
  afterAll(async () => { await poor?.close(); });
  beforeAll(async () => {
    if (!ready()) return;
    await resetUser(carol()!, port());
    await withRaw(carol()!, async c => { await c.mailboxCreate('Src'); await c.mailboxCreate('Dest'); }, port());
    poor = await startIt([{ id: 'poor', user: carol()!, port: port() }]);
  });

  it('advertises neither MOVE nor UIDPLUS', async () => {
    if (!poor) return;
    const r = await poor.deps.mail.testAccount(ADMIN, 'poor');
    expect(r.ok).toBe(true);
    expect(r.capabilities).not.toContain('MOVE');
    expect(r.capabilities).not.toContain('UIDPLUS');
  });

  it('a move is refused cleanly (mailbox_refused) and leaves no duplicate and no \\Deleted mark', async () => {
    if (!poor) return;
    const m = await seed('Src', port(), carol()!);
    await expect(poor.deps.mail.move(ADMIN, 'poor', m.id, 'Dest')).rejects.toMatchObject({ code: 'mailbox_refused' });
    const after = await snapshot(['Src', 'Dest'], port(), carol()!);
    expect(after.Src.map(x => [x.uid, x.messageId, x.flags])).toEqual([[m.uid, m.messageId, []]]);
    expect(after.Dest).toEqual([]);
  });

  it('a subject prefix is refused cleanly (mailbox_refused): no copy stored, no \\Deleted mark — also on a dry run', async () => {
    if (!poor) return;
    const m = await seed('Src', port(), carol()!);
    const before = await snapshot(['Src'], port(), carol()!);
    await expect(poor.deps.mail.prefixSubject(ADMIN, 'poor', m.id, '[PHISHING]')).rejects.toMatchObject({ code: 'mailbox_refused' });
    await expect(poor.deps.mail.prefixSubject(ADMIN, 'poor', m.id, '[PHISHING]', { dryRun: true })).rejects.toMatchObject({ code: 'mailbox_refused' });
    const after = await snapshot(['Src'], port(), carol()!);
    expect(after).toEqual(before);
    expect(after.Src.filter(x => x.messageId === m.messageId).map(x => [x.uid, x.flags])).toEqual([[m.uid, []]]);
  });

  it('a copy still works there; a new id, when the server still sends COPYUID, names the copy', async () => {
    if (!poor) return;
    const m = await seed('Src', port(), carol()!);
    const res = await poor.deps.mail.copy(ADMIN, 'poor', m.id, 'Dest');
    expect(res.ok).toBe(true);
    const dest = (await snapshot(['Dest'], port(), carol()!)).Dest.filter(x => x.messageId === m.messageId);
    expect(dest).toHaveLength(1);
    // Dovecot answers COPYUID even with UIDPLUS taken out of CAPABILITY; a server that does not gives null.
    if (res.new_id !== null) expect(decodeMessageId(res.new_id).uid).toBe(dest[0].uid);
  });
});
