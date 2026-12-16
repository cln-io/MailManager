/**
 * The pull flow of docs/INTEGRATING.md §2b on a real Dovecot, through the HTTP app: folder-status (UIDVALIDITY +
 * UIDNEXT) → messages?after_uid (oldest first, keyset next_after_uid) → raw bytes → move with expect_message_id.
 * Mail delivered while the walk runs is picked up by the next call from the cursor; nothing is listed twice, and
 * a missing folder is folder_not_found on both routes. Server state is read back through a raw connection.
 */
import { afterAll, beforeAll, expect, it } from '@jest/globals';
import request from 'supertest';
import { describeIt } from './env.js';
import { build } from './helpers/mail.js';
import { append, folderMessages, resetUser, status, withRaw } from './helpers/raw.js';
import { alice, startIt, type ItStack } from './helpers/stack.js';

let s: ItStack;
const auth = (): Record<string, string> => ({ Authorization: `Bearer ${s.apiKey('write')}` });

describeIt('the pull flow (after_uid, folder-status) on a real server', () => {
  beforeAll(async () => {
    await resetUser(alice());
    await withRaw(alice(), async c => {
      await c.mailboxCreate('Pull');
      await c.mailboxCreate('Pull.Done');
      for (let i = 1; i <= 7; i++) await append(c, 'Pull', build({ subject: `Pull ${i}`, messageId: `<pull-${i}@it.example.test>` }).raw);
    });
    s = await startIt([{ id: 'acct', user: alice(), allow_writes: true }]);
  });
  afterAll(async () => { await s?.close(); });

  it('folder-status equals the server STATUS', async () => {
    const r = await request(s.url).get('/api/v1/accounts/acct/folder-status').query({ folder: 'Pull' }).set(auth());
    expect(r.status).toBe(200);
    const raw = await withRaw(alice(), c => status(c, 'Pull'));
    expect(r.body).toEqual({ folder: 'Pull', uidvalidity: raw.uidValidity, uidnext: raw.uidNext, messages: 7 });
  });

  it('walks after_uid oldest first in pages, then picks up mail appended later from the cursor', async () => {
    const uids: number[] = [];
    let after = 0;
    let pages = 0;
    for (;;) {
      const r = await request(s.url).get('/api/v1/accounts/acct/messages').query({ folder: 'Pull', after_uid: after, limit: 3 }).set(auth());
      expect(r.status).toBe(200);
      expect(r.body.next_before_uid).toBeNull();
      pages++;
      for (const m of r.body.messages as Array<{ ref: { uid: number }; size: number; message_id: string }>) {
        expect(m.ref.uid).toBeGreaterThan(after);
        expect(m.size).toBeGreaterThan(0);
        uids.push(m.ref.uid);
      }
      if (r.body.messages.length > 0) after = uids[uids.length - 1];
      if (r.body.next_after_uid === null) break;
      expect(r.body.next_after_uid).toBe(after);
    }
    expect(pages).toBe(3);
    expect(uids).toHaveLength(7);
    expect([...uids].sort((a, b) => a - b)).toEqual(uids);

    // past the end: empty (the server's `n:*` names the highest UID even below n; the keyset stays strict)
    const empty = await request(s.url).get('/api/v1/accounts/acct/messages').query({ folder: 'Pull', after_uid: after }).set(auth());
    expect(empty.body).toMatchObject({ messages: [], next_after_uid: null });

    await withRaw(alice(), c => append(c, 'Pull', build({ subject: 'Pull late', messageId: '<pull-late@it.example.test>' }).raw));
    const late = await request(s.url).get('/api/v1/accounts/acct/messages').query({ folder: 'Pull', after_uid: after }).set(auth());
    expect(late.body.messages.map((m: { message_id: string }) => m.message_id)).toEqual(['<pull-late@it.example.test>']);
    const st = await request(s.url).get('/api/v1/accounts/acct/folder-status').query({ folder: 'Pull' }).set(auth());
    expect(st.body.uidnext).toBe(late.body.messages[0].ref.uid + 1);

    // raw bytes of the late one, then a move with expect_message_id; the source no longer lists it
    const id: string = late.body.messages[0].id;
    const raw = await request(s.url).get(`/api/v1/accounts/acct/messages/${id}/raw`).set(auth()).buffer(true)
      .parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(raw.status).toBe(200);
    expect(raw.body.length).toBe(late.body.messages[0].size);
    const mv = await request(s.url).post(`/api/v1/accounts/acct/messages/${id}/move`).set(auth())
      .send({ destination: 'Pull.Done', expect_message_id: '<pull-late@it.example.test>' });
    expect(mv.status).toBe(200);
    expect((await withRaw(alice(), c => folderMessages(c, 'Pull.Done'))).map(m => m.messageId)).toEqual(['<pull-late@it.example.test>']);
    const after2 = await request(s.url).get('/api/v1/accounts/acct/messages').query({ folder: 'Pull', after_uid: 0, limit: 50 }).set(auth());
    expect(after2.body.messages).toHaveLength(7);
  });

  it('a missing folder is folder_not_found on both routes', async () => {
    const a = await request(s.url).get('/api/v1/accounts/acct/folder-status').query({ folder: 'Nope' }).set(auth());
    expect({ status: a.status, error: a.body.error }).toEqual({ status: 404, error: 'folder_not_found' });
    const b = await request(s.url).get('/api/v1/accounts/acct/messages').query({ folder: 'Nope', after_uid: 0 }).set(auth());
    expect({ status: b.status, error: b.body.error }).toEqual({ status: 404, error: 'folder_not_found' });
  });
});
