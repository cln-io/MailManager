/**
 * Time-boxed mailbox traces (src/diagnose/trace.ts, the trace routes in src/diagnose/history-routes.ts): start /
 * stop / read, one per account, expiry, the event bound, what an event holds (operation, status, code, ms, bytes,
 * folder token, request id) and what it never holds (folder names, search strings, subjects, addresses,
 * credentials), the audit rows, the state field, the account creation filter and the access rules.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { memoryDatabases } from '../../src/db.js';
import { createTokenizer, installKey } from '../../src/diagnose/tokens.js';
import { createTraceStore, MAX_TRACE_EVENTS } from '../../src/diagnose/trace.js';
import { startHarness, type Harness } from '../helpers/app.js';

const FOLDER = 'Canary-Trace-Folder';
const SUBJECT = 'Canary trace subject';
const SENDER = 'canary-trace@sender.example.test';
const SEARCH = 'canary-search-term';

describe('trace store', () => {
  const tk = createTokenizer(installKey(memoryDatabases().config));
  it('records only for the traced account, until it expires; one per account', () => {
    const db = memoryDatabases().diag;
    let t = Date.parse('2026-12-01T10:00:00Z');
    const s = createTraceStore(db, () => tk, () => t);
    s.record({ account_id: 'soc', op: 'listMessages', ok: true, code: null, ms: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM imap_trace_events').get()).toEqual({ n: 0 });
    const tr = s.start('soc', 2, 'key:test-admin');
    expect(tr).toMatchObject({ account_id: 'soc', active: true, events: 0, expires_at: '2026-12-01T10:02:00.000Z' });
    expect(() => s.start('soc', 5, 'x')).toThrow();
    s.record({ account_id: 'soc', op: 'listMessages', ok: true, code: null, ms: 3, folder: FOLDER });
    s.record({ account_id: 'hr', op: 'listMessages', ok: true, code: null, ms: 3 });
    s.record({ account_id: 'soc', op: 'getRaw', ok: false, code: 'timeout', ms: 30000, folder: 'INBOX' });
    const ev = s.events(tr.id, 0, 100);
    expect(ev.map(e => [e.op, e.status, e.code])).toEqual([['listMessages', 'ok', null], ['getRaw', 'error', 'timeout']]);
    expect(ev[0].folder).toBe(tk.token('folder', FOLDER));
    t += 3 * 60_000;
    s.record({ account_id: 'soc', op: 'listMessages', ok: true, code: null, ms: 3 });
    expect(s.active('soc')).toBeNull();
    expect(s.latest('soc', '2000-01-01T00:00:00Z')).toMatchObject({ active: false, ended_at: '2026-12-01T10:02:00.000Z', events: 2 });
    expect(s.start('soc', 1, 'x').active).toBe(true); // a new one may start after the end
  });

  it('caps the events of one trace and counts the rest', () => {
    const db = memoryDatabases().diag;
    const s = createTraceStore(db, () => tk);
    const tr = s.start('soc', 5, 'x');
    for (let i = 0; i < MAX_TRACE_EVENTS + 3; i++) s.record({ account_id: 'soc', op: 'folderStatus', ok: true, code: null, ms: 1 });
    expect(s.active('soc')).toMatchObject({ id: tr.id, events: MAX_TRACE_EVENTS, dropped: 3 });
  });

  it('a running trace survives a restart; an overdue one is ended at its expiry', () => {
    const db = memoryDatabases().diag;
    let t = Date.parse('2026-12-01T10:00:00Z');
    createTraceStore(db, () => tk, () => t).start('soc', 10, 'x');
    createTraceStore(db, () => tk, () => t).start('hr', 1, 'x');
    t += 5 * 60_000;
    const again = createTraceStore(db, () => tk, () => t);
    expect(again.active('soc')).toMatchObject({ active: true });
    expect(again.active('hr')).toBeNull();
    expect(db.prepare("SELECT ended_at FROM imap_traces WHERE account_id = 'hr'").get()).toEqual({ ended_at: '2026-12-01T10:01:00.000Z' });
  });
});

describe('trace routes', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true' } });
    h.fake.addFolder('soc', FOLDER);
    h.fake.addMessage('soc', FOLDER, { from: SENDER, subject: SUBJECT, text: 'body canary' });
  });
  afterAll(async () => { await h.close(); });
  const api = (method: 'get' | 'post' | 'delete', path: string, key: Parameters<Harness['apiKey']>[0] = 'admin') =>
    request(h.url)[method](`/api/v1${path}`).set('Authorization', `Bearer ${h.apiKey(key)}`);

  it('start (audited), events from real mailbox calls, state shows it, stop (audited)', async () => {
    const start = await api('post', '/diagnose/accounts/soc/trace').send({ minutes: 5 });
    expect(start.status).toBe(201);
    expect(start.body.trace).toMatchObject({ account_id: 'soc', active: true, started_by: 'key:test-admin' });
    expect((await api('post', '/diagnose/accounts/soc/trace').send({ minutes: 5 })).body.error).toBe('conflict');

    const list = await api('get', `/accounts/soc/messages?folder=${encodeURIComponent(FOLDER)}&subject=${SEARCH}`);
    expect(list.status).toBe(200);
    const all = await api('get', `/accounts/soc/messages?folder=${encodeURIComponent(FOLDER)}`);
    const id = all.body.messages[0].id;
    await api('get', `/accounts/soc/messages/${encodeURIComponent(id)}/raw`);
    await api('get', '/accounts/hr/folders');

    const st = (await api('get', '/diagnose/state')).body.accounts.find((a: { id: string }) => a.id === 'soc');
    expect(st.trace).toMatchObject({ id: start.body.trace.id, events: expect.any(Number) });

    const got = await api('get', '/diagnose/accounts/soc/trace');
    expect(got.status).toBe(200);
    const ops = got.body.events.map((e: { op: string }) => e.op);
    expect(ops).toEqual(expect.arrayContaining(['listMessages', 'getRaw']));
    const raw = got.body.events.find((e: { op: string }) => e.op === 'getRaw');
    expect(raw).toMatchObject({ status: 'ok', bytes_in: expect.any(Number), folder: expect.stringMatching(/^folder-[0-9a-f]{8}$/), request_id: expect.stringMatching(/^req-/) });
    expect(got.body.events.every((e: { op: string }) => e.op !== 'listFolders')).toBe(true); // hr is not traced

    const text = got.text + JSON.stringify(h.deps.diag!.db.prepare('SELECT * FROM imap_trace_events').all()) + JSON.stringify(h.deps.diag!.db.prepare('SELECT * FROM imap_traces').all());
    for (const c of [FOLDER, SUBJECT, SENDER, SEARCH, 'body canary', 'imap.example.test']) expect(text).not.toContain(c);

    const stop = await api('delete', '/diagnose/accounts/soc/trace');
    expect(stop.status).toBe(200);
    expect(stop.body.trace.active).toBe(false);
    expect((await api('delete', '/diagnose/accounts/soc/trace')).status).toBe(404);
    const audit = (await api('get', '/audit?account=soc')).body.entries.map((e: { action: string; outcome: string }) => `${e.action}:${e.outcome}`);
    expect(audit).toEqual(expect.arrayContaining(['trace.start:ok', 'trace.start:error', 'trace.stop:ok']));
  });

  it('validation and access', async () => {
    expect((await api('post', '/diagnose/accounts/soc/trace').send({ minutes: 31 })).status).toBe(400);
    expect((await api('post', '/diagnose/accounts/soc/trace').send({ minutes: 0 })).status).toBe(400);
    expect((await api('post', '/diagnose/accounts/nope/trace').send({ minutes: 1 })).status).toBe(404);
    for (const m of ['get', 'post', 'delete'] as const) {
      expect((await api(m, '/diagnose/accounts/soc/trace', 'scopedAdmin').send({ minutes: 1 })).status).toBe(403);
      expect((await api(m, '/diagnose/accounts/soc/trace', 'write').send({ minutes: 1 })).status).toBe(403);
    }
  });

  it('a trace from before the account was re-created is not shown', async () => {
    await api('post', '/diagnose/accounts/hr/trace').send({ minutes: 1 });
    await api('delete', '/diagnose/accounts/hr/trace');
    // the same id, created anew (later created_at): the old trace is not this account's
    h.deps.diag!.db.prepare("UPDATE imap_traces SET started_at = '2000-01-01T00:00:00.000Z' WHERE account_id = 'hr'").run();
    expect((await api('get', '/diagnose/accounts/hr/trace')).body).toEqual({ trace: null, events: [], next_after_id: null });
  });
});
