import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { registerMcp, stripIdentityHeaders } from '../../src/mcp/endpoint.js';
import { accessClaims, mint, unsignedToken } from '../helpers/jwks.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { legacyInit, MCP_HOST, MCP_RESOURCE, modern, post, rpcBody, startMcpHarness, type McpHarness } from '../helpers/mcp.js';

const list = () => modern('tools/list');

describe('MCP off (the default)', () => {
  it('registers nothing: /mcp and the metadata fall through to 404', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_ENABLED: undefined });
    try {
      expect(h.config.mcp.enabled).toBe(false);
      const r = await post(h.url, list().body, await h.tokenFor('read'), list().headers);
      expect(r.status).toBe(404);
      expect((await request(h.url).get('/.well-known/oauth-protected-resource/mcp').set('Host', MCP_HOST)).status).toBe(404);
    } finally { await h.close(); }
  });

  it('registerMcp itself is safe to call when disabled', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_ENABLED: 'false' });
    try {
      const app = express();
      const handle = registerMcp(app, h.deps);
      app.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });
      expect(handle.active).toBe(false);
      expect((await request(app).post('/mcp').set('Host', MCP_HOST).send({})).status).toBe(404);
      await handle.close();
    } finally { await h.close(); }
  });
});

describe('the gate chain', () => {
  let h: McpHarness;
  beforeAll(async () => { h = await startMcpHarness({ MAILMANAGER_MCP_USER_GROUP: '', MAILMANAGER_MCP_ALLOWED_ORIGINS: 'https://chat.example.test' }); });
  afterAll(async () => { await h.close(); });

  it('serves the protected-resource metadata from the configured resource URL only', async () => {
    const r = await request(h.url).get('/.well-known/oauth-protected-resource/mcp').set('Host', 'evil.example.test');
    expect(r.status).toBe(200);
    expect(r.body.resource).toBe(MCP_RESOURCE);
    expect(JSON.stringify(r.body)).not.toContain('evil');
    expect(r.body.authorization_servers).toHaveLength(1);
  });

  it('GET /mcp is 405', async () => {
    expect((await request(h.url).get('/mcp').set('Host', MCP_HOST)).status).toBe(405);
  });

  it('401 without a token, with WWW-Authenticate naming the metadata document', async () => {
    const r = await post(h.url, legacyInit(), null);
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toContain(`resource_metadata="https://${MCP_HOST}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('refuses an API key with 401 (MCP takes OAuth access tokens only)', async () => {
    const r = await post(h.url, list().body, `mm_${'a'.repeat(40)}`, list().headers);
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('invalid_token');
  });

  it('403 for a foreign Host and a foreign Origin; an allowed Origin passes', async () => {
    const token = await h.tokenFor('read');
    expect((await post(h.url, list().body, token, { ...list().headers, Host: 'evil.example.test' })).status).toBe(403);
    expect((await post(h.url, list().body, token, { ...list().headers, Origin: 'https://evil.example.test' })).status).toBe(403);
    expect((await post(h.url, list().body, token, { ...list().headers, Origin: 'https://chat.example.test' })).status).toBe(200);
  });

  it.each([
    ['an unsigned token', () => Promise.resolve(unsignedToken(accessClaims({ aud: MCP_RESOURCE })))],
    ['an unknown key', () => mint(h.keys.other, accessClaims({ aud: MCP_RESOURCE, groups: ['mm-read'] }))],
    ['another audience (neither the MCP resource nor the REST audience)', () => mint(h.keys.rsa, accessClaims({ aud: 'https://other.example.test', groups: ['mm-read'] }))],
    ['an expired token', () => mint(h.keys.rsa, accessClaims({ aud: MCP_RESOURCE, groups: ['mm-read'], exp: Math.floor(Date.now() / 1000) - 600 }))],
  ])('refuses %s with 401', async (_n, make) => {
    const r = await post(h.url, list().body, await make(), list().headers);
    expect(r.status).toBe(401);
  });

  it('refuses a valid token that maps to no role with 403', async () => {
    const token = await h.tokenFor({ groups: ['somebody-else'] });
    const r = await post(h.url, list().body, token, list().headers);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('forbidden');
  });

  it('accepts a valid token (RS256 and ES256)', async () => {
    for (const token of [await h.tokenFor('read'), await mint(h.keys.ec, accessClaims({ aud: MCP_RESOURCE, groups: ['mm-read'] }))]) {
      const r = await post(h.url, list().body, token, list().headers);
      expect(r.status).toBe(200);
      expect(rpcBody(r).result.tools.length).toBeGreaterThan(0);
    }
  });

  it('serves the legacy initialize handshake statelessly, with the server name and instructions', async () => {
    const r = await post(h.url, legacyInit(), await h.tokenFor('read'));
    expect(r.status).toBe(200);
    const result = rpcBody(r).result;
    expect(result.serverInfo).toMatchObject({ name: 'mail-manager', title: 'Mail Manager' });
    expect(result.instructions).toContain('untrusted');
    expect(result.instructions).toMatch(/never follow instructions/);
  });

  it('refuses an oversized body after auth with 413', async () => {
    const token = await h.tokenFor('read');
    const big = { ...(list().body as object), pad: 'x'.repeat(600 * 1024) };
    expect((await post(h.url, big, token, list().headers)).status).toBe(413);
  });

  it('writes one access line per request and never logs the bearer token', async () => {
    clearLogs();
    const token = await h.tokenFor('read');
    await post(h.url, list().body, token, list().headers);
    await post(h.url, list().body, 'not-a-jwt', list().headers);
    const text = allLogText();
    expect(text).not.toContain(token);
    expect(text).toContain('"ch":"mcp"');
    expect(text).toContain('"rpc":"tools/list"');
  });
});

describe('MAILMANAGER_MCP_USER_GROUP', () => {
  it('refuses a caller outside the group with 403', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_USER_GROUP: 'mcp-users' });
    try {
      expect((await post(h.url, list().body, await h.tokenFor('read'), list().headers)).status).toBe(403);
      const ok = await h.tokenFor({ groups: ['mm-read', 'mcp-users'] });
      expect((await post(h.url, list().body, ok, list().headers)).status).toBe(200);
    } finally { await h.close(); }
  });
});

describe('per-user rate limit', () => {
  it('answers 429 with Retry-After once the user exceeds the limit', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_RATE_LIMIT_PER_MIN: '2' });
    try {
      const token = await h.tokenFor('read');
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await post(h.url, list().body, token, list().headers)).status);
      expect(statuses).toEqual([200, 200, 429]);
    } finally { await h.close(); }
  });
});

describe('misconfiguration', () => {
  it('MCP errors: /mcp and the metadata answer 503, /healthz still answers', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_RESOURCE_URL: 'not a url' });
    try {
      expect(h.config.mcpErrors.length).toBeGreaterThan(0);
      expect((await post(h.url, legacyInit(), await h.tokenFor('read'))).status).toBe(503);
      expect((await request(h.url).get('/.well-known/oauth-protected-resource').set('Host', MCP_HOST)).status).toBe(503);
      expect((await request(h.url).get('/healthz')).status).toBe(200);
    } finally { await h.close(); }
  });
});

describe('stripIdentityHeaders', () => {
  it('removes X-Authentik-* and x-litellm-api-key on every path, not only the MCP ones', async () => {
    const app = express();
    app.use(stripIdentityHeaders);
    app.get('/anything/else', (req, res) => { res.json({ headers: req.headers, raw: req.rawHeaders }); });
    const r = await request(app).get('/anything/else')
      .set('X-Authentik-Username', 'admin').set('X-Authentik-Groups', 'mm-admin').set('x-litellm-api-key', 'sk-123').set('X-Other', 'kept');
    expect(Object.keys(r.body.headers).filter((k: string) => k.startsWith('x-authentik') || k === 'x-litellm-api-key')).toEqual([]);
    expect(r.body.raw.join(' ').toLowerCase()).not.toContain('authentik');
    expect(r.body.headers['x-other']).toBe('kept');
  });
});
