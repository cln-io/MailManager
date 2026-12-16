import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { startHarness, type Harness } from '../helpers/app.js';

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

interface Layer { route?: { path: string; methods: Record<string, boolean> }; handle?: { stack?: Layer[] }; name?: string; matchers?: unknown }

/** Every route path the /api/v1 router registers (Express 5: router.stack layers with .route). */
function apiRoutes(): Array<{ method: string; path: string }> {
  const appStack = (h.app as unknown as { router: { stack: Layer[] } }).router.stack;
  const out: Array<{ method: string; path: string }> = [];
  for (const layer of appStack) {
    const sub = layer.handle?.stack;
    if (!sub || layer.name !== 'router') continue;
    for (const l of sub) {
      if (!l.route) continue;
      for (const m of Object.keys(l.route.methods)) out.push({ method: m, path: `/api/v1${l.route.path.replace(/:(\w+)/g, '{$1}')}` });
    }
  }
  return out;
}

describe('GET /api/v1/openapi.json', () => {
  it('is an OpenAPI 3.1 document for role read', async () => {
    const r = await request(h.url).get('/api/v1/openapi.json').set('Authorization', `Bearer ${h.apiKey('read')}`);
    expect(r.status).toBe(200);
    expect(r.body.openapi).toBe('3.1.0');
  });

  it('documents every registered route with its method', async () => {
    const doc = (await request(h.url).get('/api/v1/openapi.json').set('Authorization', `Bearer ${h.apiKey('read')}`)).body;
    const routes = apiRoutes();
    expect(routes.length).toBeGreaterThan(15);
    const missing = routes.filter(({ method, path }) => !doc.paths[path]?.[method]).map(r => `${r.method} ${r.path}`);
    expect(missing).toEqual([]);
    expect(doc.paths['/healthz']).toBeDefined();
  });
});
