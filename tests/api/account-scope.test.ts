/**
 * The account allow list (Principal.accounts, SCOPE §2), table-driven: every account-scoped REST route, called by
 * the harness's restricted keys (`scoped` = write ['soc'], `scopedAdmin` = admin ['soc']) against the OTHER
 * account `hr`, answers 403 forbidden / 404 account_not_found and returns none of `hr`'s data; nothing changes.
 * The MCP tools get the same check through their handlers with a restricted principal (an OAuth token never
 * carries an allow list today, but the tools must not rely on that).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { ALL_TOOLS } from '../../src/tools/index.js';
import type { ToolContext } from '../../src/mcp/registry.js';
import { log } from '../../src/log.js';
import type { Principal } from '../../src/types.js';
import { HOST, startHarness, type ApiKeyKind, type Harness } from '../helpers/app.js';

const HR_SECRET_SUBJECT = 'HR-only-subject-x9q';
const HR_NAME = 'HR shared mailbox';

let h: Harness;
let mid = '';
let rid = 0;
let wid = 0;
let did = 0;
let eid = 0;
const HR_HOOK_PATH = 'hr-hook-path-zz';

beforeAll(async () => {
  h = await startHarness({ env: { MAILMANAGER_WRITES_ENABLED: 'true', MAILMANAGER_PGP_ENABLED: 'true' } });
  // hr may be written to, so a refusal below can only come from the allow list
  h.deps.accounts.update('hr', { allow_writes: true });
  h.fake.addFolder('hr', 'Archive');
  const ref = h.fake.addMessage('hr', 'INBOX', { from: 'a@example.test', subject: HR_SECRET_SUBJECT, text: 'body', attachments: [{ filename: 'a.txt', content: 'x' }] });
  mid = encodeMessageId(ref);
  rid = h.deps.rules.create('hr', { name: 'hr rule', match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'x' }] }, actions: [{ type: 'mark_seen' }] }).id;
  h.deps.rules.recordRun({ rule_id: rid, account_id: 'hr', folder: 'INBOX', uidvalidity: 1, uid: ref.uid, message_id: null, subject: HR_SECRET_SUBJECT, outcome: 'dry_run', actions: [], code: null });
  h.deps.audit.begin({ principal: null, via: 'rest', action: 'message.move', accountId: 'hr', args: {} }).done('ok');
  const hooks = h.deps.webhooks!.store;
  wid = hooks.create('hr', { name: 'hr-hook', url: `https://hooks.example.test/${HR_HOOK_PATH}` }).id;
  hooks.recordArrivals('hr', 'INBOX', [wid], [{ uidvalidity: ref.uidvalidity, uid: ref.uid, received_at: null, size: 10 }], ref.uidvalidity, ref.uid);
  did = hooks.listDeliveries('hr', { limit: 1 }).deliveries[0].id;
  hooks.markFailed(did, 'too_many_attempts', 500, null, new Date().toISOString(), 'http_5xx');
  // an error group of hr (and one of soc)
  const occ = (account: string, template: string) => ({ level: 'warn' as const, ch: 'mail', code: 'mailbox_unavailable', template, frame: null, account_id: account, request_id: null, run_id: null, fields: { account }, at: new Date().toISOString() });
  h.deps.diag!.errorLog.record(occ('hr', 'hr mailbox call failed'));
  h.deps.diag!.errorLog.record(occ('soc', 'soc mailbox call failed'));
  h.deps.diag!.flush();
  eid = h.deps.diag!.db.prepare("SELECT id FROM error_groups WHERE account_id = 'hr'").get()!.id as number;
});
afterAll(async () => { await h.close(); });

type Method = 'get' | 'post' | 'patch' | 'delete';
interface Case { method: Method; path: () => string; body?: unknown; keys: ApiKeyKind[] }

const BOTH: ApiKeyKind[] = ['scoped', 'scopedAdmin'];
const CASES: Case[] = [
  { method: 'get', path: () => '/accounts/hr', keys: BOTH },
  { method: 'patch', path: () => '/accounts/hr', body: { name: 'renamed' }, keys: ['scopedAdmin'] },
  { method: 'patch', path: () => '/accounts/hr', body: { host: 'imap2.example.test' }, keys: ['scopedAdmin'] },
  { method: 'delete', path: () => '/accounts/hr', keys: ['scopedAdmin'] },
  { method: 'post', path: () => '/accounts/hr/test', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/accounts/hr/folders', keys: BOTH },
  { method: 'post', path: () => '/accounts/hr/folders', body: { path: 'New' }, keys: BOTH },
  { method: 'get', path: () => '/accounts/hr/messages', keys: BOTH },
  { method: 'get', path: () => `/accounts/hr/messages/${mid}`, keys: BOTH },
  { method: 'get', path: () => `/accounts/hr/messages/${mid}/raw`, keys: BOTH },
  { method: 'get', path: () => `/accounts/hr/messages/${mid}/attachments/0`, keys: BOTH },
  { method: 'get', path: () => `/accounts/hr/messages/${mid}?decrypt=true`, keys: BOTH },
  { method: 'get', path: () => `/accounts/hr/messages/${mid}/attachments/0?decrypt=true`, keys: BOTH },
  { method: 'get', path: () => `/accounts/hr/messages/${mid}/decrypted`, keys: BOTH },
  { method: 'get', path: () => '/accounts/hr/pgp', keys: ['scopedAdmin'] },
  { method: 'post', path: () => `/accounts/hr/messages/${mid}/move`, body: { destination: 'Archive' }, keys: BOTH },
  { method: 'post', path: () => `/accounts/hr/messages/${mid}/copy`, body: { destination: 'Archive' }, keys: BOTH },
  { method: 'post', path: () => `/accounts/hr/messages/${mid}/flags`, body: { add: ['\\Seen'], remove: [] }, keys: BOTH },
  { method: 'get', path: () => '/accounts/hr/rules', keys: BOTH },
  { method: 'post', path: () => '/accounts/hr/rules', body: { name: 'n', match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'y' }] }, actions: [{ type: 'mark_seen' }] }, keys: ['scopedAdmin'] },
  { method: 'get', path: () => `/accounts/hr/rules/${rid}`, keys: BOTH },
  { method: 'patch', path: () => `/accounts/hr/rules/${rid}`, body: { enabled: false }, keys: ['scopedAdmin'] },
  { method: 'delete', path: () => `/accounts/hr/rules/${rid}`, keys: ['scopedAdmin'] },
  { method: 'post', path: () => `/accounts/hr/rules/${rid}/test`, body: { limit: 5 }, keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/accounts/hr/rule-runs', keys: BOTH },
  { method: 'get', path: () => '/accounts/hr/webhooks', keys: BOTH },
  { method: 'post', path: () => '/accounts/hr/webhooks', body: { name: 'n', url: 'https://hooks.example.test/n' }, keys: ['scopedAdmin'] },
  { method: 'get', path: () => `/accounts/hr/webhooks/${wid}`, keys: BOTH },
  { method: 'patch', path: () => `/accounts/hr/webhooks/${wid}`, body: { enabled: false }, keys: ['scopedAdmin'] },
  { method: 'patch', path: () => `/accounts/hr/webhooks/${wid}`, body: { name: 'renamed' }, keys: ['scopedAdmin'] },
  { method: 'delete', path: () => `/accounts/hr/webhooks/${wid}`, keys: ['scopedAdmin'] },
  { method: 'post', path: () => `/accounts/hr/webhooks/${wid}/test`, keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/accounts/hr/webhook-deliveries', keys: BOTH },
  { method: 'post', path: () => `/accounts/hr/webhook-deliveries/${did}/retry`, keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/audit?account=hr', keys: ['scopedAdmin'] },
  { method: 'post', path: () => '/diagnose/accounts/hr/test', keys: ['scopedAdmin'] },
  // process-wide diagnose routes: an admin with an account allow list is refused outright
  { method: 'get', path: () => '/diagnose', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/logs', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/storage', keys: ['scopedAdmin'] },
  { method: 'post', path: () => '/diagnose/storage/diag/vacuum', keys: ['scopedAdmin'] },
  { method: 'post', path: () => '/diagnose/storage/diag/checkpoint', keys: ['scopedAdmin'] },
  { method: 'post', path: () => '/diagnose/storage/config/backup', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/logs/history', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/logs/history?account=hr', keys: ['scopedAdmin'] },
  { method: 'post', path: () => '/diagnose/accounts/hr/trace', body: { minutes: 1 }, keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/accounts/hr/trace', keys: ['scopedAdmin'] },
  { method: 'delete', path: () => '/diagnose/accounts/hr/trace', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/bundle', keys: ['scopedAdmin'] },
  { method: 'get', path: () => '/diagnose/bundle/legend', keys: ['scopedAdmin'] },
  // the error log is scoped like audit: another account's group is "not found"
  { method: 'get', path: () => `/diagnose/errors/${eid}`, keys: ['scopedAdmin'] },
  { method: 'patch', path: () => `/diagnose/errors/${eid}`, body: { state: 'resolved' }, keys: ['scopedAdmin'] },
];

function send(c: Case, key: ApiKeyKind): request.Test {
  const r = request(h.url)[c.method](`/api/v1${c.path()}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`);
  return c.body === undefined ? r : r.set('Content-Type', 'application/json').send(JSON.stringify(c.body));
}

describe('REST: a restricted key against another account', () => {
  for (const c of CASES) {
    for (const key of c.keys) {
      it(`${c.method.toUpperCase()} ${c.path().replace(mid || '\u0000', ':mid').replace(/\/rules\/\d+/, '/rules/:rid').replace(/\/webhooks\/\d+/, '/webhooks/:wid').replace(/\/webhook-deliveries\/\d+/, '/webhook-deliveries/:did').replace(/\/errors\/\d+/, '/errors/:eid')} as ${key}`, async () => {
        const r = await send(c, key);
        expect([403, 404]).toContain(r.status);
        expect(['forbidden', 'account_not_found', 'not_found']).toContain(r.body.error);
        expect(r.text).not.toContain(HR_SECRET_SUBJECT);
        expect(r.text).not.toContain(HR_NAME);
        expect(r.text).not.toContain(HR_HOOK_PATH);
      });
    }
  }

  it('changed nothing on hr', () => {
    expect(h.deps.accounts.get('hr')).toMatchObject({ name: HR_NAME, host: 'imap.example.test' });
    expect(h.deps.rules.get('hr', rid)).toMatchObject({ enabled: true });
    expect(h.deps.rules.list('hr')).toHaveLength(1);
    const inbox = h.fake.messages('hr', 'INBOX');
    expect(inbox).toHaveLength(1);
    expect(inbox[0].flags).not.toContain('\\Seen');
    expect(h.fake.messages('hr', 'Archive')).toHaveLength(0);
    expect(h.deps.webhooks!.store.list('hr')).toEqual([expect.objectContaining({ id: wid, name: 'hr-hook', enabled: true })]);
    expect(h.deps.webhooks!.store.delivery(did)).toMatchObject({ status: 'failed' });
  });

  it('diagnose/state: a restricted admin sees only its accounts and no instance-level section', async () => {
    const r = await request(h.url).get('/api/v1/diagnose/state').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('scopedAdmin')}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ scoped: true, process: null, rules: null, watcher: null, sender: null, diagnostics: null });
    expect(r.body.accounts.map((a: { id: string }) => a.id)).toEqual(['soc']);
    expect(r.text).not.toContain('"hr"');
    expect(r.text).not.toContain(HR_NAME);
  });

  it('lists, status and audit show only the allowed accounts', async () => {
    for (const key of BOTH) {
      const list = await request(h.url).get('/api/v1/accounts').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`);
      expect(list.body.accounts.map((a: { id: string }) => a.id)).toEqual(['soc']);
      const status = await request(h.url).get('/api/v1/status').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`);
      expect(status.body.accounts.map((a: { id: string }) => a.id)).toEqual(['soc']);
      expect(status.text).not.toContain(HR_NAME);
    }
    const audit = await request(h.url).get('/api/v1/audit').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('scopedAdmin')}`);
    expect(audit.status).toBe(200);
    expect(audit.body.entries.every((e: { account_id: string | null }) => e.account_id === 'soc')).toBe(true);
    const errs = await request(h.url).get('/api/v1/diagnose/errors').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('scopedAdmin')}`);
    expect(errs.status).toBe(200);
    expect(errs.body.groups.map((g: { account_id: string }) => g.account_id)).toEqual(['soc']);
    const exp = await request(h.url).get('/api/v1/diagnose/errors/export').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('scopedAdmin')}`);
    expect(exp.status).toBe(200);
    expect(exp.text).not.toContain('hr mailbox');
    expect(exp.text).toContain('soc mailbox');
    // a purge by the restricted admin removes only its own accounts' groups; hr's group is untouched
    const purge = await request(h.url).delete('/api/v1/diagnose/errors?state=all').set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('scopedAdmin')}`);
    expect(purge.status).toBe(200);
    expect(h.deps.diag!.db.prepare('SELECT state FROM error_groups WHERE id = ?').get(eid)).toEqual({ state: 'open' });
    expect(h.deps.diag!.db.prepare("SELECT COUNT(*) AS n FROM error_groups WHERE account_id = 'soc'").get()).toEqual({ n: 0 });
  });
});

describe('MCP tools: a restricted principal against another account', () => {
  const restricted: Principal = { kind: 'user', name: 'r', sub: 'sub-r', role: 'admin', groups: [], scopes: [], clientId: 'c', accounts: ['soc'] };
  const ctx = (): ToolContext => {
    const ac = new AbortController();
    return {
      deps: h.deps, config: h.config, principal: restricted, call: { signal: ac.signal, via: 'mcp' }, signal: ac.signal,
      deadline: Date.now() + 10_000, log: log.tool, budgetBytes: h.config.mcp.replyBudgetBytes,
    };
  };
  const tool = (name: string) => {
    const t = ALL_TOOLS.find(x => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  const ARGS: Record<string, Record<string, unknown>> = {
    list_folders: { account: 'hr' },
    search_messages: { account: 'hr' },
    get_message: { account: 'hr', message_id: '' },
    list_rules: { account: 'hr' },
    list_rule_runs: { account: 'hr' },
    list_audit_log: { account: 'hr' },
    move_message: { account: 'hr', message_id: '', destination: 'Archive' },
    set_message_flags: { account: 'hr', message_id: '', add: ['\\Seen'] },
    get_message_attachment: { account: 'hr', message_id: '', index: 0 },
    get_message_raw: { account: 'hr', message_id: '' },
    get_message_decrypted: { account: 'hr', message_id: '' },
  };

  it('every tool that takes an account is in the table', () => {
    const withAccount = ALL_TOOLS.filter(t => 'account' in t.input.shape).map(t => t.name).sort();
    expect(withAccount).toEqual(Object.keys(ARGS).sort());
  });

  for (const name of Object.keys(ARGS)) {
    it(name, async () => {
      const args = { ...ARGS[name] };
      if ('message_id' in args) args.message_id = mid;
      const parsed = tool(name).input.parse(args);
      await expect(tool(name).handler(ctx(), parsed)).rejects.toMatchObject({ code: expect.stringMatching(/^(forbidden|account_not_found)$/) });
    });
  }

  it('list_accounts / get_status / list_audit_log (no filter) show only allowed accounts', async () => {
    const la = await tool('list_accounts').handler(ctx(), {});
    expect(JSON.stringify(la)).not.toContain(HR_NAME);
    const st = await tool('get_status').handler(ctx(), {});
    expect((st.accounts as Array<{ id: string }>).map(a => a.id)).toEqual(['soc']);
    const audit = await tool('list_audit_log').handler(ctx(), { limit: 50 });
    expect((audit.rows as Array<{ account_id: string | null }>).every(r => r.account_id === 'soc')).toBe(true);
  });
});
