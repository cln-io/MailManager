/**
 * Rule routes on the real app (tests/helpers/app.ts startHarness): the real auth chain (API keys of the harness),
 * rule store, audit log and MailService on the fake mailboxes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { HOST, startHarness, type ApiKeyKind, type Harness } from '../helpers/app.js';

describe('rule routes', () => {
  let h: Harness;
  let key: ApiKeyKind = 'admin';

  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => { await h.close(); });

  beforeEach(() => {
    key = 'admin';
    h.deps.db.exec('DELETE FROM rules;');
    h.deps.dbs!.history.exec('DELETE FROM rule_runs;');
    h.deps.dbs!.audit.exec('DELETE FROM audit;');
  });

  async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; json: any }> {
    let r = request(h.url)[method.toLowerCase() as 'get'](`/api/v1${path}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`);
    if (body !== undefined) r = r.set('Content-Type', 'application/json').send(JSON.stringify(body));
    const res = await r;
    return { status: res.status, json: res.text ? JSON.parse(res.text) : null };
  }

  const auditRows = () => h.deps.audit.list({ limit: 50 }).reverse().map(r => [r.action, r.account_id, r.outcome]);

  const ruleBody = {
    name: 'spam',
    match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'spam' }] },
    actions: [{ type: 'move', folder: 'Junk' }],
  };

  it('CRUD round trip with audit rows', async () => {
    const created = await call('POST', '/accounts/soc/rules', ruleBody);
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ account_id: 'soc', mode: 'dry_run', enabled: true });
    const id = created.json.id;
    expect((await call('GET', '/accounts/soc/rules')).json.rules.map((r: any) => r.id)).toEqual([id]);
    expect((await call('GET', `/accounts/soc/rules/${id}`)).json.name).toBe('spam');
    const patched = await call('PATCH', `/accounts/soc/rules/${id}`, { mode: 'live' });
    expect(patched.status).toBe(200);
    expect(patched.json.mode).toBe('live');
    expect((await call('DELETE', `/accounts/soc/rules/${id}`)).json).toEqual({ ok: true, id });
    expect((await call('GET', `/accounts/soc/rules/${id}`)).json.error).toBe('rule_not_found');
    expect((await call('DELETE', `/accounts/soc/rules/${id}`)).status).toBe(404);
    expect(auditRows()).toEqual([
      ['rule.create', 'soc', 'ok'], ['rule.update', 'soc', 'ok'], ['rule.delete', 'soc', 'ok'], ['rule.delete', 'soc', 'error'],
    ]);
  });

  it('refuses an invalid rule with a fixed message and writes no audit row', async () => {
    const res = await call('POST', '/accounts/soc/rules', { ...ruleBody, actions: [{ type: 'move', folder: 'A' }, { type: 'mark_seen' }] });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: 'invalid_argument', retryable: false });
    expect(res.json.message).toContain('move must be the last action');
    expect(auditRows()).toHaveLength(0);
  });

  it('roles: read may list, not create; admin needed for changes and test', async () => {
    key = 'read';
    expect((await call('GET', '/accounts/soc/rules')).status).toBe(200);
    expect((await call('POST', '/accounts/soc/rules', ruleBody)).status).toBe(403);
    key = 'write';
    expect((await call('POST', '/accounts/soc/rules', ruleBody)).status).toBe(403);
  });

  it('an account outside the principal list answers like a missing one', async () => {
    key = 'scopedAdmin';
    const hidden = await call('GET', '/accounts/hr/rules');
    const missing = await call('GET', '/accounts/nope/rules');
    expect(hidden.status).toBe(404);
    // the same body apart from the per-request id
    expect({ ...hidden.json, request_id: 'x' }).toEqual({ ...missing.json, request_id: 'x' });
    expect(hidden.json.error).toBe('account_not_found');
    expect((await call('GET', '/accounts/hr/rule-runs')).status).toBe(404);
  });

  it('a rule of another account is not found', async () => {
    const created = await call('POST', '/accounts/soc/rules', ruleBody);
    expect((await call('GET', `/accounts/hr/rules/${created.json.id}`)).status).toBe(404);
    expect((await call('GET', '/accounts/soc/rules/abc')).json.error).toBe('rule_not_found');
  });

  it('test evaluates the newest messages and never acts', async () => {
    const created = await call('POST', '/accounts/soc/rules', { ...ruleBody, mode: 'live' });
    const before = h.fake.messages('soc', 'INBOX').length;
    h.fake.addMessage('soc', 'INBOX', { from: 'a@sender.example.test', subject: 'old spam' });
    const hello = h.fake.addMessage('soc', 'INBOX', { from: 'a@sender.example.test', subject: 'hello' });
    const spam = h.fake.addMessage('soc', 'INBOX', { from: 'a@sender.example.test', subject: 'SPAM!' });
    const res = await call('POST', `/accounts/soc/rules/${created.json.id}/test`, { limit: 2 });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ rule_id: created.json.id, folder: 'INBOX', uidvalidity: spam.uidvalidity });
    expect(res.json.messages.map((m: any) => [m.uid, m.subject, m.matched, m.actions])).toEqual([
      [spam.uid, 'SPAM!', true, [{ type: 'move', folder: 'Junk' }]],
      [hello.uid, 'hello', false, []],
    ]);
    expect(h.fake.messages('soc', 'INBOX')).toHaveLength(before + 3);
    expect(auditRows().filter(r => String(r[0]).startsWith('message.'))).toEqual([]);
    expect((await call('GET', '/accounts/soc/rule-runs')).json.runs).toEqual([]);
  });

  it('test fetches the headers a rule reads over the same UIDs', async () => {
    const created = await call('POST', '/accounts/soc/rules', { ...ruleBody, match: { mode: 'all', conditions: [{ field: 'header:X-Spam', op: 'equals', value: 'yes' }] } });
    h.fake.addFolder('soc', 'Hdr');
    await call('PATCH', `/accounts/soc/rules/${created.json.id}`, { folder: 'Hdr' });
    const m1 = h.fake.addMessage('soc', 'Hdr', { from: 'a@sender.example.test', subject: 'one' });
    const m2 = h.fake.addMessage('soc', 'Hdr', { from: 'a@sender.example.test', subject: 'two', headers: { 'X-Spam': 'YES' } });
    const m3 = h.fake.addMessage('soc', 'Hdr', { from: 'a@sender.example.test', subject: 'three' });
    const res = await call('POST', `/accounts/soc/rules/${created.json.id}/test`, {});
    expect(res.status).toBe(200);
    expect(res.json.messages.map((m: any) => [m.uid, m.matched])).toEqual([[m3.uid, false], [m2.uid, true], [m1.uid, false]]);
  });

  it('test refuses a bad limit', async () => {
    const created = await call('POST', '/accounts/soc/rules', ruleBody);
    for (const body of [{ limit: 0 }, { limit: 101 }, { limit: 'x' }, { limit: 2.5 }, { other: 1 }]) {
      expect((await call('POST', `/accounts/soc/rules/${created.json.id}/test`, body)).status).toBe(400);
    }
  });

  it('rule-runs: keyset pages, rule filter, bad query refused', async () => {
    const created = await call('POST', '/accounts/soc/rules', ruleBody);
    for (let uid = 1; uid <= 3; uid++) h.deps.rules.recordRun({ rule_id: created.json.id, account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid, message_id: null, subject: 's', outcome: 'dry_run', actions: [], code: null });
    const p1 = await call('GET', '/accounts/soc/rule-runs?limit=2');
    expect(p1.json.runs.map((r: any) => [r.uid, r.uidvalidity])).toEqual([[3, 1], [2, 1]]);
    const p2 = await call('GET', `/accounts/soc/rule-runs?limit=2&before_id=${p1.json.next_before_id}`);
    expect(p2.json.runs.map((r: any) => r.uid)).toEqual([1]);
    expect(p2.json.next_before_id).toBeNull();
    expect((await call('GET', `/accounts/soc/rule-runs?rule_id=${created.json.id + 1}`)).json.runs).toEqual([]);
    expect((await call('GET', '/accounts/soc/rule-runs?limit=201')).status).toBe(400);
    expect((await call('GET', '/accounts/soc/rule-runs?before_id=-1')).status).toBe(400);
  });
});
