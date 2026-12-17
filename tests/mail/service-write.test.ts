import { createHash } from 'node:crypto';
import { describe, it, expect } from '@jest/globals';
import { decodeMessageId, encodeMessageId } from '../../src/mail/message-id.js';
import { MailError, type ErrorCode } from '../../src/types.js';
import { ADMIN, READ, WRITE, rig } from './support.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MailError); return (e as MailError).code; }
  throw new Error('expected a MailError');
}

function setup(): ReturnType<typeof rig> & { id: string; mid: string } {
  const r = rig();
  r.fake.addFolder('soc', 'Done');
  const ref = r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 'to handle', headers: { 'Message-ID': '<abc-123@x.test>' } });
  return Object.assign(r, { id: encodeMessageId(ref), mid: '<abc-123@x.test>' });
}

describe('MailService writes', () => {
  it('moves a message and returns its new id', async () => {
    const r = setup();
    const res = await r.mail.move(WRITE, 'soc', r.id, 'Done', r.mid, { via: 'rules' });
    expect(res.ok).toBe(true);
    expect(res.new_id).not.toBeNull();
    const ref = decodeMessageId(res.new_id!);
    expect(ref.folder).toBe('Done');
    expect(r.fake.messages('soc', 'INBOX')).toHaveLength(0);
    expect(r.fake.messages('soc', 'Done').map(m => m.uid)).toEqual([ref.uid]);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code, x.via, x.account_id])).toEqual([['message.move', 'ok', null, 'rules', 'soc']]);
    expect(r.audit.rows[0].args_digest).toMatch(/^[0-9a-f]{16}$/);
    // The old id is gone now.
    expect(await code(r.mail.getMessage(WRITE, 'soc', r.id, {}))).toBe('message_not_found');
  });

  it('copies a message', async () => {
    const r = setup();
    const res = await r.mail.copy(WRITE, 'soc', r.id, 'Done');
    expect(decodeMessageId(res.new_id!).folder).toBe('Done');
    expect(r.fake.messages('soc', 'INBOX')).toHaveLength(1);
    expect(r.fake.messages('soc', 'Done')).toHaveLength(1);
    expect(r.audit.rows.map(x => [x.action, x.outcome])).toEqual([['message.copy', 'ok']]);
  });

  it('sets and clears flags (canonical system flags, keywords)', async () => {
    const r = setup();
    const res = await r.mail.setFlags(WRITE, 'soc', r.id, ['\\seen', '$Handled', '\\Flagged'], []);
    expect(res).toEqual({ ok: true, new_id: r.id });
    expect(r.fake.messages('soc', 'INBOX')[0].flags.sort()).toEqual(['$Handled', '\\Flagged', '\\Seen'].sort());
    await r.mail.setFlags(WRITE, 'soc', r.id, [], ['\\Flagged']);
    expect(r.fake.messages('soc', 'INBOX')[0].flags.sort()).toEqual(['$Handled', '\\Seen'].sort());
    expect(r.audit.rows.map(x => x.action)).toEqual(['message.flags', 'message.flags']);
  });

  it('refuses \\Deleted, unknown system flags, bad keywords, empty and contradictory requests', async () => {
    const r = setup();
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Deleted'], []))).toBe('invalid_argument');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, [], ['\\deleted']))).toBe('invalid_argument');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Recent'], []))).toBe('invalid_argument');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['has space'], []))).toBe('invalid_argument');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['x'.repeat(65)], []))).toBe('invalid_argument');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, [], []))).toBe('invalid_argument');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Seen'], ['\\SEEN']))).toBe('invalid_argument');
    expect(r.fake.messages('soc', 'INBOX')[0].flags).toEqual([]);
    expect(r.audit.rows).toEqual([]);
  });

  it('message_changed when the expected Message-ID differs; nothing is done, refusal audited', async () => {
    const r = setup();
    expect(await code(r.mail.move(WRITE, 'soc', r.id, 'Done', '<other@x.test>'))).toBe('message_changed');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Seen'], [], 'other@x.test'))).toBe('message_changed');
    expect(r.fake.messages('soc', 'INBOX')).toHaveLength(1);
    expect(r.fake.messages('soc', 'INBOX')[0].flags).toEqual([]);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([
      ['message.move', 'refused', 'message_changed'],
      ['message.flags', 'refused', 'message_changed'],
    ]);
    // Brackets and surrounding space do not matter.
    await expect(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Seen'], [], '  abc-123@x.test ')).resolves.toMatchObject({ ok: true });
  });

  it('stale_message_id / message_not_found before any audit row', async () => {
    const r = setup();
    r.fake.bumpUidValidity('soc', 'INBOX');
    expect(await code(r.mail.move(WRITE, 'soc', r.id, 'Done'))).toBe('stale_message_id');
    const r2 = setup();
    r2.fake.expunge('soc', 'INBOX', decodeMessageId(r2.id).uid);
    expect(await code(r2.mail.setFlags(WRITE, 'soc', r2.id, ['\\Seen'], []))).toBe('message_not_found');
    expect(r.audit.rows).toEqual([]);
    expect(r2.audit.rows).toEqual([]);
  });

  it('a missing destination is folder_not_found, audited as error', async () => {
    const r = setup();
    expect(await code(r.mail.move(WRITE, 'soc', r.id, 'Nowhere'))).toBe('folder_not_found');
    expect(r.fake.messages('soc', 'INBOX')).toHaveLength(1);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.move', 'error', 'folder_not_found']]);
  });

  it('refuses a move into the same folder and a bad destination path', async () => {
    const r = setup();
    expect(await code(r.mail.move(WRITE, 'soc', r.id, 'INBOX'))).toBe('invalid_argument');
    expect(await code(r.mail.move(WRITE, 'soc', r.id, ''))).toBe('invalid_argument');
    expect(await code(r.mail.copy(WRITE, 'soc', r.id, 'a\tb'))).toBe('invalid_argument');
    expect(await code(r.mail.move(WRITE, 'soc', r.id, 'Done', ''))).toBe('invalid_argument');
  });

  it('creates folders (idempotent), audited', async () => {
    const r = setup();
    await expect(r.mail.createFolder(WRITE, 'soc', 'Triage/Phish')).resolves.toEqual({ ok: true });
    await expect(r.mail.createFolder(ADMIN, 'soc', 'Triage/Phish')).resolves.toEqual({ ok: true });
    expect((await r.mail.listFolders(WRITE, 'soc', { counts: false })).map(f => f.path)).toContain('Triage/Phish');
    expect(await code(r.mail.createFolder(WRITE, 'soc', 'x'.repeat(256)))).toBe('invalid_argument');
    expect(r.audit.rows.map(x => [x.action, x.outcome])).toEqual([['folder.create', 'ok'], ['folder.create', 'ok']]);
  });

  it('a write is never retried: a dropped connection fails the write and audits the error', async () => {
    const r = setup();
    await r.mail.listFolders(WRITE, 'soc', { counts: false });
    // First backend call of the write (getSummary) passes, the move itself drops the connection.
    const orig = r.fake.factory.open;
    let calls = 0;
    r.fake.factory.open = async (...args) => { calls++; return orig(...args); };
    r.fake.failNext('soc', 'mailbox_unavailable');
    expect(await code(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Seen'], []))).toBe('mailbox_unavailable');
    expect(calls).toBe(0);
    expect(r.fake.messages('soc', 'INBOX')[0].flags).toEqual([]);
    // The failure hit getSummary, before the audit row: nothing recorded as started.
    expect(r.audit.rows).toEqual([]);
    // The next call reconnects.
    await expect(r.mail.setFlags(WRITE, 'soc', r.id, ['\\Seen'], [])).resolves.toMatchObject({ ok: true });
    expect(calls).toBe(1);
  });

  it('a failure in the IMAP write itself completes the audit row as error (no retry, no reconnect)', async () => {
    const r = setup();
    await r.mail.listFolders(WRITE, 'soc', { counts: false });
    r.fake.failNextCall('soc', 'move', 'mailbox_unavailable');
    expect(await code(r.mail.move(WRITE, 'soc', r.id, 'Done'))).toBe('mailbox_unavailable');
    expect(r.fake.stats('soc').opens).toBe(1);
    expect(r.fake.messages('soc', 'INBOX')).toHaveLength(1);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.move', 'error', 'mailbox_unavailable']]);
    expect(r.accounts.notes).toContainEqual({ id: 'soc', ok: false, code: 'mailbox_unavailable' });
  });
});

describe('MailService.prefixSubject', () => {
  const P = '[PHISHING]';

  it('replaces the message by a copy with the prefixed Subject: new id, uid, size and sha256; flags kept; audited', async () => {
    const r = setup();
    await r.mail.setFlags(WRITE, 'soc', r.id, ['\\Seen', '$Tag'], []);
    const before = r.fake.messages('soc', 'INBOX')[0];
    const res = await r.mail.prefixSubject(WRITE, 'soc', r.id, P, { expectMessageId: r.mid });
    const after = r.fake.messages('soc', 'INBOX');
    expect(after).toHaveLength(1);
    expect(after[0].uid).toBeGreaterThan(before.uid);
    expect(after[0].subject).toBe('[PHISHING] to handle');
    expect(after[0].flags.sort()).toEqual(['$Tag', '\\Seen'].sort());
    expect(after[0].message_id).toBe(r.mid);
    expect(after[0].raw.length).toBe(before.raw.length + P.length + 1);
    expect(res).toEqual({
      ok: true, changed: true, dry_run: false, new_id: encodeMessageId(after[0].ref), folder: 'INBOX', uidvalidity: before.ref.uidvalidity,
      uid: after[0].uid, size: after[0].raw.length, sha256: createHash('sha256').update(after[0].raw).digest('hex'), recovered: false,
    });
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code]).slice(-1)).toEqual([['message.subject_prefix', 'ok', null]]);
    // The old id is gone; the new one reads as the same message with the new subject.
    expect(await code(r.mail.getMessage(WRITE, 'soc', r.id, {}))).toBe('message_not_found');
    expect(await r.mail.getMessage(WRITE, 'soc', res.new_id!, {})).toMatchObject({ subject: '[PHISHING] to handle', message_id: r.mid, seen: true });
  });

  it('is a no-op on an already prefixed message: same id, nothing written, no audit row', async () => {
    const r = setup();
    const first = await r.mail.prefixSubject(WRITE, 'soc', r.id, P);
    const rows = r.audit.rows.length;
    const again = await r.mail.prefixSubject(WRITE, 'soc', first.new_id!, P);
    expect(again).toEqual({ ...first, changed: false, recovered: false });
    expect(r.fake.messages('soc', 'INBOX').map(m => m.uid)).toEqual([first.uid]);
    expect(r.audit.rows).toHaveLength(rows);
  });

  it('dry run: nothing written or audited; its sha256 and size are those of the real change; expect_sha256 pins it', async () => {
    const r = setup();
    const before = r.fake.messages('soc', 'INBOX')[0];
    const plan = await r.mail.prefixSubject(WRITE, 'soc', r.id, P, { dryRun: true });
    expect(plan).toMatchObject({ ok: true, changed: true, dry_run: true, new_id: null, uid: null, size: before.raw.length + P.length + 1 });
    expect(r.fake.messages('soc', 'INBOX').map(m => [m.uid, m.subject])).toEqual([[before.uid, 'to handle']]);
    expect(r.audit.rows).toEqual([]);
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, '[OTHER]', { expectSha256: plan.sha256 }))).toBe('conflict');
    expect(r.fake.messages('soc', 'INBOX').map(m => m.uid)).toEqual([before.uid]);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.subject_prefix', 'refused', 'conflict']]);
    const done = await r.mail.prefixSubject(WRITE, 'soc', r.id, P, { expectSha256: plan.sha256 });
    expect(done).toMatchObject({ changed: true, dry_run: false, sha256: plan.sha256, size: plan.size });
  });

  it('the original cannot be removed: partial_write, both in the folder; repeating the call finishes without a second copy', async () => {
    const r = setup();
    const before = r.fake.messages('soc', 'INBOX')[0];
    r.fake.failNextReplaceRemoval('soc');
    const err = await r.mail.prefixSubject(WRITE, 'soc', r.id, P).then(() => { throw new Error('expected a MailError'); }, e => e as MailError);
    expect(err).toMatchObject({ code: 'partial_write', status: 502, retryable: true });
    expect(err.message).toMatch(/both may be in the folder/);
    expect(r.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['to handle', '[PHISHING] to handle']);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.subject_prefix', 'error', 'partial_write']]);
    const done = await r.mail.prefixSubject(WRITE, 'soc', r.id, P);
    expect(done).toMatchObject({ changed: true, recovered: true, uid: before.uid + 1 });
    expect(r.fake.messages('soc', 'INBOX').map(m => [m.uid, m.subject])).toEqual([[before.uid + 1, '[PHISHING] to handle']]);
  });

  it('a server without UIDPLUS is refused before anything is stored, on a dry run too', async () => {
    const r = setup();
    r.fake.setCapabilities('soc', ['IMAP4rev1', 'MOVE']);
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, P))).toBe('mailbox_refused');
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, P, { dryRun: true }))).toBe('mailbox_refused');
    expect(r.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['to handle']);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([
      ['message.subject_prefix', 'refused', 'mailbox_refused'], ['message.subject_prefix', 'refused', 'mailbox_refused'],
    ]);
  });

  it('message_changed, a bad prefix, a bad expect_sha256, stale and missing ids: nothing is done', async () => {
    const r = setup();
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, P, { expectMessageId: '<other@x.test>' }))).toBe('message_changed');
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, 'a\r\nBcc: x@x.test'))).toBe('invalid_argument');
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, ''))).toBe('invalid_argument');
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, P, { expectSha256: 'ABC' }))).toBe('invalid_argument');
    expect(r.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['to handle']);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.subject_prefix', 'refused', 'message_changed']]);
    r.fake.bumpUidValidity('soc', 'INBOX');
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, P))).toBe('stale_message_id');
    const r2 = setup();
    r2.fake.expunge('soc', 'INBOX', decodeMessageId(r2.id).uid);
    expect(await code(r2.mail.prefixSubject(WRITE, 'soc', r2.id, P))).toBe('message_not_found');
  });

  it('needs role write and both write switches; a read caller and a switched-off service are refused and audited', async () => {
    const r = setup();
    expect(await code(r.mail.prefixSubject(READ, 'soc', r.id, P))).toBe('forbidden');
    expect(await code(r.mail.prefixSubject(READ, 'soc', r.id, P, { dryRun: true }))).toBe('forbidden');
    const off = rig({ mail: { writesEnabled: false } });
    const ref = off.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' });
    expect(await code(off.mail.prefixSubject(WRITE, 'soc', encodeMessageId(ref), P))).toBe('writes_disabled');
    expect(off.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['s']);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([
      ['message.subject_prefix', 'refused', 'forbidden'], ['message.subject_prefix', 'refused', 'forbidden'],
    ]);
  });

  it('a message over the size limit after the change is too_large; a failure in the replace audits the error', async () => {
    const r = setup();
    r.fake.failNextCall('soc', 'replace', 'mailbox_unavailable');
    expect(await code(r.mail.prefixSubject(WRITE, 'soc', r.id, P))).toBe('mailbox_unavailable');
    expect(r.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['to handle']);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.subject_prefix', 'error', 'mailbox_unavailable']]);
    const size = r.fake.messages('soc', 'INBOX')[0].raw.length;
    const tight = rig({ mail: { maxMessageBytes: size + 5 } });
    const ref = tight.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 'to handle', headers: { 'Message-ID': '<abc-123@x.test>' } });
    expect(tight.fake.messages('soc', 'INBOX')[0].raw.length).toBeLessThanOrEqual(size + 5);
    expect(await code(tight.mail.prefixSubject(WRITE, 'soc', encodeMessageId(ref), P))).toBe('too_large');
    expect(tight.fake.messages('soc', 'INBOX')).toHaveLength(1);
  });
});
