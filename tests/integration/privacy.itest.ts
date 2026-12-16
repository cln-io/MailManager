/**
 * Privacy on the real stack: a workload that exercises successes AND failures (wrong password, missing folder,
 * over-cap message, message_changed, a rule run) logs no subject, address, folder name, host, user name or
 * password of the seeded data (CONTRIBUTING.md "Never log …"). The same scan runs over the WHOLE integration run in
 * global-teardown.mjs; this suite makes it a counted test with its own planted values.
 */
import { afterAll, beforeAll, expect, it } from '@jest/globals';
import fs from 'node:fs';
import { describeIt, env } from './env.js';
import { build, sized } from './helpers/mail.js';
import { append, resetUser, withRaw } from './helpers/raw.js';
import { ADMIN, alice, IT_MAX_BYTES, startIt, type ItStack } from './helpers/stack.js';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { allLogText, clearLogs } from '../helpers/logs.js';

const SECRET_SUBJECT = 'Privacy canary subject Zebra-4471';
const SECRET_FROM = 'Canary Person <canary.person@privacy.example.test>';
const SECRET_FOLDER = 'Canary.Folder-7Q';

let s: ItStack;
let wrong: ItStack;

describeIt('privacy: no seeded data in log lines', () => {
  beforeAll(async () => {
    await resetUser(alice());
    clearLogs();
    s = await startIt([{ id: 'acct', user: alice() }]);
    wrong = await startIt([{ id: 'acct-wrong', user: alice(), password: 'it-throwaway-wrong-canary-pw' }]);
  });
  afterAll(async () => { await s?.close(); await wrong?.close(); });

  it('a mixed workload of successes and failures logs ids, counts and codes only', async () => {
    await withRaw(alice(), c => c.mailboxCreate(SECRET_FOLDER));
    const b = build({ subject: SECRET_SUBJECT, from: SECRET_FROM, attachments: [{ filename: 'canary-file.pdf', content: 'x' }] });
    const r = await withRaw(alice(), c => append(c, SECRET_FOLDER, b.raw));
    const big = await withRaw(alice(), c => append(c, SECRET_FOLDER, sized(IT_MAX_BYTES + 10_000).raw));
    const id = encodeMessageId({ folder: SECRET_FOLDER, uidvalidity: r.uidvalidity, uid: r.uid });
    const bigId = encodeMessageId({ folder: SECRET_FOLDER, uidvalidity: big.uidvalidity, uid: big.uid });

    await s.deps.mail.testAccount(ADMIN, 'acct');
    await s.deps.mail.listFolders(ADMIN, 'acct', { counts: true });
    await s.deps.mail.listMessages(ADMIN, 'acct', { folder: SECRET_FOLDER, limit: 10, subject: 'Zebra', from: 'canary.person' });
    await s.deps.mail.getMessage(ADMIN, 'acct', id, { html: true, headers: true });
    await s.deps.mail.getAttachment(ADMIN, 'acct', id, 0);
    await expect(s.deps.mail.getRaw(ADMIN, 'acct', bigId)).rejects.toMatchObject({ code: 'too_large' });
    await expect(s.deps.mail.listMessages(ADMIN, 'acct', { folder: `${SECRET_FOLDER}.Missing`, limit: 5 })).rejects.toMatchObject({ code: 'folder_not_found' });
    await expect(s.deps.mail.move(ADMIN, 'acct', id, `${SECRET_FOLDER}.Missing`)).rejects.toMatchObject({ code: 'folder_not_found' });
    await expect(s.deps.mail.move(ADMIN, 'acct', id, 'INBOX', '<other@privacy.example.test>')).rejects.toMatchObject({ code: 'message_changed' });
    await s.deps.mail.createFolder(ADMIN, 'acct', `${SECRET_FOLDER}.Made`);
    await s.deps.mail.copy(ADMIN, 'acct', id, `${SECRET_FOLDER}.Made`);
    expect((await wrong.deps.mail.testAccount(ADMIN, 'acct-wrong')).code).toBe('mailbox_auth_failed');
    await expect(wrong.deps.mail.listFolders(ADMIN, 'acct-wrong', { counts: false })).rejects.toMatchObject({ code: 'mailbox_auth_failed' });

    const text = allLogText();
    expect(text.length).toBeGreaterThan(0);
    const forbidden = [
      SECRET_SUBJECT, 'Zebra', 'canary.person', 'privacy.example.test', 'Canary Person', SECRET_FOLDER, 'Canary.Folder',
      'canary-file.pdf', 'it-throwaway-wrong-canary-pw', env().host, ...env().users.flatMap(u => [u.user, u.password]),
    ];
    for (const f of forbidden) expect({ term: f, found: text.toLowerCase().includes(f.toLowerCase()) }).toEqual({ term: f, found: false });
    // What IS logged: the account id and codes.
    expect(text).toContain('"account":"acct"');
    expect(text).toContain('mailbox_auth_failed');
    // The whole-run scan reads this file at the end (global-teardown.mjs).
    if (process.env.MM_IT_LOG_FILE) expect(fs.existsSync(process.env.MM_IT_LOG_FILE)).toBe(true);
  });
});
