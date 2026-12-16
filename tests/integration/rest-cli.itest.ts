/**
 * One happy-path walk over the real server through the HTTP app (supertest on the harness's listening URL) and
 * through the CLI's main(): account test → folders → messages list → get → move. Server state is read back
 * through a raw connection.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from '@jest/globals';
import fs from 'node:fs';
import request from 'supertest';
import { describeIt } from './env.js';
import { build } from './helpers/mail.js';
import { append, folderMessages, resetUser, withRaw } from './helpers/raw.js';
import { alice, startIt, type ItStack } from './helpers/stack.js';
import { main, type CliIo } from '../../src/cli/main.js';

let s: ItStack;
let seededId = '';

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''; let err = '';
  const io: CliIo = {
    env: { MAILMANAGER_URL: s.url, MAILMANAGER_TOKEN: s.apiKey('admin') },
    stdout: { write: c => { if (typeof c === 'string') out += c; }, isTTY: false, columns: 200 },
    stderr: { write: c => { err += c; } },
    stdinIsTTY: true,
    readStdin: async () => '',
    prompt: async () => 'n',
    readFile: p => fs.readFileSync(p, 'utf8'),
    writeFile: (p, b) => { fs.writeFileSync(p, b); },
    sleep: async () => {},
  };
  const code = await main(argv, io);
  return { code, out, err };
}

describeIt('REST and CLI over the real server', () => {
  beforeAll(async () => { s = await startIt([{ id: 'acct', user: alice() }]); });
  afterAll(async () => { await s?.close(); });
  beforeEach(async () => {
    await resetUser(alice());
    await withRaw(alice(), async c => {
      await c.mailboxCreate('Walk');
      await c.mailboxCreate('Walk.Done');
      const b = build({ subject: 'Walk-through message', messageId: '<walk-1@it.example.test>' });
      await append(c, 'Walk', b.raw);
    });
  });

  it('HTTP: test → folders → list → get → move', async () => {
    const auth = { Authorization: `Bearer ${s.apiKey('admin')}` };
    const test = await request(s.url).post('/api/v1/accounts/acct/test').set(auth);
    expect(test.status).toBe(200);
    expect(test.body).toMatchObject({ ok: true, stage: null });

    const folders = await request(s.url).get('/api/v1/accounts/acct/folders').query({ counts: 'true' }).set(auth);
    expect(folders.status).toBe(200);
    expect(folders.body.folders.find((f: { path: string }) => f.path === 'Walk.Done')).toMatchObject({ delimiter: '.', messages: 0 });

    const list = await request(s.url).get('/api/v1/accounts/acct/messages').query({ folder: 'Walk', limit: 10 }).set(auth);
    expect(list.status).toBe(200);
    expect(list.body.messages).toHaveLength(1);
    seededId = list.body.messages[0].id;

    const get = await request(s.url).get(`/api/v1/accounts/acct/messages/${seededId}`).query({ include: 'headers' }).set(auth);
    expect(get.status).toBe(200);
    expect(get.body).toMatchObject({ subject: 'Walk-through message', message_id: '<walk-1@it.example.test>' });

    const move = await request(s.url).post(`/api/v1/accounts/acct/messages/${seededId}/move`).set(auth)
      .send({ destination: 'Walk.Done', expect_message_id: '<walk-1@it.example.test>' });
    expect(move.status).toBe(200);
    expect(move.body.ok).toBe(true);
    expect(typeof move.body.new_id).toBe('string');

    const done = await withRaw(alice(), c => folderMessages(c, 'Walk.Done'));
    expect(done.map(m => m.messageId)).toEqual(['<walk-1@it.example.test>']);
    expect(await withRaw(alice(), c => folderMessages(c, 'Walk'))).toEqual([]);
    // The moved message is readable under its new id.
    const again = await request(s.url).get(`/api/v1/accounts/acct/messages/${move.body.new_id}`).set(auth);
    expect(again.status).toBe(200);
  });

  it('CLI main(): accounts test → folders → messages list → get → move', async () => {
    const test = await cli(['accounts', 'test', 'acct', '--json']);
    expect(test.code).toBe(0);
    expect(JSON.parse(test.out)).toMatchObject({ ok: true });

    const folders = await cli(['folders', 'acct', '--json']);
    expect(folders.code).toBe(0);
    expect(JSON.parse(folders.out).folders.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(['Walk', 'Walk.Done']));

    const list = await cli(['messages', 'list', 'acct', '--folder', 'Walk', '--json']);
    expect(list.code).toBe(0);
    const id: string = JSON.parse(list.out).messages[0].id;

    const get = await cli(['messages', 'get', 'acct', id]);
    expect(get.code).toBe(0);
    expect(get.out).toContain('Walk-through message');

    const move = await cli(['messages', 'move', 'acct', id, 'Walk.Done', '--yes', '--json']);
    expect({ code: move.code, err: move.err }).toEqual({ code: 0, err: '' });
    expect(JSON.parse(move.out).ok).toBe(true);
    expect((await withRaw(alice(), c => folderMessages(c, 'Walk.Done'))).map(m => m.messageId)).toEqual(['<walk-1@it.example.test>']);
  });
});
