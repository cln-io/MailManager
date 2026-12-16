/**
 * ImapBackend against a stub imapflow client: the backend's own logic (read-only opens, UIDVALIDITY checks, the
 * size gate, keyset paging over SEARCH results, `false` answers, MOVE safety) without a server. What imapflow
 * itself does on the wire (BODY.PEEK, literal caps) is not exercised here; see scripts/live-check.ts.
 */
import { describe, expect, it } from '@jest/globals';
import type { ImapFlow } from 'imapflow';
import { ImapBackend, structureHasAttachment } from '../../src/mail/imap/index.js';
import { MailError, type ErrorCode } from '../../src/types.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MailError); return (e as MailError).code; }
  throw new Error('expected a MailError');
}

interface StubMsg { uid: number; subject: string; messageId: string; size: number; flags: Set<string>; source: Buffer }

function stub(opts: { caps?: string[]; uidValidity?: number; count?: number; openReadOnlyAlways?: boolean } = {}) {
  let uidValidity = BigInt(opts.uidValidity ?? 42);
  const msgs = new Map<number, StubMsg>();
  for (let i = 1; i <= (opts.count ?? 0); i++) {
    msgs.set(i * 10, { uid: i * 10, subject: `s${i}`, messageId: `<m${i}@x.test>`, size: 100 * i, flags: new Set(), source: Buffer.from(`Subject: s${i}\r\n\r\nbody`) });
  }
  const calls: Array<[string, ...unknown[]]> = [];
  const folders = new Set(['INBOX', 'Done']);
  const client = {
    capabilities: new Map((opts.caps ?? ['IMAP4rev1', 'MOVE', 'UIDPLUS']).map(c => [c, true])),
    usable: true,
    mailbox: false as false | { path: string; uidValidity: bigint; exists: number; readOnly: boolean },
    async mailboxOpen(path: string, o: { readOnly: boolean }) {
      calls.push(['mailboxOpen', path, o.readOnly]);
      if (!folders.has(path)) throw Object.assign(new Error('NO Mailbox does not exist'), { responseStatus: 'NO', serverResponseCode: 'NONEXISTENT' });
      client.mailbox = { path, uidValidity, exists: msgs.size, readOnly: opts.openReadOnlyAlways ? true : o.readOnly };
      return client.mailbox;
    },
    async search(q: Record<string, unknown>, o: unknown) {
      calls.push(['search', q, o]);
      const all = [...msgs.keys()];
      if (typeof q.uid === 'string') {
        const [a, b] = q.uid.split(':');
        const lo = Number(a);
        if (b === '*') {
          const hit = all.filter(u => u >= lo);
          return hit.length ? hit : [Math.max(...all)]; // RFC 3501: n:* answers the highest UID
        }
        return all.filter(u => u >= lo && u <= Number(b));
      }
      if (q.header) return all.filter(u => msgs.get(u)!.messageId.includes((q.header as Record<string, string>)['message-id']));
      return all;
    },
    async fetchAll(range: string, query: Record<string, unknown>, o: unknown) {
      calls.push(['fetchAll', range, query, o]);
      return range.split(',').map(Number).filter(u => msgs.has(u)).map(u => {
        const m = msgs.get(u)!;
        return { seq: 1, uid: u, size: m.size, flags: m.flags, envelope: { subject: m.subject, messageId: m.messageId, from: [{ name: 'A', address: 'a@x.test' }] }, internalDate: new Date(0), headers: query.headers ? Buffer.from(`Message-ID: ${m.messageId}\r\n`) : undefined };
      });
    },
    async fetchOne(seq: string, query: Record<string, unknown>, o: unknown) {
      calls.push(['fetchOne', seq, query, o]);
      const m = msgs.get(Number(seq));
      if (!m) return false;
      return { seq: 1, uid: m.uid, size: m.size, flags: m.flags, envelope: { subject: m.subject, messageId: m.messageId }, internalDate: new Date(0), source: query.source ? m.source : undefined };
    },
    async status(path: string) {
      calls.push(['status', path]);
      if (!folders.has(path)) throw Object.assign(new Error('Mailbox doesn\'t exist: x'), { code: 'NotFound' });
      return { path, uidValidity: 7n, uidNext: 99, messages: 3 };
    },
    async messageMove(range: string, dest: string) { calls.push(['messageMove', range, dest]); return { path: 'INBOX', destination: dest, uidValidity: 7n, uidMap: new Map([[Number(range), 5]]) }; },
    async messageCopy(range: string, dest: string) { calls.push(['messageCopy', range, dest]); return false as const; },
    async messageFlagsAdd(range: string, flags: string[]) { calls.push(['messageFlagsAdd', range, flags]); return true; },
    async messageFlagsRemove(range: string, flags: string[]) { calls.push(['messageFlagsRemove', range, flags]); return false; },
    async mailboxCreate(path: string) { calls.push(['mailboxCreate', path]); return { path, created: false }; },
    async list() { return [{ path: 'INBOX', name: 'INBOX', delimiter: '/', flags: new Set<string>(), specialUse: '\\Inbox' }, { path: 'Junk', name: 'Junk', delimiter: '/', flags: new Set(['\\Noselect']), specialUse: '\\Junk' }]; },
    async noop() { calls.push(['noop']); },
    async logout() { calls.push(['logout']); },
    close() { calls.push(['close']); client.usable = false; },
  };
  /** Another client deleted and recreated the folder: a new UIDVALIDITY, told to nobody. */
  const recreate = (v: number): void => { uidValidity = BigInt(v); };
  return { client, calls, msgs, recreate, backend: new ImapBackend(client as unknown as ImapFlow) };
}

const ref = (uid: number, uidvalidity = 42) => ({ folder: 'INBOX', uidvalidity, uid });

describe('ImapBackend (stub client)', () => {
  it('opens folders read-only for reads, on every call (never reuses an open folder)', async () => {
    const s = stub({ count: 3 });
    await s.backend.getSummary(ref(10));
    await s.backend.fetchRaw(ref(20), 10_000);
    expect(s.calls.filter(c => c[0] === 'mailboxOpen')).toEqual([['mailboxOpen', 'INBOX', true], ['mailboxOpen', 'INBOX', true]]);
    for (const c of s.calls.filter(c => c[0] === 'fetchOne')) expect(c[3]).toEqual({ uid: true });
  });

  it('re-opens read-write for a write, and read-only again for the next read', async () => {
    const s = stub({ count: 1 });
    await s.backend.getSummary(ref(10));
    await s.backend.setFlags(ref(10), ['\\Seen'], []);
    await s.backend.getSummary(ref(10));
    expect(s.calls.filter(c => c[0] === 'mailboxOpen').map(c => c[2])).toEqual([true, false, true]);
  });

  it('a folder recreated behind the open connection: the old id is stale, the new one works (no reuse of UIDVALIDITY)', async () => {
    const s = stub({ count: 1 });
    await s.backend.setFlags(ref(10), ['\\Seen'], []);      // folder now SELECTed with UIDVALIDITY 42
    s.recreate(43);
    expect(await code(s.backend.setFlags(ref(10, 42), ['\\Flagged'], []))).toBe('stale_message_id');
    expect(await code(s.backend.getSummary(ref(10, 42)))).toBe('stale_message_id');
    await expect(s.backend.getSummary(ref(10, 43))).resolves.toMatchObject({ ref: { uidvalidity: 43, uid: 10 } });
    expect(s.calls.filter(c => c[0] === 'messageFlagsAdd')).toHaveLength(1);
  });

  it('folderStatus / counted folder list sync (NOOP) first when a folder is open: STATUS on it is the session\'s stale view', async () => {
    const s = stub({ count: 1 });
    await s.backend.folderStatus('INBOX');                 // nothing open: no NOOP
    expect(s.calls.filter(c => c[0] === 'noop')).toHaveLength(0);
    await s.backend.getSummary(ref(10));                   // INBOX now open
    await s.backend.folderStatus('Done');                  // another folder: no NOOP needed
    expect(s.calls.filter(c => c[0] === 'noop')).toHaveLength(0);
    await s.backend.folderStatus('INBOX');
    const names = s.calls.map(c => c[0]);
    expect(names.slice(-2)).toEqual(['noop', 'status']);
    await s.backend.listFolders({ counts: true });
    expect(s.calls.filter(c => c[0] === 'noop')).toHaveLength(2);
    await s.backend.listFolders({ counts: false });
    expect(s.calls.filter(c => c[0] === 'noop')).toHaveLength(2);
  });

  it('refuses a write when the server opens the folder read-only', async () => {
    const s = stub({ count: 1, openReadOnlyAlways: true });
    expect(await code(s.backend.setFlags(ref(10), ['\\Seen'], []))).toBe('mailbox_refused');
    expect(s.calls.some(c => c[0] === 'messageFlagsAdd')).toBe(false);
  });

  it('stale UIDVALIDITY, missing UID, missing folder', async () => {
    const s = stub({ count: 1 });
    expect(await code(s.backend.getSummary(ref(10, 41)))).toBe('stale_message_id');
    expect(await code(s.backend.getSummary(ref(99)))).toBe('message_not_found');
    expect(await code(s.backend.getSummary({ folder: 'Nope', uidvalidity: 42, uid: 1 }))).toBe('folder_not_found');
  });

  it('checks RFC822.SIZE before downloading, and asks for a bounded partial', async () => {
    const s = stub({ count: 3 });
    expect(await code(s.backend.fetchRaw(ref(30), 250))).toBe('too_large');
    expect(s.calls.some(c => c[0] === 'fetchOne' && (c[2] as Record<string, unknown>).source)).toBe(false);
    const raw = await s.backend.fetchRaw(ref(10), 250);
    expect(raw.raw.toString()).toContain('Subject: s1');
    const src = s.calls.find(c => c[0] === 'fetchOne' && (c[2] as Record<string, unknown>).source)!;
    expect((src[2] as Record<string, unknown>).source).toEqual({ start: 0, maxLength: 251 });
    // A server that under-declares the size is still caught on the bytes.
    s.msgs.get(20)!.source = Buffer.alloc(500, 'x');
    expect(await code(s.backend.fetchRaw(ref(20), 300))).toBe('too_large');
  });

  it('a literal refused by the client cap is too_large, not a dropped connection', async () => {
    const s = stub({ count: 1 });
    const orig = s.client.fetchOne.bind(s.client);
    s.client.fetchOne = async (seq: string, query: Record<string, unknown>, o: unknown) => {
      if (!query.source) return orig(seq, query, o);
      // What imapflow does: an 'error' event with LiteralTooLarge, then the command rejects with a connection error.
      s.backend.literalRefused = true;
      s.client.usable = false;
      throw Object.assign(new Error('Connection closed'), { code: 'NoConnection' });
    };
    expect(await code(s.backend.fetchRaw(ref(10), 10_000))).toBe('too_large');
    expect(s.backend.usable()).toBe(false);
  });

  it('pages newest first over the SEARCH result with a strict keyset', async () => {
    const s = stub({ count: 7 });
    const p1 = await s.backend.listMessages({ folder: 'INBOX', limit: 3 });
    expect(p1.messages.map(m => m.ref.uid)).toEqual([70, 60, 50]);
    expect(p1.next_before_uid).toBe(50);
    const p2 = await s.backend.listMessages({ folder: 'INBOX', limit: 3, before_uid: 50 });
    expect(p2.messages.map(m => m.ref.uid)).toEqual([40, 30, 20]);
    const p3 = await s.backend.listMessages({ folder: 'INBOX', limit: 3, before_uid: 20 });
    expect(p3.messages.map(m => m.ref.uid)).toEqual([10]);
    expect(p3.next_before_uid).toBeNull();
    expect((await s.backend.listMessages({ folder: 'INBOX', limit: 3, before_uid: 1 })).messages).toEqual([]);
    expect(p1.messages[0]).toMatchObject({ subject: 's7', message_id: '<m7@x.test>', size: 700, seen: false });
  });

  it('verifies a message_id search on the envelope (SEARCH HEADER is a substring match)', async () => {
    const s = stub({ count: 12 });
    const res = await s.backend.listMessages({ folder: 'INBOX', limit: 5, message_id: 'm1@x.test' });
    expect(res.messages.map(m => m.message_id)).toEqual(['<m1@x.test>']);
    // SEARCH answers m1 and m11 for "1@x.test"; neither is that exact id.
    expect((await s.client.search({ header: { 'message-id': '1@x.test' } }, {})).length).toBe(2);
    expect((await s.backend.listMessages({ folder: 'INBOX', limit: 5, message_id: '1@x.test' })).messages).toEqual([]);
  });

  it('listSince filters the n:* quirk and parses the requested headers', async () => {
    const s = stub({ count: 3 });
    expect((await s.backend.listSince('INBOX', 30, 10, [])).messages).toEqual([]);
    const res = await s.backend.listSince('INBOX', 10, 10, ['message-id']);
    expect(res.messages.map(m => m.ref.uid)).toEqual([20, 30]);
    expect(res.messages[0].headers['message-id']).toEqual(['<m2@x.test>']);
  });

  it('move: refuses without MOVE and UIDPLUS, checks the destination, maps the new UID', async () => {
    const unsafe = stub({ count: 1, caps: ['IMAP4rev1'] });
    expect(await code(unsafe.backend.move(ref(10), 'Done'))).toBe('mailbox_refused');
    expect(unsafe.calls.some(c => c[0] === 'messageMove')).toBe(false);
    const s = stub({ count: 1 });
    expect(await code(s.backend.move(ref(10), 'Nowhere'))).toBe('folder_not_found');
    expect(await s.backend.move(ref(10), 'Done')).toEqual({ folder: 'Done', uidvalidity: 7, uid: 5 });
  });

  it('turns imapflow `false` answers into mailbox_refused', async () => {
    const s = stub({ count: 1 });
    expect(await code(s.backend.copy(ref(10), 'Done'))).toBe('mailbox_refused');
    expect(await code(s.backend.setFlags(ref(10), [], ['\\Flagged']))).toBe('mailbox_refused');
  });

  it('createFolder on an existing folder is a no-op; folders list maps flags', async () => {
    const s = stub();
    await expect(s.backend.createFolder('Done')).resolves.toBeUndefined();
    const f = await s.backend.listFolders({ counts: false });
    expect(f).toEqual([
      { path: 'INBOX', name: 'INBOX', delimiter: '/', special_use: '\\Inbox', selectable: true },
      { path: 'Junk', name: 'Junk', delimiter: '/', special_use: '\\Junk', selectable: false },
    ]);
  });

  it('is unusable after close and after the client drops; calls then fail without touching the client', async () => {
    const s = stub({ count: 1 });
    expect(s.backend.usable()).toBe(true);
    s.client.usable = false;
    expect(s.backend.usable()).toBe(false);
    expect(await code(s.backend.getSummary(ref(10)))).toBe('mailbox_unavailable');
    const t = stub();
    await t.backend.close();
    expect(t.calls.map(c => c[0])).toEqual(['logout', 'close']);
    expect(t.backend.usable()).toBe(false);
  });

  it('structureHasAttachment', () => {
    expect(structureHasAttachment(undefined)).toBeNull();
    expect(structureHasAttachment({ type: 'text/plain' })).toBe(false);
    expect(structureHasAttachment({ type: 'multipart/mixed', childNodes: [{ type: 'text/plain' }, { type: 'application/pdf', disposition: 'attachment' }] })).toBe(true);
    expect(structureHasAttachment({ type: 'multipart/mixed', childNodes: [{ type: 'message/rfc822' }] })).toBe(true);
    expect(structureHasAttachment({ type: 'image/png', parameters: { name: 'a.png' } })).toBe(true);
    expect(structureHasAttachment({ type: 'text/plain', disposition: 'inline', dispositionParameters: { filename: 'a.txt' } })).toBe(false);
  });
});
