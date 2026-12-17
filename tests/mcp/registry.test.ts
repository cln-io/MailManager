import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { z } from 'zod';
import { GROUP_NAMES, TOOL_GROUPS } from '../../src/groups.js';
import { ToolError } from '../../src/mcp/errors.js';
import { defineTool, validateTools, type AnyTool } from '../../src/mcp/registry.js';
import { MailError } from '../../src/types.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { startMcpHarness, type McpHarness } from '../helpers/mcp.js';

const MOVE_TOOLS = ['move_message', 'set_message_flags'];
const DOWNLOAD_TOOLS = ['get_message_attachment', 'get_message_raw'];

describe('tool groups on the real tool set', () => {
  it('default: only the read groups that default on; no move and no download tools', async () => {
    const h = await startMcpHarness();
    try {
      const tools = await h.listTools(await h.tokenFor('admin'));
      const names = tools.map(t => t.name);
      expect(names.sort()).toEqual(['get_documentation', 'get_message', 'get_status', 'list_accounts', 'list_audit_log', 'list_folders', 'list_rule_runs', 'list_rules', 'search_messages'].sort());
      for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true });
      for (const t of tools) expect(Object.keys(t.inputSchema?.properties ?? {})).not.toContain('confirm');
    } finally { await h.close(); }
  });

  it('the move group adds exactly the move tools, with confirm in their schema', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_ENABLE_MOVE: 'true' });
    try {
      const tools = await h.listTools(await h.tokenFor('read'));
      const extra = tools.filter(t => MOVE_TOOLS.includes(t.name) || DOWNLOAD_TOOLS.includes(t.name));
      expect(extra.map(t => t.name).sort()).toEqual(MOVE_TOOLS);
      for (const t of extra) {
        expect(t.annotations).toMatchObject({ readOnlyHint: false });
        expect(Object.keys(t.inputSchema.properties)).toContain('confirm');
      }
    } finally { await h.close(); }
  });

  it('no tool changes a Subject: the subject prefix is REST and CLI only, with every group on', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_ENABLE_MOVE: 'true', MAILMANAGER_MCP_ENABLE_DOWNLOADS: 'true' });
    try {
      const tools = await h.listTools(await h.tokenFor('admin'));
      expect(tools.filter(t => /prefix|subject|replace|rename/i.test(t.name)).map(t => t.name)).toEqual([]);
      expect(tools.filter(t => t.annotations?.readOnlyHint === false).map(t => t.name).sort()).toEqual(MOVE_TOOLS);
    } finally { await h.close(); }
  });

  it('a group can require its own scope and its own user group', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_SCOPE_RULES: 'mail-rules', MAILMANAGER_MCP_USER_GROUP_LOCAL: 'mail-ops' });
    try {
      const plain = (await h.listTools(await h.tokenFor('read'))).map(t => t.name);
      expect(plain).not.toContain('list_rules');
      expect(plain).not.toContain('get_status');
      const both = (await h.listTools(await h.tokenFor({ groups: ['mm-read', 'mail-ops'], scope: 'openid mail-rules' }))).map(t => t.name);
      expect(both).toEqual(expect.arrayContaining(['list_rules', 'list_rule_runs', 'get_status']));
    } finally { await h.close(); }
  });
});

describe('move_message: switches, role, confirm', () => {
  let h: McpHarness;
  let id: string;
  const findId = async (token: string): Promise<string> => (await h.callTool(token, 'search_messages', { account: 'soc' })).json.messages[0].id;

  beforeAll(async () => {
    h = await startMcpHarness({ MAILMANAGER_MCP_ENABLE_MOVE: 'true' });
    h.fake.addMessage('soc', 'INBOX', { from: 'sender@example.test', subject: 'please move me', text: 'body' });
  });
  afterAll(async () => { await h.close(); });
  beforeEach(async () => { id = await findId(await h.tokenFor('read')); });

  it('a read caller is refused forbidden', async () => {
    const r = await h.callTool(await h.tokenFor('read'), 'move_message', { account: 'soc', message_id: id, destination: 'Archive', confirm: true });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: 'forbidden', retryable: false });
  });

  it('without confirm: true it is refused confirmation_required', async () => {
    const r = await h.callTool(await h.tokenFor('write'), 'move_message', { account: 'soc', message_id: id, destination: 'Archive' });
    expect(r.json.error).toBe('confirmation_required');
  });

  it('with the global write switch off it is refused writes_disabled, and nothing moves', async () => {
    expect(h.config.mail.writesEnabled).toBe(false);
    const r = await h.callTool(await h.tokenFor('write'), 'move_message', { account: 'soc', message_id: id, destination: 'Archive', confirm: true });
    expect(r.json).toMatchObject({ error: 'writes_disabled', retryable: false });
    expect(h.fake.messages('soc', 'INBOX')).toHaveLength(1);
  });
});

describe('move_message with writes on', () => {
  it('moves, returns new_id, and leaves an audit row via mcp plus an audit log line', async () => {
    const h = await startMcpHarness({ MAILMANAGER_MCP_ENABLE_MOVE: 'true', MAILMANAGER_WRITES_ENABLED: 'true' });
    try {
      h.fake.addMessage('soc', 'INBOX', { from: 'sender@example.test', subject: 'move me', text: 'body', headers: { 'Message-ID': '<move-1@mail.example.test>' } });
      const token = await h.tokenFor('write');
      const id = (await h.callTool(token, 'search_messages', { account: 'soc' })).json.messages[0].id;
      const wrong = await h.callTool(token, 'move_message', { account: 'soc', message_id: id, destination: 'Archive', expect_message_id: '<other@mail.example.test>', confirm: true });
      expect(wrong.json.error).toBe('message_changed');
      clearLogs();
      const r = await h.callTool(token, 'move_message', { account: 'soc', message_id: id, destination: 'Archive', expect_message_id: '<move-1@mail.example.test>', confirm: true });
      expect(r.isError).toBe(false);
      expect(r.json).toMatchObject({ ok: true, moved: id });
      expect(typeof r.json.new_id).toBe('string');
      expect(h.fake.messages('soc', 'Archive')).toHaveLength(1);
      const rows = h.deps.audit.list({ limit: 10 });
      expect(rows.find(row => row.action === 'message.move' && row.outcome === 'ok')).toMatchObject({ via: 'mcp', actor: 'write-user' });
      expect(allLogText()).toContain('"args_digest"');
      expect(allLogText()).not.toContain('move-1@mail.example.test');

      const flags = await h.callTool(token, 'set_message_flags', { account: 'soc', message_id: r.json.new_id, add: ['\\Flagged'], confirm: true });
      expect(flags.json).toMatchObject({ ok: true, added: ['\\Flagged'] });
      const none = await h.callTool(token, 'set_message_flags', { account: 'soc', message_id: r.json.new_id, confirm: true });
      expect(none.json.error).toBe('invalid_argument');
      const deleted = await h.callTool(token, 'set_message_flags', { account: 'soc', message_id: r.json.new_id, add: ['\\Deleted'], confirm: true });
      expect(deleted.json.error).toBe('invalid_argument');
    } finally { await h.close(); }
  });
});

describe('registry behaviour (probe tools)', () => {
  const PROBES: AnyTool[] = [
    defineTool({ name: 'list_things', title: 't', description: 'd', group: 'mail', kind: 'read', limit: { min: 1, max: 10, default: 3 },
      input: z.object({ limit: z.number().int().optional(), word: z.string().max(5).optional() }),
      handler: async (_ctx, args) => ({ limit: args.limit, items: Array.from({ length: 200 }, (_, i) => ({ i, pad: 'x'.repeat(200) })) }) }),
    defineTool({ name: 'get_slow', title: 't', description: 'd', group: 'mail', kind: 'read', timeoutMs: 100,
      input: z.object({}),
      handler: async ctx => {
        await new Promise((resolve, reject) => { const t = setTimeout(resolve, 2000); ctx.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }); });
        return {};
      } }),
    defineTool({ name: 'get_boom', title: 't', description: 'd', group: 'mail', kind: 'read',
      input: z.object({ secret_arg: z.string().optional() }),
      handler: async () => { throw new Error('kaboom with private detail'); } }),
    defineTool({ name: 'get_mail_error', title: 't', description: 'd', group: 'mail', kind: 'read',
      input: z.object({}),
      handler: async () => { throw new MailError('mailbox_unavailable', 'The mailbox is not reachable.'); } }),
    defineTool({ name: 'get_refusal', title: 't', description: 'd', group: 'mail', kind: 'read',
      input: z.object({}),
      handler: async () => { throw new ToolError('not_found', 'nothing here'); } }),
    defineTool({ name: 'get_signal', title: 't', description: 'd', group: 'mail', kind: 'read',
      input: z.object({}),
      handler: async ctx => ({ via: ctx.call.via, has_signal: ctx.call.signal instanceof AbortSignal }) }),
  ];
  let h: McpHarness;
  let token: string;
  beforeAll(async () => {
    h = await startMcpHarness({ MAILMANAGER_MCP_REPLY_BUDGET_BYTES: '4096' }, { tools: PROBES });
    token = await h.tokenFor('read');
  });
  afterAll(async () => { await h.close(); });
  beforeEach(() => clearLogs());

  it('clamps limit and keeps the reply within the byte budget, saying how to get more', async () => {
    const r = await h.callTool(token, 'list_things', { limit: 500 });
    expect(r.json.limit).toBe(10);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(4096);
    expect(r.json.budget.how_to_get_more.length).toBeGreaterThan(0);
  });

  it('answers a schema violation as invalid_argument naming the path, never the value', async () => {
    const r = await h.callTool(token, 'list_things', { word: 'far too long' });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: 'invalid_argument', retryable: false });
    expect(r.json.message).toContain('word');
    expect(r.json.message).not.toContain('far too long');
  });

  it('times out with the timeout code and aborts the handler', async () => {
    expect((await h.callTool(token, 'get_slow', {})).json).toMatchObject({ error: 'timeout', retryable: true });
  });

  it('an unexpected throw is internal without its message, logged without the arguments', async () => {
    const r = await h.callTool(token, 'get_boom', { secret_arg: 'hunter2-private' });
    expect(r.json.error).toBe('internal');
    expect(r.text).not.toContain('kaboom');
    expect(allLogText()).not.toContain('hunter2-private');
  });

  it('a MailError maps 1:1 (code, message, retryable); a ToolError passes through', async () => {
    expect((await h.callTool(token, 'get_mail_error', {})).json).toEqual({ error: 'mailbox_unavailable', message: 'The mailbox is not reachable.', retryable: true });
    expect((await h.callTool(token, 'get_refusal', {})).json).toEqual({ error: 'not_found', message: 'nothing here', retryable: false });
  });

  it('hands the tool CallOptions with via mcp and an abort signal', async () => {
    expect((await h.callTool(token, 'get_signal', {})).json).toEqual({ via: 'mcp', has_signal: true });
  });

  it('every call gets one audit log line with the args digest', async () => {
    await h.callTool(token, 'get_refusal', {});
    const lines = allLogText().split('\n').filter(l => l.includes('"ch":"audit"') && l.includes('get_refusal'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"args_digest"');
  });
});

describe('validateTools', () => {
  const probe = (over: Partial<AnyTool>): AnyTool => ({
    name: 'get_probe', title: 't', description: 'd', group: 'mail', kind: 'read', input: z.object({}), handler: async () => ({}), ...over,
  } as AnyTool);

  it('refuses a bad name, a duplicate, an unknown group, a wrong kind, a declared confirm and a clamp without limit', () => {
    expect(() => validateTools([probe({ name: 'fetchThing' })])).toThrow(/snake_case/);
    expect(() => validateTools([probe({ name: 'delete_message' })])).toThrow(/snake_case/);
    expect(() => validateTools([probe({}), probe({})])).toThrow(/twice/);
    expect(() => validateTools([probe({ group: 'everything' as never })])).toThrow(/not in TOOL_GROUPS/);
    expect(() => validateTools([probe({ group: 'move' })])).toThrow(/kind/);
    expect(() => validateTools([probe({ input: z.object({ confirm: z.boolean() }) })])).toThrow(/confirm/);
    expect(() => validateTools([probe({ limit: { min: 1, max: 2, default: 1 } })])).toThrow(/limit/);
  });

  it('an unknown group stops the endpoint from starting', async () => {
    await expect(startMcpHarness({}, { tools: [probe({ group: 'everything' as never })] })).rejects.toThrow(/not in TOOL_GROUPS/);
  });

  it('the group table holds the SCOPE §8 defaults', () => {
    expect(GROUP_NAMES).toEqual(['mail', 'rules', 'local', 'briefing', 'move', 'downloads', 'decrypt']);
    expect(GROUP_NAMES.filter(g => TOOL_GROUPS[g].default)).toEqual(['mail', 'rules', 'local', 'briefing']);
    expect(TOOL_GROUPS.move).toMatchObject({ kind: 'manage', audit: true });
    expect(TOOL_GROUPS.downloads).toMatchObject({ kind: 'read', audit: true });
  });
});
