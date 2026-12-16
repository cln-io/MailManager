/**
 * Listing and searching on a real Dovecot: newest first, keyset paging (before_uid) across pages, every filter
 * of MessageQuery, non-ASCII terms, an empty folder, and a folder of a few thousand messages (timed: the "very
 * large folders" gap of docs/LIVE-CHECK.md).
 */
import { afterAll, beforeAll, expect, it } from '@jest/globals';
import { describeIt } from './env.js';
import { build } from './helpers/mail.js';
import { append, resetUser, withRaw } from './helpers/raw.js';
import { ADMIN, alice, startIt, type ItStack } from './helpers/stack.js';
import type { MessageQuery } from '../../src/types.js';

let s: ItStack;

const day = (iso: string): Date => new Date(`${iso}T12:00:00Z`);

/** The search fixture: subject → how it was seeded. */
const SEARCH = [
  { subject: 'Quarterly report', from: 'Report Sender <reports@alpha.example.test>', to: 'team@it.example.test', text: 'The budget numbers are attached.', date: '2026-01-10', flags: [] as string[] },
  { subject: 'Invoice 42 overdue', from: 'billing@beta.example.test', to: 'finance@it.example.test', text: 'Payment is due today.', date: '2026-02-15', flags: ['\\Flagged'] },
  { subject: 'Grüße aus München – Prüfung', from: 'Jürgen Müller <juergen@gamma.example.test>', to: 'team@it.example.test', text: 'Straße, Größe und Maß.', date: '2026-03-20', flags: ['\\Seen'] },
  { subject: 'Needle exact', from: 'needle@delta.example.test', to: 'team@it.example.test', text: 'one', date: '2026-04-01', flags: ['\\Seen'], messageId: '<needle-1@it.example.test>' },
  { subject: 'Needle decoy', from: 'needle@delta.example.test', to: 'team@it.example.test', text: 'ten', date: '2026-04-02', flags: ['\\Seen'], messageId: '<needle-10@it.example.test>' },
];

async function subjects(q: Partial<MessageQuery>): Promise<string[]> {
  const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Search', limit: 50, ...q } as MessageQuery);
  return page.messages.map(m => m.subject);
}

describeIt('list and search on a real server', () => {
  beforeAll(async () => {
    await resetUser(alice());
    await withRaw(alice(), async c => {
      for (const f of ['Search', 'Paging', 'Empty', 'Big']) await c.mailboxCreate(f);
      for (const m of SEARCH) {
        const b = build({ subject: m.subject, from: m.from, to: m.to, text: m.text, date: day(m.date), ...(m.messageId ? { messageId: m.messageId } : {}) });
        await append(c, 'Search', b.raw, { flags: m.flags, date: day(m.date) });
      }
      for (let i = 1; i <= 25; i++) await append(c, 'Paging', build({ subject: `Page item ${i}`, from: i % 2 ? 'odd@pages.example.test' : 'even@pages.example.test' }).raw);
    });
    s = await startIt([{ id: 'acct', user: alice() }]);
  });
  afterAll(async () => { await s?.close(); });

  it('lists newest first (UIDs descending), with ids, summaries and flags from the server', async () => {
    const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Search', limit: 50 } as MessageQuery);
    expect(page.messages.map(m => m.subject)).toEqual(SEARCH.map(m => m.subject).reverse());
    expect(page.messages.every((m, i, a) => i === 0 || a[i - 1].ref.uid > m.ref.uid)).toBe(true);
    expect(page.next_before_uid).toBeNull();
    const muc = page.messages.find(m => m.subject.startsWith('Grüße'))!;
    expect(muc.from).toEqual([{ name: 'Jürgen Müller', address: 'juergen@gamma.example.test' }]);
    expect(muc).toMatchObject({ seen: true, flagged: false, has_attachments: false });
    expect(page.messages.find(m => m.subject.startsWith('Invoice'))).toMatchObject({ seen: false, flagged: true });
  });

  it('pages with before_uid across more than one page: no gap, no duplicate, strictly below the cursor', async () => {
    const seen: number[] = [];
    let before: number | undefined;
    let pages = 0;
    for (;;) {
      const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Paging', limit: 10, ...(before ? { before_uid: before } : {}) } as MessageQuery);
      pages++;
      if (before) expect(page.messages.every(m => m.ref.uid < before!)).toBe(true);
      seen.push(...page.messages.map(m => m.ref.uid));
      if (page.next_before_uid === null) break;
      before = page.next_before_uid;
    }
    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen);
  });

  it('pages a filtered search too (from, across pages)', async () => {
    const p1 = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Paging', limit: 5, from: 'odd@pages' } as MessageQuery);
    const p2 = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Paging', limit: 5, from: 'odd@pages', before_uid: p1.next_before_uid! } as MessageQuery);
    const p3 = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Paging', limit: 5, from: 'odd@pages', before_uid: p2.next_before_uid! } as MessageQuery);
    const all = [...p1.messages, ...p2.messages, ...p3.messages].map(m => m.subject);
    expect(all).toHaveLength(13);
    expect(all.every(x => Number(x.split(' ').pop()) % 2 === 1)).toBe(true);
    expect(p3.next_before_uid).toBeNull();
  });

  it('filter unseen', async () => {
    expect(await subjects({ unseen: true })).toEqual(['Invoice 42 overdue', 'Quarterly report']);
  });

  it('filter flagged', async () => {
    expect(await subjects({ flagged: true })).toEqual(['Invoice 42 overdue']);
  });

  it('filter from (address part and display name)', async () => {
    expect(await subjects({ from: 'billing@beta' })).toEqual(['Invoice 42 overdue']);
    expect(await subjects({ from: 'Report Sender' })).toEqual(['Quarterly report']);
  });

  it('filter to', async () => {
    expect(await subjects({ to: 'finance@it.example.test' })).toEqual(['Invoice 42 overdue']);
  });

  it('filter subject (case-insensitive substring)', async () => {
    expect(await subjects({ subject: 'QUARTERLY' })).toEqual(['Quarterly report']);
  });

  it('filter text (headers and body)', async () => {
    expect(await subjects({ text: 'budget numbers' })).toEqual(['Quarterly report']);
    expect(await subjects({ text: 'Payment is due' })).toEqual(['Invoice 42 overdue']);
  });

  it('filter since / before on the arrival day', async () => {
    expect(await subjects({ since: '2026-03-20' })).toEqual(['Needle decoy', 'Needle exact', 'Grüße aus München – Prüfung']);
    expect(await subjects({ before: '2026-02-15' })).toEqual(['Quarterly report']);
    expect(await subjects({ since: '2026-02-01', before: '2026-03-21' })).toEqual(['Grüße aus München – Prüfung', 'Invoice 42 overdue']);
  });

  it('filter message_id is exact (the server\'s substring HEADER search is verified on the envelope)', async () => {
    expect(await subjects({ message_id: '<needle-1@it.example.test>' })).toEqual(['Needle exact']);
    expect(await subjects({ message_id: 'needle-10@it.example.test' })).toEqual(['Needle decoy']);
    expect(await subjects({ message_id: '<needle-2@it.example.test>' })).toEqual([]);
  });

  it('non-ASCII search terms (subject, from display name, body text)', async () => {
    expect(await subjects({ subject: 'Grüße' })).toEqual(['Grüße aus München – Prüfung']);
    expect(await subjects({ subject: 'münchen' })).toEqual(['Grüße aus München – Prüfung']);
    expect(await subjects({ from: 'Jürgen' })).toEqual(['Grüße aus München – Prüfung']);
    expect(await subjects({ text: 'Straße' })).toEqual(['Grüße aus München – Prüfung']);
  });

  it('filters combine (AND)', async () => {
    expect(await subjects({ from: 'needle@delta', subject: 'decoy' })).toEqual(['Needle decoy']);
    expect(await subjects({ unseen: true, flagged: true })).toEqual(['Invoice 42 overdue']);
  });

  it('an empty folder lists nothing, with no cursor', async () => {
    const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Empty', limit: 50 } as MessageQuery);
    expect(page).toMatchObject({ folder: 'Empty', messages: [], next_before_uid: null });
    expect(page.uidvalidity).toBeGreaterThan(0);
  });

  it('a missing folder is folder_not_found', async () => {
    await expect(s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Does.Not.Exist', limit: 5 } as MessageQuery)).rejects.toMatchObject({ code: 'folder_not_found' });
  });

  it('a folder with a few thousand messages: first page, a narrow search, and a full keyset walk (timed)', async () => {
    const N = 3000;
    const t0 = Date.now();
    await withRaw(alice(), async c => {
      for (let i = 1; i <= N; i++) {
        await append(c, 'Big', build({ subject: i === 1234 ? 'The one needle in the big folder' : `Bulk ${i}`, text: `bulk body ${i}` }).raw);
      }
    });
    const seedMs = Date.now() - t0;

    let t = Date.now();
    const first = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Big', limit: 200 } as MessageQuery);
    const firstMs = Date.now() - t;
    expect(first.messages).toHaveLength(200);
    expect(first.messages[0].subject).toBe(`Bulk ${N}`);

    t = Date.now();
    const needle = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Big', limit: 50, subject: 'one needle' } as MessageQuery);
    const needleMs = Date.now() - t;
    expect(needle.messages.map(m => m.subject)).toEqual(['The one needle in the big folder']);

    t = Date.now();
    let count = 0;
    let before: number | undefined;
    let calls = 0;
    for (;;) {
      const page = await s.deps.mail.listMessages(ADMIN, 'acct', { folder: 'Big', limit: 200, ...(before ? { before_uid: before } : {}) } as MessageQuery);
      calls++;
      count += page.messages.length;
      if (page.next_before_uid === null) break;
      before = page.next_before_uid;
    }
    const walkMs = Date.now() - t;
    expect(count).toBe(N);
    process.stdout.write(`\nintegration timing (large folder, ${N} messages): seed by APPEND ${seedMs} ms; first page of 200 ${firstMs} ms; `
      + `narrow subject search ${needleMs} ms; full walk ${calls} pages ${walkMs} ms\n`);
  });
});
