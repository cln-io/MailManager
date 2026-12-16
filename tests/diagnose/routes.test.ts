/**
 * The four diagnose routes on a bare Express router: role gates, query parsing, and the canary rule over every
 * reply AND every log line the requests produced. The bearer chain is replaced by a one-line middleware that
 * sets res.locals.principal (the auth chain itself is PLATFORM's and tested there).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { log } from '../../src/log.js';
import { registerDiagnoseRoutes } from '../../src/diagnose/routes.js';
import { uninstallLogRing } from '../../src/diagnose/ring.js';
import type { Principal } from '../../src/types.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { assertNoCanary, makeAccount, makeDeps, makeRule, principal } from './fixtures.js';

let server: Server;
let base = '';
const replies: string[] = [];

const ROLES: Record<string, Principal> = {
  admin: principal(),
  read: principal({ role: 'read', groups: ['mm-read'], name: 'reader' }),
  restricted: principal({ name: 'soc-admin', accounts: ['soc'] }),
  key: principal({ kind: 'api_key', name: 'ingest-prod', sub: 'key:ingest-prod', role: 'write', groups: [], scopes: [], accounts: ['soc'] }),
};

async function call(method: string, path: string, who: keyof typeof ROLES | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: who ? { 'x-test-role': who } : {} });
  const text = await res.text();
  replies.push(text);
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeAll(async () => {
  uninstallLogRing();
  clearLogs();
  const deps = makeDeps({ accounts: [makeAccount(), makeAccount({ id: 'hr', last_error: 'timeout', last_error_at: '2026-12-16T00:00:00.000Z' })], rules: [makeRule()] });
  const app = express();
  const router = express.Router();
  router.use((req, res, next) => {
    const who = req.header('x-test-role');
    if (who && ROLES[who]) res.locals.principal = ROLES[who];
    next();
  });
  registerDiagnoseRoutes(router, deps);
  app.use('/api/v1', router);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  uninstallLogRing();
});

describe('diagnose routes', () => {
  it('GET /diagnose needs admin', async () => {
    expect((await call('GET', '/diagnose', null)).status).toBe(401);
    expect((await call('GET', '/diagnose', 'read')).status).toBe(403);
    const ok = await call('GET', '/diagnose', 'admin');
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty('findings');
    expect((ok.body.accounts as Array<{ id: string }>).map(a => a.id)).toEqual(['soc', 'hr']);
  });

  it('GET /diagnose/whoami answers any authenticated caller, with the rule that gave the role', async () => {
    expect((await call('GET', '/diagnose/whoami', null)).status).toBe(401);
    const r = await call('GET', '/diagnose/whoami', 'read');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ kind: 'user', role: 'read', role_source: 'group_read', api_key_name: null, groups: ['mm-read'], scopes: ['openid'], accounts: null });
    const k = await call('GET', '/diagnose/whoami', 'key');
    expect(k.body).toMatchObject({ kind: 'api_key', role: 'write', role_source: 'api_key', api_key_name: 'ingest-prod', accounts: ['soc'] });
  });

  it('GET /diagnose/logs returns ring lines filtered by level / ch / since / after / limit', async () => {
    log.mail.warn('mailbox unavailable', { account: 'soc', code: 'timeout' });
    log.mail.info('connected', { account: 'soc' });
    const r = await call('GET', '/diagnose/logs?level=warn&ch=mail', 'admin');
    expect(r.status).toBe(200);
    const lines = r.body.lines as Array<Record<string, unknown>>;
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every(l => l.ch === 'mail' && (l.level === 'warn' || l.level === 'error'))).toBe(true);
    const lastSeq = r.body.last_seq as number;
    log.mail.warn('mailbox unavailable', { account: 'hr', code: 'timeout' });
    const next = await call('GET', `/diagnose/logs?ch=mail&after=${lastSeq}`, 'admin');
    expect((next.body.lines as Array<Record<string, unknown>>).map(l => l.account)).toEqual(['hr']);
    expect((await call('GET', '/diagnose/logs?limit=1', 'admin')).body.lines).toHaveLength(1);
    expect((await call('GET', '/diagnose/logs?since=2999-01-01T00:00:00Z', 'admin')).body.lines).toEqual([]);
  });

  it('GET /diagnose/logs refuses bad parameters and non-admins', async () => {
    expect((await call('GET', '/diagnose/logs', 'read')).status).toBe(403);
    for (const q of ['level=loud', 'limit=0', 'limit=1001', 'since=yesterday', 'after=-1', 'ch=Bad!']) {
      const r = await call('GET', `/diagnose/logs?${q}`, 'admin');
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_argument');
    }
  });

  it('POST /diagnose/accounts/:id/test passes through the allow-listed result', async () => {
    expect((await call('POST', '/diagnose/accounts/soc/test', 'read')).status).toBe(403);
    const r = await call('POST', '/diagnose/accounts/soc/test', 'admin');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ account: 'soc', ok: false, stage: 'login', code: 'mailbox_auth_failed', folders: null, capabilities: ['IMAP4REV1', 'AUTH=PLAIN'], ms: 123, stages: [{ stage: 'credential', ms: 1, ok: true }, { stage: 'login', ms: 120, ok: false }], verdict: 'reachable' });
    expect((await call('POST', '/diagnose/accounts/NOT_VALID/test', 'admin')).status).toBe(400);
  });

  it('an admin restricted to some accounts may not read the report or the log ring', async () => {
    for (const path of ['/diagnose', '/diagnose/logs']) {
      const r = await call('GET', path, 'restricted');
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ error: 'forbidden', message: 'The diagnose report and log ring need an admin without an account restriction.' });
    }
  });

  it('a restricted admin can test its own account but not another', async () => {
    expect((await call('POST', '/diagnose/accounts/soc/test', 'restricted')).status).toBe(200);
    const other = await call('POST', '/diagnose/accounts/hr/test', 'restricted');
    expect(other.status).toBe(403);
    expect(other.body.error).toBe('forbidden');
  });

  it('whoami of a restricted admin shows only its own facts', async () => {
    const r = await call('GET', '/diagnose/whoami', 'restricted');
    expect(r.body).toMatchObject({ role: 'admin', accounts: ['soc'] });
  });

  it('no reply and no log line carries a planted canary value', () => {
    expect(replies.length).toBeGreaterThan(10);
    assertNoCanary(replies.join('\n'));
    assertNoCanary(allLogText());
  });
});
