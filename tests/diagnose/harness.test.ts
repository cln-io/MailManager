/**
 * The diagnose routes on the REAL app (startHarness: real auth chain, stores, MailService on the fake mailboxes),
 * plus the caller-name rule (src/log.ts callerLogId): a log line names a caller by `sub` (users) or `key:<name>`
 * (API keys), never by preferred_username / email, and never by a claim of an unverified token. A planted
 * username / email in the tokens must reach neither a log line nor any diagnose reply.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { accessClaims, HOST, mint, unsignedToken } from '../helpers/jwks.js';
import { startHarness, type Harness } from '../helpers/app.js';
import { allLogText, clearLogs } from '../helpers/logs.js';

const CANARY_USER = 'canary-user-q7x';
const CANARY_EMAIL = 'canary.person@canary-corp.example.test';
const CANARY_NAME = 'Canary Person Zz';
const CANARY_SUB = 'sub-canary-9f3e';
const planted = { sub: CANARY_SUB, preferred_username: CANARY_USER, email: CANARY_EMAIL, name: CANARY_NAME };
const CANARIES = [CANARY_USER, CANARY_EMAIL, CANARY_NAME, 'canary-corp'];

let h: Harness;
const replies: string[] = [];

const api = (method: 'get' | 'post' | 'patch', path: string, bearer: string): request.Test =>
  request(h.url)[method](`/api/v1${path}`).set('Host', HOST).set('Authorization', `Bearer ${bearer}`);

const mcp = (bearer: string, body: unknown): request.Test =>
  request(h.url).post('/mcp').set('Host', HOST).set('Accept', 'application/json, text/event-stream')
    .set('Content-Type', 'application/json').set('Authorization', `Bearer ${bearer}`).send(JSON.stringify(body));

const keep = (r: request.Response): request.Response => { replies.push(r.text); return r; };

beforeAll(async () => {
  clearLogs();
  h = await startHarness({ env: { MAILMANAGER_MCP_ENABLED: 'true' } });
});
afterAll(async () => { await h.close(); });

describe('diagnose on the real app', () => {
  it('GET /diagnose: unrestricted admin only', async () => {
    expect((await api('get', '/diagnose', h.apiKey('read'))).status).toBe(403);
    const restricted = await api('get', '/diagnose', h.apiKey('scopedAdmin'));
    expect(restricted.status).toBe(403);
    expect(restricted.body.error).toBe('forbidden');
    const ok = keep(await api('get', '/diagnose', h.apiKey('admin')));
    expect(ok.status).toBe(200);
    expect((ok.body.accounts as Array<{ id: string }>).map(a => a.id).sort()).toEqual(['hr', 'soc']);
    expect(ok.text).not.toContain('imap.example.test');
    expect(ok.text).not.toContain('soc@example.test');
  });

  it('GET /diagnose/logs: unrestricted admin only', async () => {
    expect((await api('get', '/diagnose/logs', h.apiKey('scopedAdmin'))).status).toBe(403);
    const r = keep(await api('get', '/diagnose/logs?limit=50', h.apiKey('admin')));
    expect(r.status).toBe(200);
    expect(r.body.ring).toBe(true);
  });

  it('GET /diagnose/whoami: any authenticated caller, own facts only', async () => {
    const k = keep(await api('get', '/diagnose/whoami', h.apiKey('scoped')));
    expect(k.status).toBe(200);
    expect(k.body).toMatchObject({ kind: 'api_key', role: 'write', role_source: 'api_key', api_key_name: 'test-scoped', accounts: ['soc'] });
    const u = keep(await api('get', '/diagnose/whoami', await h.tokenFor({ ...planted, groups: ['mm-read'] })));
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ kind: 'user', role: 'read', role_source: 'group_read', api_key_name: null, accounts: null });
  });

  it('POST /diagnose/accounts/:id/test: staged result with per-step timings; the allow list applies', async () => {
    const r = keep(await api('post', '/diagnose/accounts/soc/test', h.apiKey('admin')));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ account: 'soc', ok: true, stage: null, code: null });
    expect((r.body.stages as Array<{ stage: string; ok: boolean; ms: number }>).map(s => [s.stage, s.ok])).toEqual([['credential', true], ['login', true], ['list', true]]);
    h.fake.failNext('soc', 'mailbox_auth_failed');
    const failed = keep(await api('post', '/diagnose/accounts/soc/test', h.apiKey('admin')));
    expect(failed.body).toMatchObject({ ok: false, stage: 'login', code: 'mailbox_auth_failed' });
    expect((failed.body.stages as Array<{ stage: string; ok: boolean }>).map(s => [s.stage, s.ok])).toEqual([['credential', true], ['login', false]]);
    const other = await api('post', '/diagnose/accounts/hr/test', h.apiKey('scopedAdmin'));
    expect([403, 404]).toContain(other.status);
    expect(other.body).not.toHaveProperty('stages');
  });
});

describe('caller names in logs (callerLogId)', () => {
  it('a planted username / email reaches no log line and no diagnose reply', async () => {
    clearLogs();
    // verified tokens: ok request, a role refusal, a refusal on a verified-but-wrong-audience token, no group
    keep(await api('get', '/accounts', await h.tokenFor({ ...planted, groups: ['mm-read'] })));
    keep(await api('post', '/accounts', await h.tokenFor({ ...planted, groups: ['mm-read'] })));
    keep(await api('get', '/accounts', await mint(h.keys.rsa, accessClaims({ ...planted, aud: 'https://other.example.test' }))));
    keep(await api('get', '/accounts', await h.tokenFor({ ...planted, groups: ['nobody'] })));
    // unverified: unsigned token and a token signed by an unknown key
    keep(await api('get', '/accounts', unsignedToken(accessClaims(planted))));
    keep(await api('get', '/accounts', await mint(h.keys.other, accessClaims(planted))));
    // MCP: a tool call, a refused token
    keep(await mcp(await h.tokenFor({ ...planted, groups: ['mm-read'] }), {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'list_accounts', arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }).set('MCP-Protocol-Version', '2026-07-28').set('Mcp-Method', 'tools/call').set('Mcp-Name', 'list_accounts'));
    keep(await mcp(unsignedToken(accessClaims(planted)), { jsonrpc: '2.0', id: 2, method: 'tools/list' }));

    const logsReply = keep(await api('get', '/diagnose/logs?limit=1000', h.apiKey('admin')));
    expect(logsReply.status).toBe(200);
    keep(await api('get', '/diagnose', h.apiKey('admin')));

    const text = allLogText();
    for (const c of CANARIES) {
      expect(text).not.toContain(c);
      for (const r of replies.filter(x => x.includes('"ring"') || x.includes('"findings"'))) expect(r).not.toContain(c);
    }
    // the verified sub IS what names the caller (access line + refusals + MCP lines); the key name for API keys
    expect(text).toContain(CANARY_SUB);
    expect(text).toContain('key:test-admin');
    // the unverified tokens produced refusal lines that name nobody
    const refusals = JSON.parse(logsReply.text).lines.filter((l: { msg: string }) => l.msg === 'request refused');
    expect(refusals.length).toBeGreaterThan(0);
    for (const l of refusals) expect(Object.keys(l)).not.toContain('claimed_user_unverified');
  });
});
