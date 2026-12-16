/**
 * Connection lifecycle on a real Dovecot: idle close then reuse, the server dropping the session (doveadm kick),
 * a write whose connection stalls (container paused) is not retried, two accounts do not block each other, and
 * concurrent calls on one account are serialised on its one connection.
 *
 * The kick / pause cases need MM_IT_CONTAINER (docker exec / docker pause on THAT container only); without it
 * they are skipped with a line.
 */
import { afterAll, afterEach, beforeAll, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { promisify } from 'node:util';
import { describeIt, env } from './env.js';
import { build } from './helpers/mail.js';
import { append, folderMessages, resetUser, withRaw } from './helpers/raw.js';
import { ADMIN, alice, bob, startIt, type ItStack } from './helpers/stack.js';
import { encodeMessageId } from '../../src/mail/message-id.js';

const run = promisify(execFile);
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

async function docker(...args: string[]): Promise<void> {
  await run('docker', args, { timeout: 30_000 });
}
const container = (): string | null => env().container;
function needContainer(name: string): boolean {
  if (container()) return true;
  process.stdout.write(`skipped (${name}): MM_IT_CONTAINER not set\n`);
  return false;
}
/** Drops every IMAP session of `user` on the main instance (the server closes the connection: BYE). */
async function kick(user: string): Promise<void> {
  await docker('exec', container()!, '/dovecot/bin/doveadm', 'kick', user);
}

async function seed(folder: string, user = alice()): Promise<{ id: string; uid: number; messageId: string }> {
  const b = build();
  const r = await withRaw(user, c => append(c, folder, b.raw));
  return { id: encodeMessageId({ folder, uidvalidity: r.uidvalidity, uid: r.uid }), uid: r.uid, messageId: b.messageId };
}

let s: ItStack | null = null;

describeIt('connection lifecycle on a real server', () => {
  beforeAll(async () => {
    for (const u of [alice(), bob()]) {
      await resetUser(u);
      await withRaw(u, async c => { await c.mailboxCreate('Src'); await c.mailboxCreate('Dest'); });
    }
  });
  afterEach(async () => { await s?.close(); s = null; });
  afterAll(async () => { if (container()) await docker('unpause', container()!).catch(() => undefined); });

  it('an idle connection is closed after MAILMANAGER_IMAP_IDLE_CLOSE_MS, and the next call opens a new one', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }], { MAILMANAGER_IMAP_IDLE_CLOSE_MS: '1000' });
    await s.deps.mail.listFolders(ADMIN, 'acct-a', { counts: false });
    expect(s.deps.mail.connectionStates()['acct-a'].connected).toBe(true);
    await sleep(1800);
    expect(s.deps.mail.connectionStates()['acct-a'].connected).toBe(false);
    const page = await s.deps.mail.listMessages(ADMIN, 'acct-a', { folder: 'Src', limit: 5 });
    expect(page.messages).toEqual([]);
    expect(s.opened()).toBe(2);
  });

  it('a connection in use within the idle window is reused (one login for several calls)', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    for (let i = 0; i < 5; i++) await s.deps.mail.listFolders(ADMIN, 'acct-a', { counts: true });
    expect(s.opened()).toBe(1);
  });

  it('the server drops the session (doveadm kick) → the next read succeeds after one reconnect', async () => {
    if (!needContainer('kick read')) return;
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    const m = await seed('Src');
    await s.deps.mail.listMessages(ADMIN, 'acct-a', { folder: 'Src', limit: 5 });
    await kick(alice().user);
    const d = await s.deps.mail.getMessage(ADMIN, 'acct-a', m.id, {});
    expect(d.message_id).toBe(m.messageId);
    expect(s.opened()).toBe(2);
  });

  it('the server drops the session → the next write runs ONCE on a fresh connection', async () => {
    if (!needContainer('kick write')) return;
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    const m = await seed('Src');
    await s.deps.mail.listMessages(ADMIN, 'acct-a', { folder: 'Src', limit: 5 });
    await kick(alice().user);
    await s.deps.mail.move(ADMIN, 'acct-a', m.id, 'Dest');
    expect(s.opened()).toBe(2);
    const dest = await withRaw(alice(), c => folderMessages(c, 'Dest'));
    expect(dest.filter(x => x.messageId === m.messageId)).toHaveLength(1);
    expect((await withRaw(alice(), c => folderMessages(c, 'Src'))).map(x => x.messageId)).not.toContain(m.messageId);
  });

  it('a write whose connection stalls is NOT retried: timeout, no second connection, no duplicate', async () => {
    if (!needContainer('pause write')) return;
    s = await startIt([{ id: 'acct-a', user: alice() }], { MAILMANAGER_IMAP_OP_TIMEOUT_MS: '2000' });
    const m = await seed('Src');
    await s.deps.mail.listMessages(ADMIN, 'acct-a', { folder: 'Src', limit: 5 });
    expect(s.opened()).toBe(1);
    await docker('pause', container()!);
    try {
      await expect(s.deps.mail.copy(ADMIN, 'acct-a', m.id, 'Dest')).rejects.toMatchObject({ code: 'timeout' });
      expect(s.opened()).toBe(1);
    } finally {
      await docker('unpause', container()!);
    }
    // At most one copy can exist (a command already on the wire may still run); never two.
    const dest = await withRaw(alice(), c => folderMessages(c, 'Dest'));
    expect(dest.filter(x => x.messageId === m.messageId).length).toBeLessThanOrEqual(1);
    // The account recovers on the next call with a new connection.
    await expect(s.deps.mail.listFolders(ADMIN, 'acct-a', { counts: false })).resolves.toBeDefined();
    expect(s.opened()).toBe(2);
  });

  it('two accounts do not block each other: one stalled at connect, the other answers', async () => {
    // A TCP listener that never sends an IMAP greeting: account `stuck` waits for its connect timeout.
    const sockets: net.Socket[] = [];
    const black = net.createServer(sock => { sockets.push(sock); });
    await new Promise<void>(r => black.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (black.address() as net.AddressInfo).port;
      s = await startIt([{ id: 'stuck', user: alice(), port }, { id: 'acct-b', user: bob() }], { MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS: '5000' });
      const stuck = s.deps.mail.listFolders(ADMIN, 'stuck', { counts: false }).then(() => 'ok', (e: { code?: string }) => e.code);
      await sleep(200);
      const t0 = Date.now();
      for (let i = 0; i < 3; i++) await s.deps.mail.listMessages(ADMIN, 'acct-b', { folder: 'Src', limit: 5 });
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(await stuck).toBe('timeout');
    } finally {
      for (const x of sockets) x.destroy();
      await new Promise<void>(r => black.close(() => r()));
    }
  });

  it('concurrent calls on one account are serialised on its one connection (all correct, one login)', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    await withRaw(alice(), async c => {
      for (const f of ['P1', 'P2', 'P3']) {
        await c.mailboxCreate(f).catch(() => undefined);
        for (let i = 0; i < 3; i++) await append(c, f, build({ subject: `${f} item ${i}` }).raw);
      }
    });
    const folders = ['P1', 'P2', 'P3', 'P1', 'P2', 'P3', 'P1', 'P2', 'P3', 'Src'];
    const pages = await Promise.all(folders.map(f => s!.deps.mail.listMessages(ADMIN, 'acct-a', { folder: f, limit: 10 })));
    pages.forEach((p, i) => {
      expect(p.folder).toBe(folders[i]);
      expect(p.messages.every(m => m.ref.folder === folders[i] && (folders[i] === 'Src' || m.subject.startsWith(folders[i])))).toBe(true);
    });
    expect(pages[0].messages).toHaveLength(3);
    expect(s.opened()).toBe(1);
  });
});
