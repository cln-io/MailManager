/**
 * The resolved-secret scrub (src/diagnose/secret-scrub.ts) of every paste-safe answer: each secret is provisioned
 * the three ways the server reads it — inline, a variable holding a file path, and the variable unset with a file
 * named after it in SECRETS_DIR — plus files named inside a JSON secret. Each canary is planted in a log line, an
 * error sample, a finding text and a config warning, as written AND base64 / hex / URL-encoded; none of those forms
 * may appear in the API bundle, the offline doctor bundle, or the other diagnose answers (logs, error log, export).
 * The canaries are deliberately shaped so the generic "long opaque string" rule cannot catch them alone (spaces,
 * short), so a pass proves the resolved list did the work.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { doctorBundle, runDoctor } from '../../src/diagnose/doctor.js';
import { resolveSecrets, scrubSecrets } from '../../src/diagnose/secret-scrub.js';
import { API_KEYS, SEED_PASSWORDS, startHarness, type Harness } from '../helpers/app.js';

const S = {
  apiKey: 'mm_CanaryApiKey0123456789abcdefABCDEF',
  password: 'pw canary 7Qx!',
  filePassword: 'pw file canary 9Zk',
  hookSecret: 'hook-canary-secret-0123456789-abcdefgh',
  proxySecret: 'proxy-canary-secret-0123456789-abcdefg',
  passphrase: 'phrase canary 42 ok',
  armorLine: 'CanaryArmorLineAAAABBBBCCCCDDDDEEEEFFFF',
};
const forms = (v: string): Record<string, string> => ({
  plain: v, base64: Buffer.from(v).toString('base64'), base64url: Buffer.from(v).toString('base64url'),
  hex: Buffer.from(v).toString('hex'), url: encodeURIComponent(v),
});

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

type Mode = 'inline' | 'file' | 'secrets_dir';

/** The env for one provisioning mode; files go in a fresh directory. */
function provision(mode: Mode): { env: Record<string, string | undefined>; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-secrets-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pwFile = path.join(dir, 'imap-pw'); fs.writeFileSync(pwFile, `${S.filePassword}\n`);
  const keyFile = path.join(dir, 'pgp.asc');
  const block = ['PGP', 'PRIVATE', 'KEY', 'BLOCK'].join(' '); // spelled apart: the repository holds no armor header
  fs.writeFileSync(keyFile, `-----BEGIN ${block}-----\n\n${S.armorLine}\n=abcd\n-----END ${block}-----\n`);
  const values: Record<string, string> = {
    MAILMANAGER_API_KEYS: JSON.stringify([
      { name: 'test-read', key: API_KEYS.read, role: 'read' }, { name: 'test-write', key: API_KEYS.write, role: 'write' },
      { name: 'test-admin', key: API_KEYS.admin, role: 'admin' }, { name: 'test-scoped', key: API_KEYS.scoped, role: 'write', accounts: ['soc'] },
      { name: 'test-scoped-admin', key: API_KEYS.scopedAdmin, role: 'admin', accounts: ['soc'] }, { name: 'canary-key', key: S.apiKey, role: 'read' },
    ]),
    MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify({ ...SEED_PASSWORDS, 'canary-user@imap.example.test': S.password, 'canary-file@imap.example.test': pwFile }),
    MAILMANAGER_WEBHOOK_SECRETS: JSON.stringify({ '*': S.hookSecret }),
    MAILMANAGER_UI_PROXY_SECRET: S.proxySecret,
    MAILMANAGER_PGP_KEYS: JSON.stringify({ soc: { private_key: keyFile, passphrase: S.passphrase } }),
  };
  const env: Record<string, string | undefined> = { SECRETS_DIR: path.join(dir, 'run-secrets') };
  fs.mkdirSync(env.SECRETS_DIR!);
  for (const [k, v] of Object.entries(values)) {
    if (mode === 'inline') env[k] = v;
    else if (mode === 'file') { const f = path.join(dir, k.toLowerCase()); fs.writeFileSync(f, v); env[k] = f; }
    else { fs.writeFileSync(path.join(env.SECRETS_DIR!, k), v); env[k] = undefined; }
  }
  return { env, dir };
}

/** Plants every canary form in a log line, an error sample, a finding text (an account's last error) and a config warning. */
function plant(h: Harness): void {
  const all = Object.values(S).flatMap(v => Object.values(forms(v))).join(' | ');
  h.deps.diag!.logStore.push({ t: new Date().toISOString(), level: 'error', ch: 'mail', msg: `leak ${all}`, code: 'internal', note: all });
  h.deps.diag!.errorLog.record({ level: 'error', ch: 'mail', code: 'internal', template: `leak ${S.password}`, frame: null, account_id: '', request_id: null, run_id: null, fields: { op: all }, at: new Date().toISOString() });
  h.deps.diag!.flush();
  h.deps.dbs!.config.prepare("UPDATE accounts SET last_error = ?, last_error_at = ? WHERE id = 'soc'").run(`auth ${all}`, new Date().toISOString());
  h.deps.config.warnings.push(`MAILMANAGER_UI_PROXY_SECRET leak ${all}`);
}

function expectNoCanary(label: string, text: string): void {
  for (const [name, v] of Object.entries(S)) {
    for (const [form, f] of Object.entries(forms(v))) expect({ label, name, form, found: text.includes(f) }).toEqual({ label, name, form, found: false });
  }
}

describe.each<Mode>(['inline', 'file', 'secrets_dir'])('secrets provisioned %s', mode => {
  let h: Harness;
  let env: NodeJS.ProcessEnv;
  it('starts with the secrets resolved', async () => {
    const p = provision(mode);
    const dataDir = path.join(p.dir, 'data');
    h = await startHarness({ dataDir, env: { ...p.env, MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: 'https://hooks.example.test' } });
    cleanups.push(() => h.close());
    env = { ...h.deps.env };
    expect(h.deps.config.errors).toEqual([]);
    plant(h);
  });

  it('API bundle: no canary in any form', async () => {
    const r = await request(h.url).get('/api/v1/diagnose/bundle?logs=all').set('Authorization', `Bearer ${h.apiKey('admin')}`);
    expect(r.status).toBe(200);
    expectNoCanary('bundle', r.text);
    expect(r.text).toContain('leak');
    expect(r.text).toContain('[secret]');
  });

  it('other diagnose answers: no canary in any form', async () => {
    const auth = `Bearer ${h.apiKey('admin')}`;
    for (const p of ['/diagnose/logs/history?level=debug', '/diagnose/logs/history?format=ndjson', '/diagnose/errors', '/diagnose/errors/export', '/diagnose', '/diagnose/state', '/diagnose/logs']) {
      const r = await request(h.url).get(`/api/v1${p}`).set('Authorization', auth);
      expect({ p, status: r.status }).toEqual({ p, status: 200 });
      expectNoCanary(p, r.text);
      if (p.startsWith('/diagnose/logs/history') || p.startsWith('/diagnose/errors')) expect({ p, planted: r.text.includes('leak') }).toEqual({ p, planted: true });
    }
  });

  it('offline doctor bundle (next to the running server): no canary in any form', () => {
    const d = runDoctor({ env, dataDir: path.dirname(h.deps.config.dbPaths!.config) });
    try {
      const text = JSON.stringify(doctorBundle(d, env));
      expectNoCanary('doctor', text);
      expect(text).toContain('leak'); // the planted log line and finding are in it
      expect(text).toContain('[secret]');
      expect(JSON.parse(text).secrets_not_readable_here).toEqual([]);
    } finally { d.close(); }
  });
});

describe('a secret file doctor cannot read', () => {
  it('is named, and the pattern rules still apply', async () => {
    if (process.getuid?.() === 0) return; // root reads a mode-0000 file
    const p = provision('file');
    const h = await startHarness({ dataDir: path.join(p.dir, 'data'), env: p.env });
    cleanups.push(() => h.close());
    plant(h);
    const env = { ...h.deps.env };
    fs.chmodSync(env.MAILMANAGER_WEBHOOK_SECRETS!, 0o000);
    cleanups.push(() => fs.chmodSync(env.MAILMANAGER_WEBHOOK_SECRETS!, 0o600));
    const d = runDoctor({ env, dataDir: path.dirname(h.deps.config.dbPaths!.config) });
    try {
      const b = doctorBundle(d, env) as { secrets_not_readable_here: string[] };
      expect(b.secrets_not_readable_here).toEqual(['MAILMANAGER_WEBHOOK_SECRETS']);
      expect(d.report.checks.find(c => c.check === 'secret MAILMANAGER_WEBHOOK_SECRETS')).toMatchObject({ ok: false });
      // the 38-character signing secret still goes by the long-opaque-string rule
      expect(JSON.stringify(b)).not.toContain(S.hookSecret);
    } finally { d.close(); }
  });
});

describe('resolveSecrets: schema-aware per secret document', () => {
  const N = { imapName: 'imap name canary 1', imapRole: 'imap role canary 2', hookName: 'hook name canary 3', hookAccounts: 'hook accounts canary 4', pgpName: 'pgp name canary 5', pgpRole: 'pgp role canary 6', apiOther: 'api other field canary 7' };
  const hit = (forms: string[], v: string): boolean => scrubSecrets(`x ${v} y`, forms) !== `x ${v} y`;

  it('properties named name / role / accounts are secret everywhere except the API key labels', () => {
    const r = resolveSecrets({
      SECRETS_DIR: '/nonexistent-secrets-dir',
      MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify({ 'u@imap.example.test': { name: N.imapName, role: N.imapRole } }),
      MAILMANAGER_WEBHOOK_SECRETS: JSON.stringify({ '*': { name: N.hookName, accounts: [N.hookAccounts] } }),
      MAILMANAGER_PGP_KEYS: JSON.stringify({ soc: { name: N.pgpName, role: N.pgpRole } }),
      MAILMANAGER_API_KEYS: JSON.stringify([{ name: 'readable-label', role: 'admin', accounts: ['soc'], key: S.apiKey, other: N.apiOther }]),
    });
    for (const [k, v] of Object.entries(N)) expect({ k, scrubbed: hit(r.forms, v) }).toEqual({ k, scrubbed: true });
    expect(hit(r.forms, S.apiKey)).toBe(true);
    expect(hit(r.forms, 'readable-label')).toBe(false);
    expect(r.usernameForms).toEqual(expect.arrayContaining(['u@imap.example.test']));
  });

  it('an unparseable document: the raw text and each line are secret', () => {
    const raw = 'not json canary line one\nsecond canary line two';
    const r = resolveSecrets({ SECRETS_DIR: '/nonexistent-secrets-dir', MAILMANAGER_WEBHOOK_SECRETS: raw });
    expect(hit(r.forms, raw)).toBe(true);
    expect(hit(r.forms, 'second canary line two')).toBe(true);
    expect(hit(r.forms, 'not json canary line one')).toBe(true);
  });
});
