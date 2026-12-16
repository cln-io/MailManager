/**
 * MCP audience (docs/SETUP.md §8): while MAILMANAGER_MCP_AUDIENCE is unset, one OAuth token of the single provider
 * (aud = MAILMANAGER_PUBLIC_URL, the REST audience) works on /api and on /mcp; set, /mcp accepts only that value.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { HOST, PUBLIC_URL, startHarness, type Harness } from '../helpers/app.js';
import { accessClaims, mint } from '../helpers/jwks.js';
import { modern, post, rpcBody } from '../helpers/mcp.js';

describe('MCP audience', () => {
  let on: Harness;
  beforeAll(async () => {
    on = await startHarness({ env: { MAILMANAGER_MCP_ENABLED: 'true' } });
  });
  afterAll(async () => { await on.close(); });

  it('one token of the single provider (aud = MAILMANAGER_PUBLIC_URL) works on /api and on /mcp', async () => {
    // only the OIDC variables of the harness + MCP enabled: no MAILMANAGER_MCP_AUDIENCE, no MAILMANAGER_OIDC_AUDIENCE
    const token = await mint(on.keys.rsa, accessClaims({ aud: PUBLIC_URL, groups: ['mm-read'] }));
    const rest = await request(on.url).get('/api/v1/accounts').set('Host', HOST).set('Authorization', `Bearer ${token}`);
    expect(rest.status).toBe(200);
    const m = modern('tools/call', { name: 'list_accounts', arguments: {} });
    const mcp = await post(on.url, m.body, token, m.headers);
    expect(mcp.status).toBe(200);
    const result = rpcBody(mcp).result;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text).accounts.map((a: { id: string }) => a.id).sort()).toEqual(['hr', 'soc']);
  });

  it('with MAILMANAGER_MCP_AUDIENCE set, /mcp accepts only that audience', async () => {
    const h = await startHarness({ env: { MAILMANAGER_MCP_ENABLED: 'true', MAILMANAGER_MCP_AUDIENCE: 'mcp-client.example.test' } });
    try {
      const m = modern('tools/list', {});
      const restToken = await mint(h.keys.rsa, accessClaims({ aud: PUBLIC_URL, groups: ['mm-read'] }));
      expect((await post(h.url, m.body, restToken, m.headers)).status).toBe(401);
      const mcpToken = await mint(h.keys.rsa, accessClaims({ aud: 'mcp-client.example.test', groups: ['mm-read'] }));
      expect((await post(h.url, m.body, mcpToken, m.headers)).status).toBe(200);
    } finally { await h.close(); }
  });
});
