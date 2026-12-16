/**
 * MCP on the shared harness (tests/helpers/app.ts startHarness + the fake mailboxes of fake-mail.ts): the real app
 * with MAILMANAGER_MCP_ENABLED=true, plus the JSON-RPC helpers.
 *
 *   const h = await startMcpHarness({ MAILMANAGER_MCP_ENABLE_MOVE: 'true' });
 *   h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'hi' });
 *   const r = await h.callTool(await h.tokenFor('write'), 'search_messages', { account: 'soc' }); // { status, json, isError }
 *   await h.close();
 *
 * tokenFor(role) mints a token whose audience is the MCP resource only (sub `u-<role>`, preferred_username
 * `<role>-user`); tokenFor(claims) merges claims over that. Account `soc` also has an `Archive` folder.
 */
import request from 'supertest';
import type { JWTPayload } from 'jose';
import type { AnyTool } from '../../src/mcp/registry.js';
import type { Role } from '../../src/types.js';
import { GROUPS, startHarness, type Harness } from './app.js';
import { accessClaims, HOST, mint, RESOURCE } from './jwks.js';

export const MCP_HOST = HOST;
export const MCP_RESOURCE = RESOURCE;
export const LEGACY_VERSION = '2025-11-25';
export const MODERN_VERSION = '2026-07-28';

export interface ToolCall {
  status: number;
  msg: any;
  /** Parsed JSON of the first text block. */
  json: any;
  /** Raw text of the first block. */
  text: string;
  isError: boolean;
}

export interface McpHarness extends Omit<Harness, 'tokenFor'> {
  tokenFor: (who: Role | JWTPayload) => Promise<string>;
  callTool: (token: string, name: string, args?: Record<string, unknown>) => Promise<ToolCall>;
  listTools: (token: string) => Promise<Array<{ name: string; description?: string; annotations?: Record<string, unknown>; inputSchema?: any }>>;
}

export async function startMcpHarness(extraEnv: Record<string, string | undefined> = {}, opts: { tools?: readonly AnyTool[] } = {}): Promise<McpHarness> {
  const h = await startHarness({
    env: { MAILMANAGER_MCP_ENABLED: 'true', MAILMANAGER_MCP_RATE_LIMIT_PER_MIN: '1000', ...extraEnv },
    ...(opts.tools ? { mcp: { tools: opts.tools } } : {}),
  });
  h.fake.addFolder('soc', 'Archive');
  let id = 1;
  return {
    ...h,
    tokenFor: who => mint(h.keys.rsa, accessClaims(typeof who === 'string'
      ? { aud: MCP_RESOURCE, sub: `u-${who}`, preferred_username: `${who}-user`, groups: [GROUPS[who]] }
      : { aud: MCP_RESOURCE, ...who })),
    callTool: async (token, name, args = {}) => {
      const m = modern('tools/call', { name, arguments: args }, id++);
      const res = await post(h.url, m.body, token, m.headers);
      const msg = rpcBody(res);
      const content = msg?.result?.content ?? [];
      const text = content[0]?.text ?? '';
      let json: any;
      try { json = JSON.parse(text); } catch { json = text || null; }
      return { status: res.status, msg, json, text, isError: msg?.result?.isError === true };
    },
    listTools: async token => {
      const m = modern('tools/list', {}, id++);
      const res = await post(h.url, m.body, token, m.headers);
      return rpcBody(res)?.result?.tools ?? [];
    },
  };
}

/** POST /mcp with the right Host. */
export function post(target: string, body: unknown, token: string | null, headers: Record<string, string> = {}): request.Test {
  let r = request(target).post('/mcp').set('Host', MCP_HOST).set('Accept', 'application/json, text/event-stream').set('Content-Type', 'application/json');
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(JSON.stringify(body));
}

export function rpcBody(res: request.Response): any {
  const type = String(res.headers['content-type'] ?? '');
  if (type.includes('text/event-stream')) {
    const line = res.text.split('\n').find(l => l.startsWith('data:'));
    return line ? JSON.parse(line.slice(5)) : null;
  }
  return res.body;
}

export const legacyInit = (id = 1): Record<string, unknown> => ({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
});

export function modern(method: string, params: Record<string, unknown> = {}, id = 1): { body: unknown; headers: Record<string, string> } {
  return {
    body: {
      jsonrpc: '2.0', id, method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
    headers: { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': method, ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}) },
  };
}
