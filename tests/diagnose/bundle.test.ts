/**
 * The paste-safe bundle (src/diagnose/bundle.ts, bundle-server.ts) and its legend: the sections, the access rules and
 * audit rows, the scrubber, and a canary for every input class — host name, user name, folder, subject, sender,
 * password, API key, webhook URL path, PGP key id, caller name — none of which may appear in a bundle; the legend maps
 * the tokens back.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { memoryDatabases } from '../../src/db.js';
import { collectKnownValues, createScrubber } from '../../src/diagnose/bundle.js';
import { createTokenizer, installKey } from '../../src/diagnose/tokens.js';
import { API_KEYS, SEED_PASSWORDS, startHarness, type Harness } from '../helpers/app.js';

const C = {
  host: 'imap.canary-bundle-host.example.test',
  user: 'canary.bundle.user@corp-canary.example.test',
  folder: 'Canary-Bundle-Folder',
  subject: 'Canary Bundle Subject Words',
  sender: 'canary-bundle-sender@evil-canary.example.test',
  password: 'pw-canary-bundle-Xy7Qw2',
  hookPath: '/canary-bundle-hook-path-0123',
  pgp: '9F3C2A1B4D5E6F70',
  name: 'Canary Bundle Account Name',
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    env: {
      MAILMANAGER_WRITES_ENABLED: 'true', MAILMANAGER_RULES_ENABLED: 'true',
      MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: 'https://hooks.example.test',
      MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify({ ...SEED_PASSWORDS, [`${C.user}@${C.host}`]: C.password }),
    },
  });
  h.deps.accounts.create({ id: 'canaryacct', name: C.name, host: C.host, username: C.user });
  h.fake.addFolder('soc', C.folder);
  h.deps.rules.create('soc', { name: 'canary rule', folder: C.folder, match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'Canary' }] }, actions: [{ type: 'mark_seen' }] });
  h.deps.webhooks!.store.create('soc', { name: 'canary-hook', url: `https://hooks.example.test${C.hookPath}`, folder: C.folder });
  h.fake.addMessage('soc', C.folder, { from: C.sender, subject: C.subject, text: 'canary body' });
  await h.deps.engine!.pollAccount('soc');
  h.fake.addMessage('soc', C.folder, { from: C.sender, subject: C.subject, text: 'canary body' });
  await h.deps.engine!.pollAccount('soc');
  // lines that SHOULD never be logged, pushed straight into the history: the scrubber is the second layer
  h.deps.diag!.logStore.push({ t: new Date().toISOString(), level: 'error', ch: 'mail', msg: `failed for ${C.user} at ${C.host} from ${C.sender}`, account: 'canaryacct', code: 'internal',
    note: `password ${C.password} key ${API_KEYS.admin} pgp ${C.pgp} url https://hooks.example.test${C.hookPath} ip 10.20.30.40 folder ${C.folder}` });
  h.deps.diag!.errorLog.record({ level: 'error', ch: 'mail', code: 'internal', template: 'mailbox call failed', frame: null, account_id: 'canaryacct', request_id: null, run_id: null, fields: { op: 'x' }, at: new Date().toISOString() });
  h.deps.diag!.flush();
  const g = h.deps.diag!.db.prepare("SELECT id FROM error_groups WHERE account_id = 'canaryacct'").get() as { id: number };
  await request(h.url).patch(`/api/v1/diagnose/errors/${g.id}`).set('Authorization', `Bearer ${h.apiKey('admin')}`).send({ state: 'acknowledged' });
});
afterAll(async () => { await h.close(); });

const get = (path: string, key: Parameters<Harness['apiKey']>[0] = 'admin') => request(h.url).get(`/api/v1${path}`).set('Authorization', `Bearer ${h.apiKey(key)}`);

describe('GET /diagnose/bundle', () => {
  it('has every section, sorted findings, and an attachment name', async () => {
    const r = await get('/diagnose/bundle');
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/attachment; filename="mailmanager-bundle-/);
    for (const k of ['format', 'build', 'config', 'findings', 'report', 'state', 'storage', 'network', 'errors', 'logs', 'process_runs', 'audit_counts_7d', 'schema_versions']) expect(r.body).toHaveProperty(k);
    expect(r.body.format).toBe('mailmanager-diagnostic-bundle/1');
    expect(r.body.config.variables.find((v: { name: string }) => v.name === 'MAILMANAGER_IMAP_CREDENTIALS')).toMatchObject({ state: 'set', secret: true });
    expect(r.body.schema_versions.diag).toEqual({ diag: 2 });
    const levels = r.body.findings.map((f: { level: string }) => f.level);
    expect([...levels].sort((a: string, b: string) => ['error', 'warn', 'info'].indexOf(a) - ['error', 'warn', 'info'].indexOf(b))).toEqual(levels);
    expect(r.body.logs.lines.length).toBeGreaterThan(0);
    expect(r.body.audit_counts_7d.length).toBeGreaterThan(0);
  });

  it('holds no canary of any class; the legend maps the tokens back', async () => {
    const r = await get('/diagnose/bundle?logs=all');
    const text = r.text;
    for (const [cls, v] of Object.entries({ ...C, apiKey: API_KEYS.admin, caller: 'test-admin', account: 'canaryacct', seedPassword: Object.values(SEED_PASSWORDS)[0] })) {
      expect({ cls, found: text.includes(v) || text.toLowerCase().includes(v.toLowerCase()) }).toEqual({ cls, found: false });
    }
    expect(text).not.toContain('10.20.30.40');
    expect(text).toMatch(/acct-[0-9a-f]{8}/);
    expect(text).toMatch(/host-[0-9a-f]{8}/);
    expect(text).toContain('[secret]');
    const legend = await get('/diagnose/bundle/legend');
    expect(legend.status).toBe(200);
    const byValue = new Map(legend.body.entries.map((e: { value: string; token: string }) => [e.value, e.token]));
    expect(text).toContain(byValue.get('canaryacct'));
    expect(text).toContain(byValue.get(C.host));
    expect(byValue.get(C.folder)).toMatch(/^folder-/);
    expect(legend.text).not.toContain(C.password);
    expect(legend.text).not.toContain(API_KEYS.admin);
  });

  it('unrestricted admin only; both reads are audited', async () => {
    for (const p of ['/diagnose/bundle', '/diagnose/bundle/legend']) {
      expect((await get(p, 'scopedAdmin')).status).toBe(403);
      expect((await get(p, 'write')).status).toBe(403);
    }
    const audit = await get('/audit?action=diagnose.bundle');
    expect(audit.body.entries.length).toBeGreaterThan(0);
    expect((await get('/audit?action=diagnose.legend')).body.entries.length).toBeGreaterThan(0);
    expect((await get('/diagnose/bundle?logs=bogus')).status).toBe(400);
  });
});

describe('scrubber', () => {
  const tk = createTokenizer(installKey(memoryDatabases().config));
  const s = createScrubber({ values: [{ cls: 'acct', value: 'soc' }, { cls: 'folder', value: 'Payroll 2026' }], secrets: ['s3cr3t-value'], keep: ['a'.repeat(40)] }, tk);
  it('replaces known values, secrets and generic shapes; keeps ids, times and codes', () => {
    const out = s.text('account soc folder Payroll 2026 secret s3cr3t-value mail x@y.example.test url https://h.example.test/p?q=1 ip 192.168.1.20 v6 fe80::1 id req-0123456789abcdef at 2026-12-17T10:00:00.000Z code mailbox_unavailable');
    expect(out).toBe(`account ${tk.token('acct', 'soc')} folder ${tk.token('folder', 'Payroll 2026')} secret [secret] mail ${tk.token('user', 'x@y.example.test')} url https://${tk.token('host', 'h.example.test')}/[path] ip ${tk.token('host', '192.168.1.20')} v6 ${tk.token('host', 'fe80::1')} id req-0123456789abcdef at 2026-12-17T10:00:00.000Z code mailbox_unavailable`);
    expect(s.text('societal')).toBe('societal');
    expect(s.text('a'.repeat(40))).toBe('a'.repeat(40));
    expect(s.text(`k ${'Ab1'.repeat(15)}`)).toBe('k [redacted]');
    expect(s.deep({ soc: ['soc', 1, null] })).toEqual({ [tk.token('acct', 'soc')]: [tk.token('acct', 'soc'), 1, null] });
  });

  it('collects known values from config.db, audit.db and the environment', () => {
    const dbs = memoryDatabases();
    const now = new Date().toISOString();
    dbs.config.prepare("INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES ('a1', 'Name One', 'mx.example.test', 993, 'implicit', 'u1@example.test', ?, ?)").run(now, now);
    const k = collectKnownValues({ config: dbs.config, audit: dbs.audit, env: { MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify({ 'u2@other.example.test': 'pw-long-enough' }) }, apiKeyNames: ['ops'] });
    expect(k.values).toEqual(expect.arrayContaining([{ cls: 'acct', value: 'a1' }, { cls: 'host', value: 'mx.example.test' }, { cls: 'user', value: 'u1@example.test' }, { cls: 'host', value: 'other.example.test' }, { cls: 'caller', value: 'key:ops' }]));
    expect(k.secrets).toContain('pw-long-enough');
  });
});
