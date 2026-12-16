/**
 * Connecting to a real Dovecot: implicit TLS and STARTTLS with certificate checks ON, and each failing stage of
 * the staged account test (docs/SCOPE.md §5) as the real server and Node's TLS produce it.
 */
import { afterEach, expect, it } from '@jest/globals';
import net from 'node:net';
import { describeIt, env } from './env.js';
import { ADMIN, alice, startIt, type ItStack } from './helpers/stack.js';

let s: ItStack | null = null;
afterEach(async () => { await s?.close(); s = null; });

/** A loopback port nothing listens on (bound once, then released). */
async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const p = (srv.address() as net.AddressInfo).port;
  await new Promise<void>(r => srv.close(() => r()));
  return p;
}

describeIt('connect: the staged account test on a real server', () => {
  it('implicit TLS with tls_verify: every stage ok, MOVE + UIDPLUS advertised', async () => {
    s = await startIt([{ id: 'acct', user: alice() }]);
    const r = await s.deps.mail.testAccount(ADMIN, 'acct');
    expect({ ok: r.ok, stage: r.stage, code: r.code }).toEqual({ ok: true, stage: null, code: null });
    expect(r.stages?.map(x => [x.stage, x.ok])).toEqual([['credential', true], ['login', true], ['list', true]]);
    expect(r.folders).toBeGreaterThanOrEqual(6);
    expect(r.capabilities).toEqual(expect.arrayContaining(['MOVE', 'UIDPLUS']));
  });

  it('STARTTLS with tls_verify: every stage ok', async () => {
    s = await startIt([{ id: 'acct', user: alice(), port: env().starttlsPort, tls: 'starttls' }]);
    const r = await s.deps.mail.testAccount(ADMIN, 'acct');
    expect({ ok: r.ok, stage: r.stage, code: r.code }).toEqual({ ok: true, stage: null, code: null });
    // A normal call on the STARTTLS account works too.
    const folders = await s.deps.mail.listFolders(ADMIN, 'acct', { counts: false });
    expect(folders.some(f => f.path === 'INBOX')).toBe(true);
  });

  it('wrong password → mailbox_auth_failed at stage login', async () => {
    s = await startIt([{ id: 'acct', user: alice(), password: 'it-throwaway-WRONG-password' }]);
    const r = await s.deps.mail.testAccount(ADMIN, 'acct');
    expect({ ok: r.ok, stage: r.stage, code: r.code }).toEqual({ ok: false, stage: 'login', code: 'mailbox_auth_failed' });
    await expect(s.deps.mail.listFolders(ADMIN, 'acct', { counts: false })).rejects.toMatchObject({ code: 'mailbox_auth_failed' });
  });

  it('certificate from an unknown CA → stage tls (tls_verify stays true)', async () => {
    if (env().untrustedPort === null) { process.stdout.write('skipped: MM_IT_IMAP_UNTRUSTED_PORT not set\n'); return; }
    s = await startIt([{ id: 'acct', user: alice(), port: env().untrustedPort! }]);
    const r = await s.deps.mail.testAccount(ADMIN, 'acct');
    expect({ ok: r.ok, stage: r.stage, code: r.code }).toEqual({ ok: false, stage: 'tls', code: 'mailbox_unavailable' });
  });

  it('refused port → stage connect', async () => {
    s = await startIt([{ id: 'acct', user: alice(), port: await closedPort() }]);
    const r = await s.deps.mail.testAccount(ADMIN, 'acct');
    expect({ ok: r.ok, stage: r.stage, code: r.code }).toEqual({ ok: false, stage: 'connect', code: 'mailbox_unavailable' });
  });

  it('missing credential → no_credential at stage credential, and no connection is attempted', async () => {
    s = await startIt([{ id: 'acct', user: alice(), password: null }]);
    const r = await s.deps.mail.testAccount(ADMIN, 'acct');
    expect({ ok: r.ok, stage: r.stage, code: r.code }).toEqual({ ok: false, stage: 'credential', code: 'no_credential' });
    await expect(s.deps.mail.listFolders(ADMIN, 'acct', { counts: false })).rejects.toMatchObject({ code: 'no_credential' });
    expect(s.opened()).toBe(0);
  });
});
