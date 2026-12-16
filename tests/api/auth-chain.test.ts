import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { startHarness, type Harness } from '../helpers/app.js';
import { accessClaims, API_AUDIENCE, mint } from '../helpers/jwks.js';
import { allLogText, capturedLogs, clearLogs } from '../helpers/logs.js';

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

const get = (path: string, bearer?: string) => {
  const r = request(h.url).get(path);
  return bearer ? r.set('Authorization', `Bearer ${bearer}`) : r;
};

describe('GET /healthz', () => {
  it('is public and says nothing private', async () => {
    const r = await request(h.url).get('/healthz');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ok', configured: true, switches: { writes_enabled: false, rules_enabled: false, mcp_enabled: false } });
    expect(JSON.stringify(r.body)).not.toMatch(/example\.test|soc/);
  });

  it('names where the source code can be had (AGPL-3.0 section 13): the package repository by default', async () => {
    const r = await request(h.url).get('/healthz');
    expect(r.body.source).toBe('https://github.com/cln-io/MailManager');
    const st = await request(h.url).get('/api/v1/status').set('Authorization', `Bearer ${h.apiKey('read')}`);
    expect(st.body.source).toBe('https://github.com/cln-io/MailManager');
  });

  it('MAILMANAGER_SOURCE_URL replaces it; a value that is not an http(s) URL is a configuration error and never shown', async () => {
    const own = await startHarness({ env: { MAILMANAGER_SOURCE_URL: 'https://git.example.test/fork/mailmanager' } });
    try {
      const r = await request(own.url).get('/healthz');
      expect(r.body).toMatchObject({ configured: true, source: 'https://git.example.test/fork/mailmanager' });
    } finally { await own.close(); }
    const bad = await startHarness({ env: { MAILMANAGER_SOURCE_URL: 'javascript:alert(1)' } });
    try {
      const r = await request(bad.url).get('/healthz');
      expect(r.body).toMatchObject({ configured: false, source: 'https://github.com/cln-io/MailManager' });
    } finally { await bad.close(); }
  });
});

describe('the /api auth chain', () => {
  it('no bearer, a non-bearer header, an unknown API key, a bad JWT: 401 with the error shape', async () => {
    for (const r of [
      await get('/api/v1/accounts'),
      await request(h.url).get('/api/v1/accounts').set('Authorization', 'Basic dXNlcjpwYXNz'),
      await get('/api/v1/accounts', 'mm_' + 'z'.repeat(40)),
      await get('/api/v1/accounts', 'not.a.jwt'),
    ]) {
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: 'unauthorized', message: expect.any(String), retryable: false, request_id: expect.stringMatching(/^req-[0-9a-f]{16}$/) });
    }
  });

  it('a value starting with mm_ is never tried as a JWT (a JWT-shaped mm_ value stays an unknown key)', async () => {
    clearLogs();
    const r = await get('/api/v1/accounts', `mm_${await h.tokenFor('admin')}`);
    expect(r.status).toBe(401);
    expect(allLogText()).toMatch(/unknown API key/);
  });

  it('a valid token in none of the groups is 403; a token for another audience is 401', async () => {
    expect((await get('/api/v1/accounts', await h.tokenFor({ groups: ['strangers'] }))).status).toBe(403);
    expect((await get('/api/v1/accounts', await mint(h.keys.rsa, accessClaims({ aud: 'https://other.example.test', groups: ['mm-admin'] })))).status).toBe(401);
    expect((await get('/api/v1/accounts', await mint(h.keys.rsa, accessClaims({ aud: API_AUDIENCE, groups: ['mm-read'] })))).status).toBe(200);
  });

  it('roles gate routes: read cannot write, write cannot administer', async () => {
    const read = await h.tokenFor('read');
    const write = await h.tokenFor('write');
    expect((await get('/api/v1/accounts', read)).status).toBe(200);
    const r = await request(h.url).post('/api/v1/accounts/soc/folders').set('Authorization', `Bearer ${read}`).send({ path: 'X' });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('forbidden');
    expect((await get('/api/v1/audit', write)).status).toBe(403);
    expect((await get('/api/v1/audit', h.apiKey('read'))).status).toBe(403);
    expect((await get('/api/v1/audit', h.apiKey('admin'))).status).toBe(200);
  });

  it('identity headers of a gateway grant nothing', async () => {
    const r = await request(h.url).get('/api/v1/audit').set('Authorization', `Bearer ${await h.tokenFor('read')}`)
      .set('X-Authentik-Groups', 'mm-admin').set('X-Authentik-Username', 'root');
    expect(r.status).toBe(403);
  });

  it('a Host outside the allow list is 403', async () => {
    const r = await get('/api/v1/accounts', h.apiKey()).set('Host', 'evil.example.test');
    expect(r.status).toBe(403);
    expect((await get('/api/v1/accounts', h.apiKey()).set('Host', 'mailmanager.example.test')).status).toBe(200);
  });

  it('an unknown API path and an unknown path answer the JSON 404 shape', async () => {
    expect((await get('/api/v1/nope', h.apiKey())).body).toEqual({ error: 'not_found', message: expect.any(String), retryable: false, request_id: expect.stringMatching(/^req-[0-9a-f]{16}$/) });
    expect((await request(h.url).get('/nope')).status).toBe(404);
  });

  it('logs one access line with the route template, never the token or query values', async () => {
    clearLogs();
    const token = await h.tokenFor('read');
    await get('/api/v1/accounts/soc/messages?subject=Quarterly-Secret-Plan', token);
    const access = capturedLogs().filter(l => l.ch === 'api' && l.msg === 'request');
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ method: 'GET', route: '/api/v1/accounts/:id/messages', caller: 'u-123' });
    expect(allLogText()).not.toContain('alice');
    const text = allLogText();
    expect(text).not.toContain(token);
    expect(text).not.toContain('Quarterly-Secret-Plan');
    await get('/api/v1/accounts', h.apiKey('write'));
    expect(allLogText()).not.toContain(h.apiKey('write'));
  });

  it('a JSON body is refused before auth is passed, and a non-JSON body after', async () => {
    const r = await request(h.url).post('/api/v1/accounts').set('Content-Type', 'application/json').send('{bad');
    expect(r.status).toBe(401);
    const r2 = await request(h.url).post('/api/v1/accounts').set('Authorization', `Bearer ${h.apiKey()}`).set('Content-Type', 'application/json').send('{bad');
    expect(r2.status).toBe(400);
    expect(r2.body.error).toBe('invalid_argument');
  });
});

describe('configuration and rate limit', () => {
  it('a configuration with errors answers 503 on /api while /healthz answers', async () => {
    const bad = await startHarness({ env: { MAILMANAGER_WRITES_ENABLE: 'true' } });
    try {
      const r = await request(bad.url).get('/api/v1/accounts').set('Authorization', `Bearer ${bad.apiKey()}`);
      expect(r.status).toBe(503);
      expect(r.body.error).toBe('not_configured');
      expect((await request(bad.url).get('/healthz')).body.configured).toBe(false);
    } finally { await bad.close(); }
  });

  it('the per-caller rate limit answers 429 with Retry-After', async () => {
    const rl = await startHarness({ env: { MAILMANAGER_RATE_LIMIT_PER_MIN: '2' } });
    try {
      const call = () => request(rl.url).get('/api/v1/accounts').set('Authorization', `Bearer ${rl.apiKey('read')}`);
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      const r = await call();
      expect(r.status).toBe(429);
      expect(r.body).toMatchObject({ error: 'rate_limited', retryable: true });
      expect(r.headers['retry-after']).toBeDefined();
      expect((await request(rl.url).get('/api/v1/accounts').set('Authorization', `Bearer ${rl.apiKey('admin')}`)).status).toBe(200);
    } finally { await rl.close(); }
  });
});
