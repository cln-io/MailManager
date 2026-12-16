import { describe, it, expect } from '@jest/globals';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { MailError, type ErrorCode, type MailBackend } from '../../src/types.js';
import { ADMIN, READ, WRITE, makeAccount, rig } from './support.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MailError); return (e as MailError).code; }
  throw new Error('expected a MailError');
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

describe('MailService connections', () => {
  it('opens lazily and reuses one connection per account', async () => {
    const r = rig({ accounts: [makeAccount('soc'), makeAccount('hr')] });
    expect(r.fake.stats('soc').opens).toBe(0);
    expect(r.mail.connectionStates()).toEqual({});
    await r.mail.listFolders(READ, 'soc', { counts: false });
    await r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 5 });
    await r.mail.listFolders(READ, 'hr', { counts: false });
    expect(r.fake.stats('soc').opens).toBe(1);
    expect(r.fake.stats('hr').opens).toBe(1);
    const states = r.mail.connectionStates();
    expect(states.soc.connected).toBe(true);
    expect(states.soc.last_used_at).toMatch(/^\d{4}-/);
    await r.mail.close();
  });

  it('serialises calls on one account (never two at once on a backend)', async () => {
    const r = rig();
    let active = 0;
    let maxActive = 0;
    const orig = r.fake.factory.open.bind(r.fake.factory);
    r.fake.factory.open = async (...args) => {
      const b = await orig(...args);
      const wrap = <K extends keyof MailBackend>(k: K): void => {
        const fn = (b[k] as (...a: unknown[]) => Promise<unknown>).bind(b);
        (b as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
          active++; maxActive = Math.max(maxActive, active);
          try { await sleep(5); return await fn(...a); } finally { active--; }
        };
      };
      wrap('listFolders'); wrap('listMessages');
      return b;
    };
    await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2
      ? r.mail.listFolders(READ, 'soc', { counts: false })
      : r.mail.listMessages(READ, 'soc', { folder: 'INBOX', limit: 5 }))));
    expect(maxActive).toBe(1);
    expect(r.fake.stats('soc').opens).toBe(1);
    await r.mail.close();
  });

  it('retries a read once on a fresh connection when the connection died', async () => {
    const r = rig();
    await r.mail.listFolders(READ, 'soc', { counts: false });
    r.fake.failNext('soc', 'mailbox_unavailable');
    await expect(r.mail.listFolders(READ, 'soc', { counts: false })).resolves.toBeInstanceOf(Array);
    expect(r.fake.stats('soc').opens).toBe(2);
    // Twice in a row: only one retry.
    r.fake.failNext('soc', 'mailbox_unavailable');
    r.fake.failNextCall('soc', 'listFolders', 'mailbox_unavailable');
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }))).toBe('mailbox_unavailable');
    await r.mail.close();
  });

  it('does not retry a read for a non-connection error', async () => {
    const r = rig();
    await r.mail.listFolders(READ, 'soc', { counts: false });
    r.fake.failNext('soc', 'mailbox_refused');
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }))).toBe('mailbox_refused');
    expect(r.fake.stats('soc').opens).toBe(1);
    await r.mail.close();
  });

  it('replaces the connection when the account\'s connection fields change', async () => {
    const r = rig();
    await r.mail.listFolders(READ, 'soc', { counts: false });
    r.accounts.update('soc', { host: 'imap2.example.test' });
    await r.mail.listFolders(READ, 'soc', { counts: false });
    expect(r.fake.stats('soc')).toMatchObject({ opens: 2, closes: 1, live: 1 });
    await r.mail.close();
    expect(r.fake.stats('soc').live).toBe(0);
  });

  it('closes an idle connection after idleCloseMs', async () => {
    const r = rig({ mail: { idleCloseMs: 30 } });
    await r.mail.listFolders(READ, 'soc', { counts: false });
    expect(r.fake.stats('soc').live).toBe(1);
    await sleep(120);
    expect(r.fake.stats('soc')).toMatchObject({ live: 0, closes: 1 });
    expect(r.mail.connectionStates().soc.connected).toBe(false);
    await r.mail.listFolders(READ, 'soc', { counts: false });
    expect(r.fake.stats('soc').opens).toBe(2);
    await r.mail.close();
  });

  it('times out a slow call (MailError timeout), cuts the connection, and the next call works', async () => {
    const r = rig({ mail: { opTimeoutMs: 50 } });
    await r.mail.listFolders(READ, 'soc', { counts: false });
    r.fake.delayNext('soc', 2_000);
    const t0 = Date.now();
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }))).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(1_000);
    await expect(r.mail.listFolders(READ, 'soc', { counts: false })).resolves.toBeInstanceOf(Array);
    expect(r.fake.stats('soc').opens).toBe(2);
    expect(r.accounts.notes).toContainEqual({ id: 'soc', ok: false, code: 'timeout' });
    await r.mail.close();
  });

  it('honours the caller\'s AbortSignal', async () => {
    const r = rig();
    const ac = new AbortController();
    ac.abort();
    expect(await code(r.mail.listFolders(READ, 'soc', { counts: false }, { signal: ac.signal }))).toBe('timeout');
    const ac2 = new AbortController();
    r.fake.delayNext('soc', 2_000);
    const p = r.mail.listFolders(READ, 'soc', { counts: false }, { signal: ac2.signal });
    setTimeout(() => ac2.abort(), 20);
    expect(await code(p)).toBe('timeout');
    await r.mail.close();
  });

  it('a timed-out write is audited as error / timeout', async () => {
    const r = rig({ mail: { opTimeoutMs: 60 } });
    r.fake.addFolder('soc', 'Done');
    const id = encodeMessageId(r.fake.addMessage('soc', 'INBOX', { from: 'a@x.test', subject: 's' }));
    await r.mail.listFolders(READ, 'soc', { counts: false });
    // getSummary passes quickly; the move hangs.
    const orig = r.fake.factory.open;
    void orig;
    r.fake.delayNext('soc', 0);
    r.fake.delayNext('soc', 2_000);
    expect(await code(r.mail.move(WRITE, 'soc', id, 'Done'))).toBe('timeout');
    await sleep(20);
    expect(r.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([['message.move', 'error', 'timeout']]);
    expect(r.fake.messages('soc', 'INBOX')).toHaveLength(1);
    await r.mail.close();
  });

  it('records account state: noteOk on success, noteError with mailbox codes only', async () => {
    const r = rig();
    await r.mail.listFolders(READ, 'soc', { counts: false });
    await r.mail.listFolders(READ, 'soc', { counts: false });
    expect(r.accounts.notes.filter(n => n.ok)).toHaveLength(1); // throttled
    await code(r.mail.listMessages(READ, 'soc', { folder: 'Nope', limit: 1 }));
    expect(r.accounts.notes.some(n => !n.ok)).toBe(false); // folder_not_found is the request, not the mailbox
    r.fake.failNext('soc', 'mailbox_auth_failed');
    await code(r.mail.listFolders(READ, 'soc', { counts: false }));
    expect(r.accounts.notes.at(-1)).toEqual({ id: 'soc', ok: false, code: 'mailbox_auth_failed' });
    await r.mail.listFolders(READ, 'soc', { counts: false });
    expect(r.accounts.notes.at(-1)).toEqual({ id: 'soc', ok: true });
    await r.mail.close();
  });

  it('drop() closes the account\'s connection; close() closes all and refuses later calls', async () => {
    const r = rig({ accounts: [makeAccount('soc'), makeAccount('hr')] });
    await r.mail.listFolders(READ, 'soc', { counts: false });
    await r.mail.listFolders(READ, 'hr', { counts: false });
    await r.mail.drop('soc');
    expect(r.fake.stats('soc').live).toBe(0);
    expect(r.fake.stats('hr').live).toBe(1);
    await r.mail.drop('never-used');
    await r.mail.close();
    expect(r.fake.stats('hr').live).toBe(0);
    expect(await code(r.mail.listFolders(READ, 'hr', { counts: false }))).toBe('mailbox_unavailable');
  });

  describe('testAccount', () => {
    it('reports ok with folder count and capabilities, on a fresh connection that is closed after', async () => {
      const r = rig();
      r.fake.addFolder('soc', 'Archive');
      const res = await r.mail.testAccount(ADMIN, 'soc');
      expect(res).toMatchObject({ ok: true, stage: null, code: null, folders: 2 });
      expect(res.capabilities).toContain('MOVE');
      expect(res.ms).toBeGreaterThanOrEqual(0);
      expect(r.fake.stats('soc')).toMatchObject({ opens: 1, live: 0 });
      // no pooled connection was opened (the test's own connection is closed); only the health note is kept
      expect(r.mail.connectionStates().soc).toMatchObject({ connected: false, last_used_at: null, consecutive_failures: 0 });
    });

    it('reports the failing stage and code, never throwing for a mailbox failure', async () => {
      const cred = rig({ mail: { resolveCredential: () => ({ status: 'missing' }) } });
      expect(await cred.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: false, stage: 'credential', code: 'no_credential', folders: null });
      const tls = rig({ accounts: [makeAccount('soc', { tls_verify: false })] });
      expect(await tls.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: false, stage: 'tls', code: 'not_configured' });
      const login = rig();
      login.fake.failNext('soc', 'mailbox_auth_failed');
      expect(await login.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: false, stage: 'login', code: 'mailbox_auth_failed' });
      const conn = rig();
      conn.fake.failNext('soc', 'mailbox_unavailable');
      expect(await conn.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: false, stage: 'connect', code: 'mailbox_unavailable' });
      const list = rig();
      list.fake.failNextCall('soc', 'listFolders', 'mailbox_refused');
      expect(await list.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: false, stage: 'list', code: 'mailbox_refused' });
      expect(list.fake.stats('soc').live).toBe(0);
      expect(login.accounts.notes.at(-1)).toEqual({ id: 'soc', ok: false, code: 'mailbox_auth_failed' });
    });

    it('works on a disabled account (test before enabling) but still needs admin', async () => {
      const r = rig({ accounts: [makeAccount('soc', { enabled: false })] });
      expect(await r.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: true });
      expect(await code(r.mail.testAccount(WRITE, 'soc'))).toBe('forbidden');
    });

    it('times out a hanging connect as stage connect / timeout', async () => {
      const r = rig({ mail: { connectTimeoutMs: 30, opTimeoutMs: 30 } });
      r.fake.delayNext('soc', 2_000);
      expect(await r.mail.testAccount(ADMIN, 'soc')).toMatchObject({ ok: false, stage: 'connect', code: 'timeout' });
    });
  });
});
