/**
 * Folders on a real Dovecot (separator "." on purpose, special-use folders configured): list with counts,
 * special use, nesting and the server's delimiter, create, create an existing folder. Server state is read back
 * through a second raw IMAP connection.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { describeIt } from './env.js';
import { build } from './helpers/mail.js';
import { append, resetUser, status, uidValidity, withRaw } from './helpers/raw.js';
import { ADMIN, alice, startIt, type ItStack } from './helpers/stack.js';

let s: ItStack;

describeIt('folders on a real server', () => {
  beforeAll(async () => { s = await startIt([{ id: 'acct', user: alice() }]); });
  afterAll(async () => { await s?.close(); });
  beforeEach(async () => { await resetUser(alice()); });

  it('lists every folder with counts that match the server', async () => {
    await withRaw(alice(), async c => {
      await append(c, 'INBOX', build().raw);
      await append(c, 'INBOX', build().raw, { flags: ['\\Seen'] });
      await append(c, 'INBOX', build().raw);
    });
    const raw = await withRaw(alice(), c => status(c, 'INBOX'));
    const folders = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: true });
    const inbox = folders.find(f => f.path === 'INBOX')!;
    expect(inbox).toMatchObject({ messages: 3, unseen: 2, uidvalidity: Number(raw.uidValidity), uidnext: raw.uidNext, selectable: true });
    expect(folders.find(f => f.path === 'Junk')).toMatchObject({ messages: 0, unseen: 0 });
    // Without counts no counts are given.
    const bare = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: false });
    expect(bare.find(f => f.path === 'INBOX')!.messages).toBeUndefined();
  });

  it('counts and folderStatus of the folder the service has OPEN include mail another client just delivered (bug fixed)', async () => {
    await withRaw(alice(), c => append(c, 'INBOX', build().raw));
    await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'INBOX', limit: 5 }); // INBOX now open on the connection
    const before = await s.deps.mail.folderStatus(ADMIN, 'acct', 'INBOX');
    await withRaw(alice(), c => append(c, 'INBOX', build().raw));
    // Before the fix Dovecot answered STATUS from the session's stale view: messages 1, the old UIDNEXT.
    const after = await s.deps.mail.folderStatus(ADMIN, 'acct', 'INBOX');
    expect(after).toEqual({ uidvalidity: before.uidvalidity, uidnext: before.uidnext + 1, messages: before.messages + 1 });
    await withRaw(alice(), c => append(c, 'INBOX', build().raw));
    const listed = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: true });
    expect(listed.find(f => f.path === 'INBOX')).toMatchObject({ messages: before.messages + 2, uidnext: before.uidnext + 2 });
  });

  it('reports the special-use folders as the server advertises them (RFC 6154)', async () => {
    const folders = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: false });
    const use = Object.fromEntries(folders.map(f => [f.path, f.special_use]));
    expect(use).toMatchObject({ INBOX: '\\Inbox', Drafts: '\\Drafts', Sent: '\\Sent', Junk: '\\Junk', Trash: '\\Trash', Archive: '\\Archive' });
  });

  it('nested folders use the server\'s delimiter (".") in path, name and delimiter', async () => {
    await withRaw(alice(), async c => { await c.mailboxCreate(['Projects', 'Alpha']); });
    const folders = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: true });
    const child = folders.find(f => f.path === 'Projects.Alpha');
    expect(child).toMatchObject({ name: 'Alpha', delimiter: '.', selectable: true, special_use: null, messages: 0 });
    expect(folders.find(f => f.path === 'Projects')).toMatchObject({ name: 'Projects', delimiter: '.' });
  });

  it('creates a folder (nested with the server delimiter, and a non-ASCII name) that the server then has', async () => {
    await expect(s.deps.mail.createFolder(ADMIN, 'acct', 'Cases.2026')).resolves.toEqual({ ok: true });
    await expect(s.deps.mail.createFolder(ADMIN, 'acct', 'Prüfung')).resolves.toEqual({ ok: true });
    const paths = await withRaw(alice(), async c => (await c.list()).map(l => l.path));
    expect(paths).toEqual(expect.arrayContaining(['Cases', 'Cases.2026', 'Prüfung']));
    const listed = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: false });
    expect(listed.map(f => f.path)).toEqual(expect.arrayContaining(['Cases.2026', 'Prüfung']));
  });

  it('creating an existing folder is a no-op success and does not renumber it', async () => {
    await withRaw(alice(), async c => { await c.mailboxCreate('Evidence'); });
    const v1 = await withRaw(alice(), c => uidValidity(c, 'Evidence'));
    await expect(s.deps.mail.createFolder(ADMIN, 'acct', 'Evidence')).resolves.toEqual({ ok: true });
    await expect(s.deps.mail.createFolder(ADMIN, 'acct', 'INBOX')).resolves.toEqual({ ok: true });
    expect(await withRaw(alice(), c => uidValidity(c, 'Evidence'))).toBe(v1);
  });
});
