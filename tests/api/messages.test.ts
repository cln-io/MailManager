import { afterEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { SEED_PASSWORDS, startHarness, type Harness } from '../helpers/app.js';
import { allLogText, clearLogs } from '../helpers/logs.js';

let h: Harness;
afterEach(async () => { await h?.close(); });

const authed = (method: 'get' | 'post', path: string, key: string) => request(h.url)[method](path).set('Authorization', `Bearer ${key}`);

function seed(): string {
  const ref = h.fake.addMessage('soc', 'INBOX', {
    from: 'Sender <sender@example.test>', to: 'soc@example.test', subject: 'Invoice overdue',
    text: 'Please pay', html: '<p>Please <b>pay</b></p>', headers: { 'Message-ID': '<m1@example.test>' },
    attachments: [{ filename: '../../evil<script>.html', content: '<script>alert(1)</script>', contentType: 'text/html' }],
  });
  return encodeMessageId(ref);
}

describe('folders and messages (reads)', () => {
  it('lists folders and messages newest first, gets a parsed message', async () => {
    h = await startHarness();
    h.fake.addFolder('soc', 'Archive');
    const id = seed();
    h.fake.addMessage('soc', 'INBOX', { from: 'b@example.test', subject: 'second' });
    const key = h.apiKey('read');
    const folders = await authed('get', '/api/v1/accounts/soc/folders?counts=true', key);
    expect(folders.status).toBe(200);
    expect(folders.body.folders.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(['INBOX', 'Archive']));
    const list = await authed('get', '/api/v1/accounts/soc/messages?limit=10', key);
    expect(list.status).toBe(200);
    expect(list.body.messages.map((m: { subject: string }) => m.subject)).toEqual(['second', 'Invoice overdue']);
    const one = await authed('get', `/api/v1/accounts/soc/messages/${id}?include=html,headers`, key);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id, subject: 'Invoice overdue', message_id: '<m1@example.test>' });
    expect(typeof one.body.html).toBe('string');
    expect(one.body.attachments).toHaveLength(1);
  });

  it('validates queries and maps mailbox errors to the error shape', async () => {
    h = await startHarness();
    const key = h.apiKey('read');
    for (const q of ['limit=0', 'limit=201', 'unseen=maybe', 'since=yesterday', 'bogus=1', 'limit=1&limit=2']) {
      const r = await authed('get', `/api/v1/accounts/soc/messages?${q}`, key);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_argument');
    }
    expect((await authed('get', '/api/v1/accounts/soc/messages/not-an-id', key)).status).toBe(400);
    expect((await authed('get', '/api/v1/accounts/nope/messages', key)).body.error).toBe('account_not_found');
    h.fake.failNext('soc', 'mailbox_unavailable');
    const r = await authed('get', '/api/v1/accounts/soc/messages', key);
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ error: 'mailbox_unavailable', retryable: true });
  });

  it('after_uid lists oldest first with a next_after_uid cursor (the pull flow), and folder-status answers the cursor check', async () => {
    h = await startHarness();
    const refs = [1, 2, 3, 4, 5].map(i => h.fake.addMessage('soc', 'INBOX', { from: 'p@example.test', subject: `pull ${i}`, headers: { 'Message-ID': `<pull-${i}@example.test>` } }));
    const key = h.apiKey('read');
    const first = await authed('get', '/api/v1/accounts/soc/messages?after_uid=0&limit=2', key);
    expect(first.status).toBe(200);
    expect(first.body.messages.map((m: { subject: string }) => m.subject)).toEqual(['pull 1', 'pull 2']);
    expect(first.body).toMatchObject({ folder: 'INBOX', uidvalidity: refs[0].uidvalidity, next_before_uid: null, next_after_uid: refs[1].uid });
    expect(first.body.messages[0]).toMatchObject({ message_id: '<pull-1@example.test>', size: expect.any(Number), ref: { uid: refs[0].uid } });
    const seen: number[] = [];
    let after = 0;
    for (let guard = 0; guard < 10; guard++) {
      const page = await authed('get', `/api/v1/accounts/soc/messages?after_uid=${after}&limit=2`, key);
      for (const m of page.body.messages as Array<{ ref: { uid: number } }>) seen.push(m.ref.uid);
      if (page.body.next_after_uid === null) break;
      after = page.body.next_after_uid;
    }
    expect(seen).toEqual(refs.map(r => r.uid));
    // strictly above the cursor, and an empty page past the end
    const tail = await authed('get', `/api/v1/accounts/soc/messages?after_uid=${refs[4].uid}`, key);
    expect(tail.body).toMatchObject({ messages: [], next_after_uid: null });
    // filters still apply in ascending mode
    const one = await authed('get', `/api/v1/accounts/soc/messages?after_uid=0&message_id=${encodeURIComponent('<pull-3@example.test>')}`, key);
    expect(one.body.messages.map((m: { subject: string }) => m.subject)).toEqual(['pull 3']);
    // the descending reply carries no next_after_uid
    expect((await authed('get', '/api/v1/accounts/soc/messages?limit=2', key)).body).not.toHaveProperty('next_after_uid');
    for (const q of ['after_uid=-1', 'after_uid=x', 'after_uid=1&before_uid=5', 'after_uid=4294967296']) {
      const r = await authed('get', `/api/v1/accounts/soc/messages?${q}`, key);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_argument');
    }
    const st = await authed('get', '/api/v1/accounts/soc/folder-status?folder=INBOX', key);
    expect(st.status).toBe(200);
    expect(st.body).toEqual({ folder: 'INBOX', uidvalidity: refs[0].uidvalidity, uidnext: refs[4].uid + 1, messages: 5 });
    expect((await authed('get', '/api/v1/accounts/soc/folder-status', key)).body.folder).toBe('INBOX');
    expect((await authed('get', '/api/v1/accounts/soc/folder-status?folder=Nope', key)).body.error).toBe('folder_not_found');
    expect((await authed('get', '/api/v1/accounts/soc/folder-status?bogus=1', key)).status).toBe(400);
    expect((await authed('get', '/api/v1/accounts/hr/folder-status', h.apiKey('scoped'))).status).toBe(403);
  });

  it('a scoped key cannot read another account', async () => {
    h = await startHarness();
    expect((await authed('get', '/api/v1/accounts/hr/messages', h.apiKey('scoped'))).status).toBe(403);
    expect((await authed('get', '/api/v1/accounts/soc/messages', h.apiKey('scoped'))).status).toBe(200);
  });

  it('raw and attachment downloads are attachments, nosniff, never text/html; audited', async () => {
    h = await startHarness();
    const id = seed();
    const key = h.apiKey('read');
    const raw = await authed('get', `/api/v1/accounts/soc/messages/${id}/raw`, key).buffer(true);
    expect(raw.status).toBe(200);
    expect(raw.headers['content-type']).toMatch(/^message\/rfc822/);
    expect(raw.headers['content-disposition']).toMatch(/^attachment; filename="message\.eml"/);
    expect(raw.headers['x-content-type-options']).toBe('nosniff');
    const att = await authed('get', `/api/v1/accounts/soc/messages/${id}/attachments/0`, key).buffer(true);
    expect(att.status).toBe(200);
    expect(att.headers['content-type']).toBe('application/octet-stream');
    expect(att.headers['content-disposition']).toMatch(/^attachment; filename="evil_script_\.html"/);
    expect(att.headers['content-disposition']).not.toMatch(/\.\.\//);
    expect(att.headers['x-content-type-options']).toBe('nosniff');
    expect((await authed('get', `/api/v1/accounts/soc/messages/${id}/attachments/x`, key)).status).toBe(400);
    const actions = h.deps.audit.list({ limit: 10 }).map(e => e.action);
    expect(actions).toEqual(expect.arrayContaining(['message.raw', 'message.attachment']));
  });
});

describe('writes', () => {
  it('with the global switch off every write is 403 writes_disabled', async () => {
    h = await startHarness();
    const id = seed();
    const key = h.apiKey('write');
    const r = await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, key).send({ destination: 'Archive' });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'writes_disabled', message: expect.any(String), retryable: false, request_id: expect.stringMatching(/^req-[0-9a-f]{16}$/) });
    expect((await authed('post', '/api/v1/accounts/soc/folders', key).send({ path: 'New' })).body.error).toBe('writes_disabled');
    expect((await authed('post', `/api/v1/accounts/soc/messages/${id}/flags`, key).send({ add: ['\\Seen'] })).body.error).toBe('writes_disabled');
  });

  it('an account without allow_writes is 403 account_writes_disabled', async () => {
    h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true' } });
    const ref = h.fake.addMessage('hr', 'INBOX', { from: 'a@example.test', subject: 's' });
    const r = await authed('post', `/api/v1/accounts/hr/messages/${encodeMessageId(ref)}/move`, h.apiKey('write')).send({ destination: 'Archive' });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('account_writes_disabled');
  });

  it('moves, copies and flags through the fake; a role-read caller is refused; bodies are validated', async () => {
    h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true' } });
    h.fake.addFolder('soc', 'Archive');
    const id = seed();
    const key = h.apiKey('write');
    expect((await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, h.apiKey('read')).send({ destination: 'Archive' })).status).toBe(403);
    expect((await authed('post', `/api/v1/accounts/soc/messages/${id}/flags`, key).send({})).status).toBe(400);
    expect((await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, key).send({ destination: 'Archive', extra: 1 })).status).toBe(400);
    const changed = await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, key).send({ destination: 'Archive', expect_message_id: '<other@example.test>' });
    expect(changed.status).toBe(409);
    expect(changed.body.error).toBe('message_changed');
    const flags = await authed('post', `/api/v1/accounts/soc/messages/${id}/flags`, key).send({ add: ['\\Flagged'] });
    expect(flags.body).toMatchObject({ ok: true });
    const copy = await authed('post', `/api/v1/accounts/soc/messages/${id}/copy`, key).send({ destination: 'Archive' });
    expect(copy.status).toBe(200);
    const move = await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, key).send({ destination: 'Archive', expect_message_id: '<m1@example.test>' });
    expect(move.status).toBe(200);
    expect(move.body).toMatchObject({ ok: true, new_id: expect.stringMatching(/^m_/) });
    expect(h.fake.messages('soc', 'INBOX')).toHaveLength(0);
    expect(h.fake.messages('soc', 'Archive')).toHaveLength(2);
    expect((await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, key).send({ destination: 'Archive' })).body.error).toBe('message_not_found');
  });

  it('subject-prefix: role write, validated body, dry run, the change, the no-op, partial_write; never logs the prefix', async () => {
    h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true' } });
    const id = seed();
    const key = h.apiKey('write');
    const url = `/api/v1/accounts/soc/messages/${id}/subject-prefix`;
    clearLogs();
    expect((await authed('post', url, h.apiKey('read')).send({ prefix: '[CANARY-PFX]' })).status).toBe(403);
    for (const bad of [{}, { prefix: '' }, { prefix: 'x'.repeat(41) }, { prefix: '[X]', extra: 1 }, { prefix: 'a\r\nBcc: x@example.test' }, { prefix: '[X]', expect_sha256: 'nope' }, { prefix: '[X]', dry_run: 'yes' }]) {
      const r = await authed('post', url, key).send(bad);
      expect([r.status, r.body.error]).toEqual([400, 'invalid_argument']);
    }
    const changed = await authed('post', url, key).send({ prefix: '[CANARY-PFX]', expect_message_id: '<other@example.test>' });
    expect([changed.status, changed.body.error]).toEqual([409, 'message_changed']);
    const plan = await authed('post', url, key).send({ prefix: '[CANARY-PFX]', dry_run: true });
    expect(plan.status).toBe(200);
    expect(plan.body).toEqual({ ok: true, changed: true, dry_run: true, new_id: null, folder: 'INBOX', uidvalidity: expect.any(Number), uid: null, size: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), recovered: false });
    expect(h.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['Invoice overdue']);
    const wrong = await authed('post', url, key).send({ prefix: '[CANARY-PFX]', expect_sha256: 'a'.repeat(64) });
    expect([wrong.status, wrong.body.error]).toEqual([409, 'conflict']);

    h.fake.failNextReplaceRemoval('soc');
    const half = await authed('post', url, key).send({ prefix: '[CANARY-PFX]', expect_sha256: plan.body.sha256 });
    expect(half.status).toBe(502);
    expect(half.body).toMatchObject({ error: 'partial_write', retryable: true });
    expect(h.fake.messages('soc', 'INBOX')).toHaveLength(2);

    const done = await authed('post', url, key).send({ prefix: '[CANARY-PFX]', expect_sha256: plan.body.sha256, expect_message_id: '<m1@example.test>' });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ ok: true, changed: true, dry_run: false, new_id: expect.stringMatching(/^m_/), uid: expect.any(Number), size: plan.body.size, sha256: plan.body.sha256, recovered: true });
    expect(h.fake.messages('soc', 'INBOX').map(m => m.subject)).toEqual(['[CANARY-PFX] Invoice overdue']);
    expect((await authed('post', url, key).send({ prefix: '[CANARY-PFX]' })).body.error).toBe('message_not_found');
    const again = await authed('post', `/api/v1/accounts/soc/messages/${done.body.new_id}/subject-prefix`, key).send({ prefix: '[CANARY-PFX]' });
    expect(again.body).toMatchObject({ ok: true, changed: false, new_id: done.body.new_id, uid: done.body.uid });
    const rows = h.deps.audit.list({ limit: 20 }).filter(e => e.action === 'message.subject_prefix').map(e => e.outcome).sort();
    expect(rows).toEqual(['error', 'ok', 'refused', 'refused']);     // message_changed + conflict; the role refusal is the route's
    expect(allLogText()).not.toContain('CANARY-PFX');
  });

  it('logs no subject, address, folder name or password', async () => {
    h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true' } });
    h.fake.addFolder('soc', 'Very-Private-Folder');
    clearLogs();
    const id = seed();
    const key = h.apiKey('write');
    await authed('get', `/api/v1/accounts/soc/messages/${id}`, key);
    await authed('post', `/api/v1/accounts/soc/messages/${id}/move`, key).send({ destination: 'Very-Private-Folder' });
    const text = allLogText();
    for (const s of ['Invoice overdue', 'sender@example.test', 'Very-Private-Folder', ...Object.values(SEED_PASSWORDS)]) expect(text).not.toContain(s);
  });
});
