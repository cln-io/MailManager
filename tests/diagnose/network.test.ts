/**
 * GET /api/v1/diagnose/network (src/diagnose/network.ts) against loopback servers only (the name lookup is
 * injected): every verdict, the stages, the greeting kinds, the firewall text, the account-test vocabulary, the
 * route's scope (a restricted admin probes only its accounts' mail servers), the rate limit, and the privacy canary
 * (no host name or greeting text in the answer).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import net from 'node:net';
import request from 'supertest';
import { runNetworkCheck, verdictOfAccountTest, type NetDeps, type NetTarget } from '../../src/diagnose/network.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';

const SECRET_HOST = 'imap.canary-internal.example.test';
const GREETING_SECRET = 'canary-greeting-hostname.example.test';

const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();
async function listen(onConn: (s: net.Socket) => void): Promise<number> {
  const srv = net.createServer(s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); onConn(s); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  servers.push(srv);
  return (srv.address() as net.AddressInfo).port;
}
async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const p = (srv.address() as net.AddressInfo).port;
  await new Promise<void>(r => srv.close(() => r()));
  return p;
}

const LOOP: NetDeps = { lookup: async () => [{ address: '127.0.0.1', family: 4 }], stageTimeoutMs: 300 };
const t = (over: Partial<NetTarget>): NetTarget => ({ kind: 'imap', host: SECRET_HOST, port: 1, tls: 'starttls', verify: true, accounts: ['soc'], ...over });

let greet: number; let silent: number; let noStarttls: number; let closed: number;
beforeAll(async () => {
  greet = await listen(s => s.write(`* OK [CAPABILITY IMAP4rev1] ${GREETING_SECRET} ready\r\n`));
  noStarttls = await listen(s => {
    s.write(`* OK ${GREETING_SECRET}\r\n`);
    s.on('data', d => { if (/STARTTLS/i.test(d.toString())) s.write('A1 NO not here\r\n'); });
  });
  silent = await listen(() => { /* accepts, never answers */ });
  closed = await closedPort();
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  for (const s of servers) await new Promise<void>(r => s.close(() => r()));
});

describe('runNetworkCheck', () => {
  it('every verdict from loopback servers', async () => {
    const r = await runNetworkCheck([
      t({ port: closed }),                                       // refused
      t({ port: noStarttls }),                                   // STARTTLS refused → tls-error
      t({ port: greet, tls: 'implicit' }),                       // not TLS → tls-error
      t({ port: silent, tls: 'implicit' }),                      // handshake gets no answer → blocked
      t({ port: silent }),                                       // no greeting → unknown
      t({ kind: 'webhook', port: greet, tls: 'none', accounts: [] }), // plain TCP → reachable
    ], { net: LOOP });
    expect(r.targets.map(x => x.verdict)).toEqual(['refused', 'tls-error', 'tls-error', 'blocked', 'unknown', 'reachable']);
    expect(r.counts).toMatchObject({ refused: 1, 'tls-error': 2, blocked: 1, unknown: 1, reachable: 1 });
    expect(r.targets[0].stages.map(s => [s.stage, s.ok, s.code])).toEqual([['dns', true, null], ['tcp', false, 'ECONNREFUSED']]);
    expect(r.targets[1]).toMatchObject({ greeting: 'ok' });
    expect(r.targets[4]).toMatchObject({ greeting: 'none' });
    expect(r.targets[0].target).toMatch(/^host-[0-9a-f]{8}$/);
    expect(r.firewall_request).toContain(`${r.targets[0].target} port ${closed}`);
    expect(r.firewall_request).toContain('currently refused');
    expect(r.firewall_request).toContain('currently no answer');
    expect(r.next_step).toMatch(/firewall_request/);
  });

  it('a name that does not resolve: dns-failed', async () => {
    const r = await runNetworkCheck([t({ port: greet })], { net: { lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } } });
    expect(r.targets[0]).toMatchObject({ verdict: 'dns-failed', stages: [{ stage: 'dns', ok: false, code: 'ENOTFOUND' }] });
    expect(r.firewall_request).toBe('');
  });

  it('never returns a host name or greeting text', async () => {
    const r = await runNetworkCheck([t({ port: greet }), t({ port: noStarttls }), t({ port: closed })], { net: LOOP });
    const text = JSON.stringify(r);
    expect(text).not.toContain(SECRET_HOST);
    expect(text).not.toContain(GREETING_SECRET);
    expect(text).not.toContain('canary');
  });

  it('the account test speaks the same vocabulary', () => {
    expect(verdictOfAccountTest(null, null)).toBe('reachable');
    expect(verdictOfAccountTest('list', 'internal')).toBe('reachable');
    expect(verdictOfAccountTest('tls', 'mailbox_unavailable')).toBe('tls-error');
    expect(verdictOfAccountTest('connect', 'timeout')).toBe('blocked');
    expect(verdictOfAccountTest('credential', 'no_credential')).toBeNull();
  });
});

describe('GET /diagnose/network', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ env: { MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: 'https://hooks.example.test' } });
    h.deps.diagNet = { lookup: async () => [{ address: '127.0.0.1', family: 4 }], stageTimeoutMs: 300 };
    h.deps.accounts.update('soc', { port: closed });
    h.deps.accounts.update('hr', { port: noStarttls });
  });
  afterAll(async () => { await h.close(); });
  const get = (key: Parameters<Harness['apiKey']>[0]) => request(h.url).get('/api/v1/diagnose/network').set('Authorization', `Bearer ${h.apiKey(key)}`);

  it('a restricted admin probes only its accounts\' mail servers; then the rate limit', async () => {
    const r = await get('scopedAdmin');
    expect(r.status).toBe(200);
    expect(r.body.targets.map((x: { kind: string; accounts: string[] }) => [x.kind, x.accounts])).toEqual([['imap', ['soc']]]);
    expect(r.text).not.toContain('hr');
    const again = await get('admin');
    expect(again.status).toBe(429);
    expect(again.body.error).toBe('rate_limited');
  });

  it('read and write roles are refused', async () => {
    expect((await get('write')).status).toBe(403);
  });

  it('an unrestricted admin gets every target, without host names', async () => {
    const h2 = await startHarness({ env: { MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: 'https://hooks.example.test' } });
    try {
      h2.deps.diagNet = { lookup: async () => [{ address: '127.0.0.1', family: 4 }], stageTimeoutMs: 300 };
      h2.deps.accounts.update('soc', { port: closed });
      const r = await request(h2.url).get('/api/v1/diagnose/network').set('Authorization', `Bearer ${h2.apiKey('admin')}`);
      expect(r.status).toBe(200);
      const kinds = r.body.targets.map((x: { kind: string }) => x.kind);
      expect(kinds).toEqual(expect.arrayContaining(['imap', 'webhook']));
      expect(r.text).not.toContain('hooks.example.test');
      expect(r.text).not.toContain('imap.example.test');
      expect(r.text).not.toContain(HOST);
    } finally {
      await h2.close();
    }
  });
});
