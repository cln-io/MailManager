import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { SEED_PASSWORDS, startHarness, type Harness } from '../helpers/app.js';
import { allLogText, clearLogs } from '../helpers/logs.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

const as = (key: string) => ({
  get: (p: string) => request(h.url).get(p).set('Authorization', `Bearer ${key}`),
  post: (p: string, b?: object) => request(h.url).post(p).set('Authorization', `Bearer ${key}`).send(b ?? {}),
  patch: (p: string, b: object) => request(h.url).patch(p).set('Authorization', `Bearer ${key}`).send(b),
  del: (p: string) => request(h.url).delete(p).set('Authorization', `Bearer ${key}`),
});

const NEW = { id: 'legal', name: 'Legal', host: 'imap.example.test', username: 'legal@example.test' };

describe('accounts CRUD', () => {
  it('lists, gets with credential state, never returns a password', async () => {
    const admin = as(h.apiKey());
    const list = await admin.get('/api/v1/accounts');
    expect(list.body.accounts.map((a: { id: string }) => a.id)).toEqual(['hr', 'soc']);
    const one = await admin.get('/api/v1/accounts/soc');
    expect(one.body).toMatchObject({ account: { id: 'soc', allow_writes: true }, credential: 'found' });
    for (const pw of Object.values(SEED_PASSWORDS)) expect(JSON.stringify([list.body, one.body])).not.toContain(pw);
    expect((await admin.get('/api/v1/accounts/missing')).status).toBe(404);
  });

  it('creates (201), refuses a password field, a duplicate, an insecure TLS without the switch', async () => {
    const admin = as(h.apiKey());
    const r = await admin.post('/api/v1/accounts', NEW);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ account: { id: 'legal', port: 993, allow_writes: false }, credential: 'missing' });
    expect((await admin.post('/api/v1/accounts', NEW)).body.error).toBe('conflict');
    const pw = await admin.post('/api/v1/accounts', { ...NEW, id: 'legal2', password: 'hunter2' });
    expect(pw.status).toBe(400);
    expect(pw.body.message).not.toContain('password');
    expect((await admin.post('/api/v1/accounts', { ...NEW, id: 'legal3', tls_verify: false })).status).toBe(400);
    expect((await as(h.apiKey('write')).post('/api/v1/accounts', { ...NEW, id: 'legal4' })).status).toBe(403);
  });

  it('PATCH changes fields, drops the connection, audits; DELETE removes', async () => {
    const dropped: string[] = [];
    const orig = h.deps.mail.drop.bind(h.deps.mail);
    h.deps.mail.drop = async (id: string) => { dropped.push(id); await orig(id); };
    const admin = as(h.apiKey());
    const r = await admin.patch('/api/v1/accounts/hr', { allow_writes: true, name: 'HR' });
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ allow_writes: true, name: 'HR' });
    expect((await admin.patch('/api/v1/accounts/hr', {})).status).toBe(400);
    expect((await admin.del('/api/v1/accounts/hr')).body).toEqual({ ok: true });
    expect((await admin.del('/api/v1/accounts/hr')).status).toBe(404);
    expect(dropped).toEqual(['hr', 'hr']);
    const actions = h.deps.audit.list({ limit: 10 }).map(e => `${e.action}:${e.outcome}`);
    expect(actions).toEqual(['account.delete:ok', 'account.update:ok']);
  });

  it('logs no host, user name or password', async () => {
    clearLogs();
    await as(h.apiKey()).post('/api/v1/accounts', NEW);
    await as(h.apiKey()).patch('/api/v1/accounts/legal', { username: 'other@example.test' });
    const text = allLogText();
    expect(text).not.toMatch(/imap\.example\.test|legal@example\.test|other@example\.test/);
  });
});

describe('a restricted admin (account allow list)', () => {
  it('may not create, delete, or change where an account connects', async () => {
    const ra = as(h.apiKey('scopedAdmin'));
    for (const r of [
      await ra.post('/api/v1/accounts', { ...NEW, id: 'soc2' }),
      await ra.del('/api/v1/accounts/soc'),
      await ra.patch('/api/v1/accounts/soc', { host: 'imap2.example.test' }),
      await ra.patch('/api/v1/accounts/soc', { username: 'hr@example.test' }),
      await ra.patch('/api/v1/accounts/soc', { port: 143 }),
      await ra.patch('/api/v1/accounts/soc', { tls: 'starttls' }),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ error: 'forbidden', message: 'creating an account or changing where it connects needs an admin without an account restriction', retryable: false, request_id: expect.stringMatching(/^req-[0-9a-f]{16}$/) });
    }
    expect(h.deps.accounts.get('soc')).toMatchObject({ host: 'imap.example.test', username: 'soc@example.test' });
  });

  it('may change name / enabled / allow_writes / poll interval of its own account only', async () => {
    const ra = as(h.apiKey('scopedAdmin'));
    const r = await ra.patch('/api/v1/accounts/soc', { name: 'SOC box', enabled: false, allow_writes: false, poll_interval_sec: 120 });
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ name: 'SOC box', enabled: false, poll_interval_sec: 120 });
    expect((await ra.patch('/api/v1/accounts/hr', { name: 'x' })).status).toBe(403);
  });

  it('sees only its accounts in list, get, status and audit', async () => {
    await as(h.apiKey()).patch('/api/v1/accounts/hr', { name: 'HR 2' });
    await as(h.apiKey()).patch('/api/v1/accounts/soc', { name: 'SOC 2' });
    h.deps.audit.begin({ principal: null, via: 'rest', action: 'system.thing', accountId: null, args: {} }).done('ok');
    const ra = as(h.apiKey('scopedAdmin'));
    expect((await ra.get('/api/v1/accounts')).body.accounts.map((a: { id: string }) => a.id)).toEqual(['soc']);
    expect((await ra.get('/api/v1/accounts/hr')).status).toBe(403);
    expect((await ra.get('/api/v1/status')).body.accounts.map((a: { id: string }) => a.id)).toEqual(['soc']);
    const audit = await ra.get('/api/v1/audit');
    expect(audit.status).toBe(200);
    expect(audit.body.entries.map((e: { account_id: string | null }) => e.account_id)).toEqual(['soc']);
    expect((await ra.get('/api/v1/audit?account=hr')).status).toBe(403);
    const full = await as(h.apiKey()).get('/api/v1/audit');
    expect(full.body.entries.map((e: { account_id: string | null }) => e.account_id)).toEqual([null, 'soc', 'hr']);
  });
});

describe('GET /api/v1/status', () => {
  it('reports switches, accounts with connection state and the rule engine', async () => {
    const r = await as(h.apiKey('read')).get('/api/v1/status');
    expect(r.status).toBe(200);
    expect(r.body.switches).toEqual({ writes_enabled: false, rules_enabled: false, mcp_enabled: false, ui_enabled: false, pgp_enabled: false, webhooks_enabled: false });
    expect(r.body.accounts).toHaveLength(2);
    expect(r.body.accounts[0]).toMatchObject({ id: 'hr', connected: false });
    expect(r.body.rules).toMatchObject({ enabled: false, running: false });
  });
});
