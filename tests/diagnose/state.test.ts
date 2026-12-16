/**
 * GET /api/v1/diagnose/state (src/diagnose/state.ts): connection health per account, per-folder progress of the rule
 * engine and the webhook watcher as keyed folder tokens, the outbox, the process, every section's summary and
 * next_step; the scoped form for a caller limited to accounts; the per-install keyed tokens (src/diagnose/tokens.ts);
 * and the privacy canary (no folder name, host or user name in the answer).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { memoryDatabases } from '../../src/db.js';
import { createTokenizer, installKey } from '../../src/diagnose/tokens.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';

const SECRET_FOLDER = 'Canary-Folder-Payroll';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ env: { MAILMANAGER_RULES_ENABLED: 'true', MAILMANAGER_WRITES_ENABLED: 'true' } });
  h.fake.addFolder('soc', SECRET_FOLDER);
  h.deps.rules.create('soc', { name: 'watch', folder: SECRET_FOLDER, match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'x' }] }, actions: [{ type: 'mark_seen' }] });
  h.fake.addMessage('soc', SECRET_FOLDER, { from: 'a@sender.example.test', subject: 'one', text: 'x' });
  await h.deps.engine!.pollAccount('soc'); // creates the cursor at the top
  h.fake.addMessage('soc', SECRET_FOLDER, { from: 'a@sender.example.test', subject: 'two', text: 'x' });
  h.fake.addMessage('soc', SECRET_FOLDER, { from: 'a@sender.example.test', subject: 'three', text: 'x' });
  // a status-only look: the engine sees UIDNEXT but does not move the cursor (no poll)
});
afterAll(async () => { await h.close(); });

const get = (key: Parameters<Harness['apiKey']>[0] = 'admin') => request(h.url).get('/api/v1/diagnose/state').set('Authorization', `Bearer ${h.apiKey(key)}`);

describe('GET /diagnose/state', () => {
  it('answers every section with summary and next_step', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    for (const k of ['process', 'rules', 'watcher', 'sender', 'diagnostics']) {
      expect(typeof r.body[k].summary).toBe('string');
      expect(r.body[k].next_step === null || typeof r.body[k].next_step === 'string').toBe(true);
    }
    expect(r.body.summary).toMatch(/account\(s\)/);
    expect(r.body.process).toMatchObject({ pid: process.pid, memory_mib: { rss: expect.any(Number) }, open_mailbox_connections: expect.any(Number) });
    expect(r.body.rules).toMatchObject({ enabled: true, tick_ms: expect.any(Number) });
    expect(r.body.accounts.map((a: { id: string }) => a.id).sort()).toEqual(['hr', 'soc']);
  });

  it('shows the folder as a keyed token with cursor, UIDNEXT and lag', async () => {
    await h.deps.engine!.pollAccount('soc'); // handles the two new messages
    h.fake.addMessage('soc', SECRET_FOLDER, { from: 'a@sender.example.test', subject: 'four', text: 'x' });
    const r = await get();
    const soc = r.body.accounts.find((a: { id: string }) => a.id === 'soc');
    expect(soc.rules.folders).toHaveLength(1);
    const f = soc.rules.folders[0];
    expect(f.folder).toMatch(/^folder-[0-9a-f]{8}$/);
    expect(f).toMatchObject({ cursor_uid: expect.any(Number), uidnext: expect.any(Number), lag: 0, last_poll_at: expect.any(String), last_code: null });
    expect(soc.connection).toMatchObject({ consecutive_failures: 0, last_ok_at: expect.any(String) });
  });

  it('a failing account: state failing, failures in a row, code, and a next step', async () => {
    h.fake.failNext('soc', 'mailbox_auth_failed'); // not mailbox_unavailable: a read retries that once on a fresh connection
    await h.deps.engine!.pollAccount('soc');
    const r = await get();
    const soc = r.body.accounts.find((a: { id: string }) => a.id === 'soc');
    expect(soc.connection).toMatchObject({ state: 'failing', consecutive_failures: 1, last_error_code: 'mailbox_auth_failed', last_error_at: expect.any(String) });
    expect(soc.next_step).toMatch(/diagnose\/network/);
    expect(soc.rules.folders[0].last_code).toBe('mailbox_auth_failed');
    expect(r.body.next_step).toMatch(/account soc/);
    await h.deps.engine!.pollAccount('soc');
    const again = (await get()).body.accounts.find((a: { id: string }) => a.id === 'soc');
    expect(again.connection.consecutive_failures).toBe(0);
  });

  it('never names a folder, host or user name', async () => {
    const text = JSON.stringify((await get()).body);
    expect(text).not.toContain(SECRET_FOLDER);
    expect(text).not.toContain(HOST);
    expect(text).not.toContain('imap.example.test');
    expect(text).not.toContain('INBOX');
  });

  it('a caller limited to accounts sees its accounts only and no instance section', async () => {
    const r = await get('scopedAdmin');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ scoped: true, process: null, rules: null, watcher: null, sender: null, diagnostics: null });
    expect(r.body.accounts.map((a: { id: string }) => a.id)).toEqual(['soc']);
    expect((await get('write')).status).toBe(403);
  });
});

describe('keyed tokens', () => {
  it('one install key per config.db, the same tokens after a reopen, different per install', () => {
    const a = memoryDatabases().config;
    const k1 = installKey(a);
    const k2 = installKey(a);
    expect(k1.stable).toBe(true);
    expect(k1.key.equals(k2.key)).toBe(true);
    const t1 = createTokenizer(k1).token('host', 'Mail.Example.Test');
    expect(createTokenizer(k2).token('host', 'mail.example.test')).toBe(t1);
    expect(t1).toMatch(/^host-[0-9a-f]{8}$/);
    const other = createTokenizer(installKey(memoryDatabases().config)).token('host', 'mail.example.test');
    expect(other).not.toBe(t1);
    expect(createTokenizer(k1).token('folder', 'mail.example.test')).not.toBe(t1.replace('host', 'folder'));
  });

  it('read-only (no write): a per-run key, marked not stable', () => {
    const db = memoryDatabases().config;
    const k = installKey(db, false);
    expect(k.stable).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'diag_token_key'").get()).toEqual({ n: 0 });
  });

  it('the legend lists what the tokenizer produced', () => {
    const tk = createTokenizer(installKey(memoryDatabases().config));
    const t = tk.token('user', 'Someone@Example.Test');
    expect(tk.legend()).toEqual([{ token: t, class: 'user', value: 'someone@example.test' }]);
  });
});
