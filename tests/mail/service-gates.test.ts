import { describe, it, expect } from '@jest/globals';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { MailError, type ErrorCode } from '../../src/types.js';
import { ADMIN, READ, WRITE, makeAccount, principal, rig } from './support.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(MailError);
    return (e as MailError).code;
  }
  throw new Error('expected a MailError');
}

describe('MailService gates', () => {
  it('account_not_found before anything else', async () => {
    const r = rig();
    expect(await code(r.mail.listFolders(ADMIN, 'nope', { counts: false }))).toBe('account_not_found');
    expect(r.fake.stats('nope').opens).toBe(0);
  });

  it('forbidden when the account is not in the caller\'s allow list', async () => {
    const r = rig({ accounts: [makeAccount('soc'), makeAccount('hr')] });
    const p = principal('admin', ['hr']);
    expect(await code(r.mail.listFolders(p, 'soc', { counts: false }))).toBe('forbidden');
    await expect(r.mail.listFolders(p, 'hr', { counts: false })).resolves.toBeInstanceOf(Array);
  });

  it('role: read for reads, write for writes, admin for testAccount', async () => {
    const r = rig();
    const ref = r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' });
    const id = encodeMessageId(ref);
    r.fake.addFolder('soc', 'Done');
    expect(await code(r.mail.move(READ, 'soc', id, 'Done'))).toBe('forbidden');
    expect(await code(r.mail.setFlags(READ, 'soc', id, ['\\Seen'], []))).toBe('forbidden');
    expect(await code(r.mail.copy(READ, 'soc', id, 'Done'))).toBe('forbidden');
    expect(await code(r.mail.createFolder(READ, 'soc', 'New'))).toBe('forbidden');
    expect(await code(r.mail.testAccount(WRITE, 'soc'))).toBe('forbidden');
    await expect(r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 10 })).resolves.toBeDefined();
    await expect(r.mail.move(WRITE, 'soc', id, 'Done')).resolves.toMatchObject({ ok: true });
  });

  it('account_disabled after the role check', async () => {
    const r = rig({ accounts: [makeAccount('soc', { enabled: false })] });
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }))).toBe('account_disabled');
    // A caller without the role learns the role problem first.
    expect(await code(r.mail.testAccount(READ, 'soc'))).toBe('forbidden');
  });

  it('writes_disabled (global) before account_writes_disabled', async () => {
    const r1 = rig({ mail: { writesEnabled: false }, accounts: [makeAccount('soc', { allow_writes: false })] });
    const id = encodeMessageId(r1.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' }));
    expect(await code(r1.mail.setFlags(WRITE, 'soc', id, ['\\Seen'], []))).toBe('writes_disabled');

    const r2 = rig({ accounts: [makeAccount('soc', { allow_writes: false })] });
    const id2 = encodeMessageId(r2.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' }));
    expect(await code(r2.mail.setFlags(WRITE, 'soc', id2, ['\\Seen'], []))).toBe('account_writes_disabled');
    expect(await code(r2.mail.createFolder(ADMIN, 'soc', 'X'))).toBe('account_writes_disabled');
    // Reads still work on a read-only account.
    await expect(r2.mail.getMessage(READ, 'soc', id2, {})).resolves.toMatchObject({ subject: 's' });
    // Nothing changed in the mailbox.
    expect(r2.fake.messages('soc', 'INBOX')[0].flags).toEqual([]);
  });

  it('write refusals are audited as refused, with the code', async () => {
    const r = rig({ mail: { writesEnabled: false } });
    const id = encodeMessageId(r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' }));
    await code(r.mail.move(WRITE, 'soc', id, 'Elsewhere', undefined, { via: 'mcp' }));
    await code(r.mail.move(READ, 'soc', id, 'Elsewhere'));
    await code(r.mail.move(WRITE, 'ghost', id, 'Elsewhere'));
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code, x.via, x.account_id])).toEqual([
      ['message.move', 'refused', 'writes_disabled', 'mcp', 'soc'],
      ['message.move', 'refused', 'forbidden', 'rest', 'soc'],
      ['message.move', 'refused', 'account_not_found', 'rest', null],
    ]);
  });

  it('download refusals are audited too', async () => {
    const r = rig({ accounts: [makeAccount('soc', { enabled: false })] });
    const id = encodeMessageId({ folder: 'INBOX', uidvalidity: 1, uid: 1 });
    await code(r.mail.getRaw(READ, 'soc', id));
    await code(r.mail.getAttachment(READ, 'soc', id, 0));
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([
      ['message.raw', 'refused', 'account_disabled'],
      ['message.attachment', 'refused', 'account_disabled'],
    ]);
  });

  it('read refusals are not audited', async () => {
    const r = rig({ accounts: [makeAccount('soc', { enabled: false })] });
    await code(r.mail.listFolders(READ, 'soc', { counts: false }));
    expect(r.audit.rows).toEqual([]);
  });

  it('refuses a malformed message id before any connection', async () => {
    const r = rig();
    expect(await code(r.mail.getMessage(READ, 'soc', 'm_garbage!', {}))).toBe('invalid_argument');
    expect(r.fake.stats('soc').opens).toBe(0);
  });

  it('tls_verify=false needs allowInsecureTls (not_configured, no connection)', async () => {
    const r = rig({ accounts: [makeAccount('soc', { tls_verify: false })] });
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }))).toBe('not_configured');
    expect(r.fake.stats('soc').opens).toBe(0);
    const ok = rig({ mail: { allowInsecureTls: true }, accounts: [makeAccount('soc', { tls_verify: false })] });
    await expect(ok.mail.listFolders(READ, 'soc', { counts: false })).resolves.toBeInstanceOf(Array);
  });

  it('a missing or unreadable credential is no_credential, before any connection', async () => {
    const r = rig({ mail: { resolveCredential: () => ({ status: 'missing' }) } });
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }))).toBe('no_credential');
    const u = rig({ mail: { resolveCredential: () => ({ status: 'unreadable' }) } });
    expect(await code(u.mail.listFolders(READ, 'soc', { counts: false }))).toBe('no_credential');
    expect(r.fake.stats('soc').opens + u.fake.stats('soc').opens).toBe(0);
    expect(r.accounts.notes).toContainEqual({ id: 'soc', ok: false, code: 'no_credential' });
  });
});
