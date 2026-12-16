/**
 * The web UI on the real app (startHarness `ui: true`; docs/UI.md, SCOPE §16): off = 404, no secret = 503, the
 * forward-auth headers count only with the proxy secret, role mapping, bearer refused on /ui/api, forward-auth grants
 * nothing on /api and /mcp, the cross-site check, browser headers, the static allow list, and neither the proxy
 * secret nor a user name in any log line or diagnose reply.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { statSync } from 'node:fs';
import request from 'supertest';
import { HOST, PUBLIC_URL, startHarness, uiHeaders, UI_PROXY_SECRET, type Harness } from '../helpers/app.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { UI_CSP } from '../../src/ui/routes.js';

const ORIGIN = PUBLIC_URL;
const XRW = { 'X-Requested-With': 'mailmanager-ui' };

const get = (h: Harness, path: string, headers: Record<string, string> = {}): request.Test =>
  request(h.url).get(path).set('Host', HOST).set(headers);
const post = (h: Harness, path: string, body: unknown, headers: Record<string, string> = {}): request.Test =>
  request(h.url).post(path).set('Host', HOST).set(headers).send(body as object);

function expectBrowserHeaders(r: request.Response): void {
  expect(r.headers['content-security-policy']).toBe(UI_CSP);
  expect(r.headers['x-content-type-options']).toBe('nosniff');
  expect(r.headers['referrer-policy']).toBe('no-referrer');
}

describe('UI off (the default)', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => { await h.close(); });

  it('every /ui path answers 404 and healthz says ui_enabled false', async () => {
    for (const p of ['/ui', '/ui/', '/ui/assets/app.js', '/ui/me', '/ui/api/v1/status']) {
      const r = await get(h, p, uiHeaders('admin'));
      expect(r.status).toBe(404);
      expect(r.body.error).toBe('not_found');
    }
    expect((await get(h, '/healthz')).body.switches.ui_enabled).toBe(false);
  });
});

describe('UI enabled without a proxy secret', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness({ ui: true, env: { MAILMANAGER_UI_PROXY_SECRET: undefined } }); });
  afterAll(async () => { await h.close(); });

  it('/ui answers 503, /api still serves', async () => {
    expect(h.config.uiErrors.join(' ')).toMatch(/MAILMANAGER_UI_PROXY_SECRET/);
    expect(h.config.errors).toEqual([]);
    for (const p of ['/ui/', '/ui/assets/app.js', '/ui/api/v1/status']) {
      const r = await get(h, p, uiHeaders('admin'));
      expect(r.status).toBe(503);
      expect(r.body.error).toBe('not_configured');
      expectBrowserHeaders(r);
    }
    expect((await get(h, '/api/v1/status', { Authorization: `Bearer ${h.apiKey('read')}` })).status).toBe(200);
    expect((await get(h, '/healthz')).body.switches.ui_enabled).toBe(true);
  });

  it('a short secret is a UI configuration error, never echoed', async () => {
    const h2 = await startHarness({ ui: true, env: { MAILMANAGER_UI_PROXY_SECRET: 'short-secret-value' } });
    try {
      expect(h2.config.uiErrors.join(' ')).toMatch(/at least 32 characters/);
      expect(h2.config.uiErrors.join(' ')).not.toMatch(/short-secret-value/);
      expect((await get(h2, '/ui/', uiHeaders({ username: 'x', secret: 'short-secret-value' }))).status).toBe(503);
    } finally { await h2.close(); }
  });

  it('the diagnose report names the problem', async () => {
    const r = await get(h, '/api/v1/diagnose', { Authorization: `Bearer ${h.apiKey('admin')}` });
    expect(r.body.switches.ui_enabled).toBe(true);
    expect(r.body.config.ui_errors).toBe(1);
    expect(r.body.config.variables_in_ui_errors).toContain('MAILMANAGER_UI_PROXY_SECRET');
    expect(r.body.findings.map((f: { code: string }) => f.code)).toContain('ui_config_errors');
  });
});

describe('UI enabled', () => {
  let h: Harness;
  let mid: string;
  const replies: string[] = [];
  const keep = (r: request.Response): request.Response => { replies.push(r.text); return r; };

  beforeAll(async () => {
    clearLogs();
    h = await startHarness({ ui: true, env: { MAILMANAGER_WRITES_ENABLED: 'true', MAILMANAGER_MCP_ENABLED: 'true' } });
    h.fake.addFolder('soc', 'Archive');
    h.fake.addMessage('soc', 'INBOX', { from: 'a@sender.example.test', subject: 'ui test message', text: 'hello' });
    const list = await get(h, '/api/v1/accounts/soc/messages', { Authorization: `Bearer ${h.apiKey('read')}` });
    mid = list.body.messages[0].id;
  });
  afterAll(async () => { await h.close(); });

  it('serves the page and every asset with the browser headers', async () => {
    const page = keep(await get(h, '/ui/', uiHeaders('read')));
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.text).toContain('/ui/assets/app.js');
    expectBrowserHeaders(page);
    for (const [file, type] of [['app.js', /^text\/javascript/], ['route.js', /^text\/javascript/], ['page-webhooks.js', /^text\/javascript/], ['app.css', /^text\/css/]] as const) {
      const r = await get(h, `/ui/assets/${file}`, uiHeaders('read'));
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toMatch(type);
      expectBrowserHeaders(r);
    }
    // Icons and the header mark: image types, nosniff, and the bytes of the file
    for (const [file, type] of [['favicon.svg', 'image/svg+xml'], ['mark-small.svg', 'image/svg+xml'], ['mark-small-dark.svg', 'image/svg+xml'], ['favicon-32.png', 'image/png'], ['apple-touch-icon.png', 'image/png']] as const) {
      const r = await get(h, `/ui/assets/${file}`, uiHeaders('read'));
      expect([file, r.status, r.headers['content-type']]).toEqual([file, 200, type]);
      expect(Number(r.headers['content-length'])).toBe(statSync(new URL(`../../src/ui/public/${file}`, import.meta.url)).size);
      expectBrowserHeaders(r);
    }
    expect((await get(h, '/ui', uiHeaders('read'))).status).toBe(200);
  });

  it('forward-auth headers WITHOUT the proxy secret: 401 and no data, on every /ui path', async () => {
    for (const p of ['/ui/', '/ui/assets/app.js', '/ui/me', '/ui/api/v1/status', '/ui/api/v1/accounts']) {
      const r = keep(await get(h, p, uiHeaders({ username: 'mallory', uid: 'u1', groups: ['mm-admin'], secret: null })));
      expect(r.status).toBe(401);
      expect(r.body.error).toBe('unauthorized');
      expect(r.text).not.toMatch(/soc|SOC shared/);
      expectBrowserHeaders(r);
    }
  });

  it('a wrong proxy secret: 401', async () => {
    const wrong = `${UI_PROXY_SECRET.slice(0, -1)}x`;
    for (const p of ['/ui/', '/ui/api/v1/status']) {
      const r = keep(await get(h, p, uiHeaders({ username: 'mallory', uid: 'u1', groups: ['mm-admin'], secret: wrong })));
      expect(r.status).toBe(401);
    }
  });

  it('the proxy secret without a user: the page loads, the API answers 401', async () => {
    expect((await get(h, '/ui/', { 'X-MailManager-Proxy-Secret': UI_PROXY_SECRET })).status).toBe(200);
    expect((await get(h, '/ui/api/v1/status', { 'X-MailManager-Proxy-Secret': UI_PROXY_SECRET })).status).toBe(401);
  });

  it('maps groups to roles like tokens do; a user in no group gets 403', async () => {
    for (const role of ['read', 'write', 'admin'] as const) {
      const me = keep(await get(h, '/ui/me', uiHeaders(role)));
      expect(me.status).toBe(200);
      expect(me.body).toEqual({ name: `ui-${role}-person`, role, sub: `ui:uid${role}0123456789abcdef`, accounts: null });
      const who = keep(await get(h, '/ui/api/v1/diagnose/whoami', uiHeaders(role)));
      expect(who.body).toMatchObject({ kind: 'user', role, accounts: null });
    }
    const none = keep(await get(h, '/ui/api/v1/status', uiHeaders('none')));
    expect(none.status).toBe(403);
    expect(none.body.error).toBe('forbidden');
    expect((await get(h, '/ui/me', uiHeaders('none'))).status).toBe(403);
    // pipe is the only separator
    const piped = await get(h, '/ui/me', uiHeaders({ username: 'p', uid: 'u-p', groups: ['other', 'mm-write'] }));
    expect(piped.body.role).toBe('write');
  });

  it('the routes keep their roles: a read user cannot change anything', async () => {
    const r = keep(await post(h, '/ui/api/v1/accounts', { id: 'new-one', name: 'x', host: 'imap.example.test', username: 'x@example.test' }, { ...uiHeaders('read'), ...XRW, Origin: ORIGIN }));
    expect(r.status).toBe(403);
    expect(h.deps.accounts.get('new-one')).toBeNull();
    const ok = keep(await post(h, '/ui/api/v1/accounts', { id: 'new-one', name: 'x', host: 'imap.example.test', username: 'x@example.test' }, { ...uiHeaders('admin'), ...XRW, Origin: ORIGIN }));
    expect(ok.status).toBe(201);
    expect(ok.body.credential).toBe('missing');
  });

  it('bearer tokens are NOT accepted on /ui/api', async () => {
    const bearer = { Authorization: `Bearer ${h.apiKey('admin')}` };
    expect((await get(h, '/ui/api/v1/status', bearer)).status).toBe(401);
    expect((await get(h, '/ui/api/v1/status', { ...bearer, 'X-MailManager-Proxy-Secret': UI_PROXY_SECRET })).status).toBe(401);
    const token = await h.tokenFor('admin');
    expect((await get(h, '/ui/api/v1/status', { Authorization: `Bearer ${token}`, 'X-MailManager-Proxy-Secret': UI_PROXY_SECRET })).status).toBe(401);
    // a read user's headers plus an admin bearer: still role read (the bearer is ignored and removed)
    const r = await post(h, '/ui/api/v1/accounts', { id: 'by-bearer', name: 'x', host: 'imap.example.test', username: 'y@example.test' }, { ...uiHeaders('read'), ...bearer, ...XRW, Origin: ORIGIN });
    expect(r.status).toBe(403);
    expect(h.deps.accounts.get('by-bearer')).toBeNull();
  });

  it('forward-auth headers + the proxy secret grant nothing on /api/v1 and /mcp', async () => {
    const r = keep(await get(h, '/api/v1/accounts', uiHeaders('admin')));
    expect(r.status).toBe(401);
    expect(r.text).not.toMatch(/SOC shared/);
    const m = keep(await request(h.url).post('/mcp').set('Host', HOST).set(uiHeaders('admin'))
      .set('Accept', 'application/json, text/event-stream').set('Content-Type', 'application/json')
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })));
    expect(m.status).toBe(401);
    // a path that only starts with "ui" is not a UI path
    expect((await get(h, '/uix', uiHeaders('admin'))).status).toBe(404);
  });

  it('cross-site check: a change needs X-Requested-With AND the public Origin (or Referer)', async () => {
    const flags = `/ui/api/v1/accounts/soc/messages/${mid}/flags`;
    const body = { add: ['\\Flagged'] };
    const noXrw = keep(await post(h, flags, body, { ...uiHeaders('write'), Origin: ORIGIN }));
    expect(noXrw.status).toBe(403);
    expectBrowserHeaders(noXrw);
    expect((await post(h, flags, body, { ...uiHeaders('write'), ...XRW, Origin: 'https://evil.example.test' })).status).toBe(403);
    expect((await post(h, flags, body, { ...uiHeaders('write'), ...XRW })).status).toBe(403);
    expect((await post(h, flags, body, { ...uiHeaders('write'), ...XRW, Origin: 'null' })).status).toBe(403);
    expect((await post(h, flags, body, { ...uiHeaders('write'), ...XRW, Referer: 'https://evil.example.test/ui/' })).status).toBe(403);
    expect(h.fake.messages('soc', 'INBOX')[0].flags).not.toContain('\\Flagged');
    const viaReferer = await post(h, flags, body, { ...uiHeaders('write'), ...XRW, Referer: `${ORIGIN}/ui/` });
    expect(viaReferer.status).toBe(200);
    const viaOrigin = await post(h, flags, { remove: ['\\Flagged'] }, { ...uiHeaders('write'), ...XRW, Origin: ORIGIN });
    expect(viaOrigin.status).toBe(200);
    expect(viaOrigin.headers['cache-control']).toBe('no-store');
    // DELETE / PATCH too
    expect((await request(h.url).delete('/ui/api/v1/accounts/new-one').set('Host', HOST).set(uiHeaders('admin'))).status).toBe(403);
    expect(h.deps.accounts.get('new-one')).not.toBeNull();
  });

  it('a move from the UI is audited under the UI sub, with expect_message_id checked', async () => {
    const msg = keep(await get(h, `/ui/api/v1/accounts/soc/messages/${mid}`, uiHeaders('write')));
    expect(msg.status).toBe(200);
    expect(msg.headers['cache-control']).toBe('no-store');
    const wrong = await post(h, `/ui/api/v1/accounts/soc/messages/${mid}/move`, { destination: 'Archive', expect_message_id: '<other@example.test>' }, { ...uiHeaders('write'), ...XRW, Origin: ORIGIN });
    expect(wrong.status).toBe(409);
    const moved = await post(h, `/ui/api/v1/accounts/soc/messages/${mid}/move`, { destination: 'Archive', expect_message_id: msg.body.message_id }, { ...uiHeaders('write'), ...XRW, Origin: ORIGIN });
    expect(moved.status).toBe(200);
    const audit = await get(h, '/api/v1/audit?action=message.move', { Authorization: `Bearer ${h.apiKey('admin')}` });
    const okRow = audit.body.entries.find((e: { outcome: string }) => e.outcome === 'ok');
    expect(okRow).toMatchObject({ actor_sub: 'ui:uidwrite0123456789abcdef', actor_kind: 'user' });
  });

  it('downloads keep their attachment headers through the mirror', async () => {
    const list = await get(h, '/ui/api/v1/accounts/soc/messages?folder=Archive', uiHeaders('read'));
    const r = await get(h, `/ui/api/v1/accounts/soc/messages/${list.body.messages[0].id}/raw`, uiHeaders('read'));
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/^attachment;/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('static allow list: traversal, unknown files and the folder itself answer 404', async () => {
    for (const p of ['/ui/assets/../app.js', '/ui/assets/%2e%2e%2fapp.js', '/ui/assets/..%2fpackage.json', '/ui/assets/unknown.js',
      '/ui/assets/', '/ui/assets', '/ui/assets/index.html', '/ui/assets/APP.JS', '/ui/assets/app.js/x', '/ui/public/app.js', '/ui/index.html', '/ui/nope']) {
      const r = await get(h, p, uiHeaders('read'));
      expect([p, r.status]).toEqual([p, 404]);
      expect(r.text).not.toMatch(/import |"dependencies"/);
      expectBrowserHeaders(r);
    }
  });

  it('an admin in the UI is an unrestricted admin (no account allow list): diagnose and audit work', async () => {
    const d = keep(await get(h, '/ui/api/v1/diagnose', uiHeaders('admin')));
    expect(d.status).toBe(200);
    expect(d.body.switches.ui_enabled).toBe(true);
    expect((await get(h, '/ui/api/v1/audit', uiHeaders('admin'))).status).toBe(200);
    expect((await get(h, '/ui/api/v1/audit', uiHeaders('write'))).status).toBe(403);
  });

  it('without a uid the sub is a digest, never the user name', async () => {
    const me = keep(await get(h, '/ui/me', uiHeaders({ username: 'no-uid-canary-person', groups: ['mm-read'] })));
    expect(me.body.sub).toMatch(/^ui:user-[0-9a-f]{16}$/);
    keep(await get(h, '/ui/api/v1/status', uiHeaders({ username: 'no-uid-canary-person', groups: ['mm-read'] })));
  });

  it('the proxy secret and user names never reach a log line or a diagnose reply', async () => {
    keep(await get(h, '/ui/api/v1/diagnose/logs', uiHeaders('admin')));
    const logs = allLogText();
    expect(logs).toMatch(/"caller":"ui:uid/);
    for (const canary of [UI_PROXY_SECRET, 'ui-read-person', 'ui-write-person', 'ui-admin-person', 'no-uid-canary-person', 'mallory']) {
      expect(logs).not.toContain(canary);
    }
    const diag = replies.filter(t => t.includes('"findings"') || t.includes('"lines"') || t.includes('role_source')).join('\n');
    expect(diag.length).toBeGreaterThan(0);
    for (const canary of [UI_PROXY_SECRET, 'ui-read-person', 'ui-write-person', 'ui-admin-person', 'mallory']) expect(diag).not.toContain(canary);
    expect(replies.join('\n')).not.toContain(UI_PROXY_SECRET);
  });
});

describe('UI enabled without MAILMANAGER_PUBLIC_URL', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness({ ui: true, env: { MAILMANAGER_PUBLIC_URL: undefined, MAILMANAGER_ALLOWED_HOSTS: `127.0.0.1,${HOST}`, MAILMANAGER_OIDC_AUDIENCE: PUBLIC_URL } }); });
  afterAll(async () => { await h.close(); });

  it('reads work, every change is refused, and diagnose warns', async () => {
    expect(h.config.warnings.join(' ')).toMatch(/MAILMANAGER_UI_ENABLED=true without MAILMANAGER_PUBLIC_URL/);
    expect((await get(h, '/ui/api/v1/status', uiHeaders('admin'))).status).toBe(200);
    const r = await post(h, '/ui/api/v1/accounts', { id: 'x-one', name: 'x', host: 'imap.example.test', username: 'x@example.test' }, { ...uiHeaders('admin'), ...XRW, Origin: ORIGIN });
    expect(r.status).toBe(403);
    const d = await get(h, '/ui/api/v1/diagnose', uiHeaders('admin'));
    expect(d.body.findings.map((f: { code: string }) => f.code)).toContain('ui_no_public_url');
  });
});
