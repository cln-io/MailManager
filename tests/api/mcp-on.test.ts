/**
 * The REST API with MCP enabled (startHarness + MAILMANAGER_MCP_ENABLED=true): the core paths answer exactly as
 * with MCP off, and stripIdentityHeaders is mounted once, before everything, on every path (MCP audience:
 * tests/api/mcp-audience.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type express from 'express';
import request from 'supertest';
import { stripIdentityHeaders } from '../../src/mcp/endpoint.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';
import { modern, post } from '../helpers/mcp.js';

async function restSnapshot(h: Harness): Promise<unknown[]> {
  const key = `Bearer ${h.apiKey('admin')}`;
  const get = (p: string, auth: string | null = key) => {
    let r = request(h.url).get(p).set('Host', HOST);
    if (auth) r = r.set('Authorization', auth);
    return r;
  };
  const shape = (r: request.Response) => ({ status: r.status, body: r.body });
  const status = await get('/api/v1/status');
  return [
    { status: status.status, accounts: status.body.accounts?.map((a: { id: string }) => a.id) },
    shape(await get('/api/v1/accounts')),
    shape(await get('/api/v1/accounts/soc')),
    shape(await get('/api/v1/accounts/soc/folders')),
    shape(await get('/api/v1/accounts/soc/messages')),
    shape(await get('/api/v1/accounts/soc/rules')),
    shape(await get('/api/v1/accounts/nope')),
    shape(await get('/api/v1/status', null)),
    shape(await get('/api/v1/status', 'Bearer mm_wrong_key_0123456789abcdefghijklmn')),
    // a forward-auth header grants nothing on /api
    shape(await get('/api/v1/accounts', null).set('X-Authentik-Username', 'admin').set('X-Authentik-Groups', 'mm-admin')),
  ];
}

function countLayers(stack: unknown[], fn: unknown): number {
  let n = 0;
  for (const layer of stack as Array<{ handle?: unknown; route?: { stack: unknown[] } }>) {
    if (layer.handle === fn) n++;
    const inner = (layer.handle as { stack?: unknown[] } | undefined)?.stack;
    if (Array.isArray(inner)) n += countLayers(inner, fn);
    if (layer.route) n += countLayers(layer.route.stack, fn);
  }
  return n;
}

const routerStack = (app: express.Application): unknown[] => (app as unknown as { router: { stack: unknown[] } }).router.stack;

describe('REST with MCP enabled', () => {
  let off: Harness;
  let on: Harness;
  beforeAll(async () => {
    off = await startHarness();
    on = await startHarness({ env: { MAILMANAGER_MCP_ENABLED: 'true' } });
    for (const h of [off, on]) h.fake.addMessage('soc', 'INBOX', { from: 'a@sender.example.test', subject: 'same' });
  });
  afterAll(async () => { await off.close(); await on.close(); });

  it('the core REST paths answer the same with MCP on and off', async () => {
    expect(on.config.mcp.enabled).toBe(true);
    expect(on.config.mcpErrors).toEqual([]);
    // values that differ between two harnesses by construction: clock, UIDVALIDITY, ids derived from it
    const norm = (v: unknown): string => JSON.stringify(v)
      .replace(/"(created_at|updated_at|received_at|date)":"[^"]*"/g, '"$1":"T"')
      .replace(/"uidvalidity":\d+/g, '"uidvalidity":0')
      .replace(/m_[A-Za-z0-9_-]+/g, 'm_ID')
      .replace(/<fake-[^>"]+>/g, '<fake>')
      .replace(/req-[0-9a-f]{16}/g, 'req-ID');
    expect(norm(await restSnapshot(on))).toBe(norm(await restSnapshot(off)));
  });

  it('stripIdentityHeaders is mounted exactly once, as the first layer, with MCP on and off', () => {
    for (const h of [off, on]) {
      const stack = routerStack(h.app);
      expect(countLayers(stack, stripIdentityHeaders)).toBe(1);
      expect((stack[0] as { handle: unknown }).handle).toBe(stripIdentityHeaders);
    }
  });

  it('forward-auth headers grant nothing on /mcp either', async () => {
    const m = modern('tools/list', {});
    const r = await post(on.url, m.body, null, { ...m.headers, 'X-Authentik-Username': 'admin', 'X-Authentik-Groups': 'mm-admin' });
    expect(r.status).toBe(401);
  });
});
