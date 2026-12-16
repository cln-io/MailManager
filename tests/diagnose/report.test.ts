import { describe, expect, it } from '@jest/globals';
import { DB_SCHEMAS } from '../../src/db.js';
import { buildDiagnoseReport } from '../../src/diagnose/report.js';
import { hostToken } from '../../src/diagnose/redact.js';
import type { Deps } from '../../src/types.js';
import { assertNoCanary, canaryEnv, CANARY, makeAccount, makeConfig, makeDeps, makeRule, principal } from './fixtures.js';

const codes = (deps: Deps): string[] => buildDiagnoseReport(deps, principal(), { env: canaryEnv() }).findings.map(f => f.code);

describe('diagnose report', () => {
  it('contains no planted canary value anywhere', () => {
    const deps = makeDeps({
      accounts: [makeAccount(), makeAccount({ id: 'other', username: 'nobody@example.test', last_error: 'mailbox_auth_failed', last_error_at: '2026-12-16T09:00:00.000Z', tls_verify: false })],
      rules: [makeRule()],
    });
    const report = buildDiagnoseReport(deps, principal(), { env: canaryEnv() });
    assertNoCanary(JSON.stringify(report));
  });

  it('shows env variables by name with set / unset and the secret source, never a value', () => {
    const r = buildDiagnoseReport(makeDeps(), principal(), { env: { ...canaryEnv(), MAILMANAGER_API_KEYS: '/run/secrets/does-not-exist-here' } });
    const row = (n: string) => r.env.find(e => e.name === n);
    expect(row('MAILMANAGER_API_KEYS')).toEqual({ name: 'MAILMANAGER_API_KEYS', state: 'set', secret: true, source: 'file', file_readable: false });
    expect(row('MAILMANAGER_IMAP_CREDENTIALS')).toMatchObject({ state: 'set', secret: true, source: 'inline' });
    expect(row('MAILMANAGER_OIDC_ISSUER')).toEqual({ name: 'MAILMANAGER_OIDC_ISSUER', state: 'set', secret: false });
    expect(row('MAILMANAGER_RULES_ENABLED')).toMatchObject({ state: 'unset' });
    // CLI-only variables are not the server's
    expect(row('MAILMANAGER_TOKEN')).toBeUndefined();
    expect(r.env.every(e => Object.keys(e).every(k => ['name', 'state', 'secret', 'source', 'file_readable'].includes(k)))).toBe(true);
  });

  it('reduces config problem lines to the variable names they mention', () => {
    const r = buildDiagnoseReport(makeDeps(), principal(), { env: {} });
    expect(r.config).toMatchObject({ ok: false, errors: 1, mcp_errors: 1, variables_in_errors: ['MAILMANAGER_OIDC_JWKS_URL'] });
    expect(r.config.variables_in_mcp_errors).toEqual(['MAILMANAGER_ALLOWED_HOSTS', 'MAILMANAGER_MCP_RESOURCE_URL']);
  });

  it('shows accounts by id with a host token, credential state and rule counts', () => {
    const r = buildDiagnoseReport(makeDeps({ rules: [makeRule(), makeRule({ id: 2, enabled: false })] }), principal(), { env: {} });
    expect(r.accounts).toHaveLength(1);
    expect(r.accounts[0]).toMatchObject({ id: 'soc', host: hostToken(CANARY.host), credential: 'found', connected: true, rules: { total: 2, enabled: 1, live: 1 } });
    expect(r.db).toMatchObject({ ok: true, writable: true, schema_version: DB_SCHEMAS.config.version });
    expect(r.db.tables).toMatchObject({ accounts: 0, rules: 0, audit: 0 });
  });

  it('limits the accounts to the caller\'s allow list', () => {
    const deps = makeDeps({ accounts: [makeAccount(), makeAccount({ id: 'hr' })] });
    expect(buildDiagnoseReport(deps, principal({ accounts: ['hr'] }), { env: {} }).accounts.map(a => a.id)).toEqual(['hr']);
  });

  it('raises the expected findings', () => {
    const cfg = makeConfig({ auth: { ...makeConfig().auth, oidcConfigured: false, apiKeys: [] } });
    const deps = makeDeps({
      config: cfg,
      accounts: [
        makeAccount(),
        makeAccount({ id: 'nocred', username: 'someone-else@example.test' }),
        makeAccount({ id: 'broken', last_ok_at: '2026-12-15T00:00:00.000Z', last_error: 'mailbox_unavailable', last_error_at: '2026-12-16T00:00:00.000Z' }),
        makeAccount({ id: 'insecure', tls_verify: false }),
      ],
      rules: [makeRule()],
    });
    const c = codes(deps);
    for (const want of ['config_errors', 'mcp_config_errors', 'no_login_path', 'writes_off_live_rule', 'rules_engine_off', 'account_no_credential', 'account_last_error', 'account_tls_verify_refused']) {
      expect(c).toContain(want);
    }
    const r = buildDiagnoseReport(deps, principal(), { env: {} });
    expect(r.findings.find(f => f.code === 'account_no_credential')?.account).toBe('nocred');
    // errors first
    const levels = r.findings.map(f => f.level);
    expect(levels.indexOf('error')).toBeLessThan(levels.indexOf('warn'));
    for (const f of r.findings) expect(Object.keys(f).sort()).toEqual(f.account ? ['account', 'code', 'fix', 'level', 'message'] : ['code', 'fix', 'level', 'message']);
  });

  it('account writes off with writes on globally gives the account-level finding', () => {
    const cfg = makeConfig({ mail: { ...makeConfig().mail, writesEnabled: true } });
    expect(codes(makeDeps({ config: cfg, rules: [makeRule()] }))).toContain('account_writes_off_live_rule');
    expect(codes(makeDeps({ config: cfg, rules: [makeRule({ mode: 'dry_run' })] }))).not.toContain('account_writes_off_live_rule');
  });

  it('reports a database that cannot be written', () => {
    const deps = makeDeps();
    const real = deps.db;
    const fake = new Proxy(real, {
      get(target, prop) {
        if (prop === 'exec') return (sql: string) => { if (/BEGIN IMMEDIATE/.test(sql)) throw new Error('attempt to write a readonly database'); return target.exec(sql); };
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const r = buildDiagnoseReport({ ...deps, db: fake }, principal(), { env: {} });
    expect(r.db.writable).toBe(false);
    expect(r.findings.map(f => f.code)).toContain('db_not_writable');
  });

  it('a clean setup has no error findings', () => {
    const cfg = makeConfig({ errors: [], mcpErrors: [], mail: { ...makeConfig().mail, writesEnabled: true } });
    const deps = makeDeps({ config: cfg, accounts: [makeAccount({ allow_writes: true })], rules: [] });
    const r = buildDiagnoseReport(deps, principal(), { env: {} });
    expect(r.findings.filter(f => f.level === 'error')).toEqual([]);
  });
});
