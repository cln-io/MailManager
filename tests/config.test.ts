import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialKey, normalizeCredentialKey, parseBool, readConfig, sha256Hex } from '../src/config.js';
import { ENV_VARS, knownEnvNames, mcpEnableVar } from '../src/env-vars.js';
import { GROUP_NAMES, TOOL_GROUPS } from '../src/groups.js';

const BASE = { SECRETS_DIR: '/nonexistent-secrets-dir' };
const KEY = 'mm_' + 'k'.repeat(40);
const cfg = (env: Record<string, string> = {}) => readConfig({ ...BASE, ...env });

describe('readConfig', () => {
  it('audit bounds: floor 24 h, hard ceiling 10 × the soft cap, never 0, never below the soft cap', () => {
    expect(cfg()).toMatchObject({ auditMaxRows: 5000, auditMinKeepHours: 24, auditHardMaxRows: 50000 });
    expect(cfg({ MAILMANAGER_AUDIT_MAX_ROWS: '1000' }).auditHardMaxRows).toBe(10000);
    expect(cfg({ MAILMANAGER_AUDIT_MAX_ROWS: '0' }).auditHardMaxRows).toBe(50000); // soft cap off: the ceiling stays
    expect(cfg({ MAILMANAGER_AUDIT_HARD_MAX_ROWS: '0' }).errors.join(' ')).toMatch(/MAILMANAGER_AUDIT_HARD_MAX_ROWS/);
    expect(cfg({ MAILMANAGER_AUDIT_HARD_MAX_ROWS: '4999' }).errors.join(' ')).toMatch(/must be at least MAILMANAGER_AUDIT_MAX_ROWS/);
    expect(cfg({ MAILMANAGER_AUDIT_HARD_MAX_ROWS: '5000' }).errors).toEqual([]);
    expect(cfg({ MAILMANAGER_AUDIT_MIN_KEEP_HOURS: '0' }).auditMinKeepHours).toBe(0);
    expect(cfg({ MAILMANAGER_AUDIT_MIN_KEEP_HOURS: '9999' }).errors.join(' ')).toMatch(/MAILMANAGER_AUDIT_MIN_KEEP_HOURS/);
  });

  it('has safe defaults and never throws on an empty environment', () => {
    const c = cfg();
    expect(c.port).toBe(3000);
    expect(c.dbPath).toBe('/data/mailmanager.db');
    expect(c.retentionDays).toBe(30);
    expect(c.auditMaxRows).toBe(5000);
    expect(c.ruleRunsMaxRows).toBe(5000);
    expect(c.mail.writesEnabled).toBe(false);
    expect(c.rules.enabled).toBe(false);
    expect(c.mcp.enabled).toBe(false);
    expect(c.mail.maxMessageBytes).toBe(25 * 1024 * 1024);
    expect(c.mail.textClipChars).toBe(20000);
    expect(c.rules.minPollSec).toBe(30);
    expect(c.rules.maxPerPoll).toBe(200);
    expect(c.auth.oidcConfigured).toBe(false);
    expect(c.errors).toEqual([]);
    expect(c.warnings.join(' ')).toMatch(/every \/api call is refused/);
  });

  it('accepts true/1/yes/on and false/0/no/off, and reports anything else', () => {
    for (const v of ['true', '1', 'yes', 'on', 'TRUE', ' On ']) expect(cfg({ MAILMANAGER_WRITES_ENABLED: v }).mail.writesEnabled).toBe(true);
    for (const v of ['false', '0', 'no', 'off']) expect(cfg({ MAILMANAGER_WRITES_ENABLED: v }).mail.writesEnabled).toBe(false);
    const c = cfg({ MAILMANAGER_WRITES_ENABLED: 'sure' });
    expect(c.mail.writesEnabled).toBe(false);
    expect(c.errors.join(' ')).toMatch(/MAILMANAGER_WRITES_ENABLED/);
    expect(parseBool('')).toBeNull();
  });

  it('collects integer range errors instead of throwing', () => {
    const c = cfg({ PORT: '99999', MAILMANAGER_RULES_MIN_POLL_SEC: 'x' });
    expect(c.errors.some(e => e.startsWith('PORT='))).toBe(true);
    expect(c.errors.some(e => e.startsWith('MAILMANAGER_RULES_MIN_POLL_SEC='))).toBe(true);
    expect(c.port).toBe(3000);
  });

  it('an unknown MAILMANAGER_ variable is an error naming it, never its value', () => {
    const c = cfg({ MAILMANAGER_WRITE_ENABLED: 'secret-looking-value' });
    expect(c.errors.join(' ')).toMatch(/MAILMANAGER_WRITE_ENABLED is not a setting/);
    expect(c.errors.join(' ')).not.toMatch(/secret-looking-value/);
  });

  it('needs issuer and JWKS together, https JWKS unless loopback, and an audience', () => {
    expect(cfg({ MAILMANAGER_OIDC_ISSUER: 'https://auth.example.test/' }).errors.join(' ')).toMatch(/JWKS_URL is not set/);
    const c = cfg({ MAILMANAGER_OIDC_ISSUER: 'https://auth.example.test/', MAILMANAGER_OIDC_JWKS_URL: 'http://auth.example.test/jwks' });
    expect(c.errors.join(' ')).toMatch(/must be https/);
    expect(c.errors.join(' ')).toMatch(/AUDIENCE is not set/);
    const ok = cfg({ MAILMANAGER_OIDC_ISSUER: 'https://auth.example.test/', MAILMANAGER_OIDC_JWKS_URL: 'http://127.0.0.1:9/jwks', MAILMANAGER_PUBLIC_URL: 'https://mail.example.test' });
    expect(ok.errors).toEqual([]);
    expect(ok.auth.audience).toBe('https://mail.example.test');
    expect(ok.api.allowedHosts).toEqual(['mail.example.test']);
  });

  it('refuses symmetric algorithms', () => {
    expect(cfg({ MAILMANAGER_OIDC_ALLOWED_ALGS: 'RS256,HS256' }).errors.join(' ')).toMatch(/HS256/);
  });

  it('parses API keys into digests and refuses weak or malformed entries without echoing keys', () => {
    const c = cfg({ MAILMANAGER_API_KEYS: JSON.stringify([{ name: 'ingest-prod', key: KEY, role: 'write', accounts: ['soc'] }]) });
    expect(c.errors).toEqual([]);
    expect(c.auth.apiKeys).toEqual([{ name: 'ingest-prod', keySha256: sha256Hex(KEY), role: 'write', accounts: ['soc'] }]);
    expect(JSON.stringify(c)).not.toContain(KEY);

    const bad = cfg({ MAILMANAGER_API_KEYS: JSON.stringify([{ name: 'a', key: 'mm_short', role: 'write' }, { name: 'b', key: 'x'.repeat(40), role: 'read' }, { name: 'c', key: KEY, role: 'root' }]) });
    expect(bad.auth.apiKeys).toEqual([]);
    expect(bad.errors).toHaveLength(3);
    expect(bad.errors.join(' ')).not.toContain('mm_short');
    expect(cfg({ MAILMANAGER_API_KEYS: 'not json' }).errors.join(' ')).toMatch(/not valid JSON/);
    expect(cfg({ MAILMANAGER_API_KEYS: JSON.stringify([{ name: 'a', key: KEY, role: 'read' }, { name: 'a', key: KEY + 'x', role: 'read' }]) }).errors.join(' ')).toMatch(/used twice/);
  });

  it('reads a secret from a file path and from SECRETS_DIR', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-secrets-'));
    writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ name: 'f', key: KEY, role: 'read' }]) + '\n');
    expect(readConfig({ SECRETS_DIR: '/nonexistent', MAILMANAGER_API_KEYS: join(dir, 'keys.json') }).auth.apiKeys[0].name).toBe('f');
    writeFileSync(join(dir, 'MAILMANAGER_API_KEYS'), JSON.stringify([{ name: 'd', key: KEY, role: 'read' }]));
    expect(readConfig({ SECRETS_DIR: dir }).auth.apiKeys[0].name).toBe('d');
    expect(readConfig({ SECRETS_DIR: '/nonexistent', MAILMANAGER_API_KEYS: join(dir, 'missing') }).errors.join(' ')).toMatch(/cannot be read/);
  });

  it('builds MCP groups from src/groups.ts with their defaults and variables', () => {
    const c = cfg();
    expect(Object.keys(c.mcp.groups).sort()).toEqual([...GROUP_NAMES].sort());
    for (const g of GROUP_NAMES) expect(c.mcp.groups[g].enabled).toBe(TOOL_GROUPS[g].default);
    const g0 = GROUP_NAMES[0];
    expect(cfg({ [mcpEnableVar(g0)]: String(!TOOL_GROUPS[g0].default) }).mcp.groups[g0].enabled).toBe(!TOOL_GROUPS[g0].default);
  });

  it('MCP problems go to mcpErrors, not errors', () => {
    const c = cfg({ MAILMANAGER_MCP_ENABLED: 'true' });
    expect(c.errors).toEqual([]);
    expect(c.mcpErrors.join(' ')).toMatch(/RESOURCE_URL/);
    const d = cfg({ MAILMANAGER_MCP_ENABLED: 'true', MAILMANAGER_PUBLIC_URL: 'https://mail.example.test', MAILMANAGER_OIDC_ISSUER: 'https://auth.example.test/', MAILMANAGER_OIDC_JWKS_URL: 'https://auth.example.test/jwks' });
    expect(d.mcpErrors).toEqual([]);
    expect(d.mcp.resourceUrl).toBe('https://mail.example.test/mcp');
    expect(d.mcp.audience).toBe('https://mail.example.test/mcp');
    expect(d.mcp.alsoAudiences).toEqual(['https://mail.example.test']);
    const e = cfg({ MAILMANAGER_MCP_ENABLED: 'true', MAILMANAGER_PUBLIC_URL: 'https://mail.example.test', MAILMANAGER_OIDC_ISSUER: 'https://auth.example.test/', MAILMANAGER_OIDC_JWKS_URL: 'https://auth.example.test/jwks', MAILMANAGER_MCP_AUDIENCE: 'mcp-client' });
    expect([e.mcp.audience, e.mcp.alsoAudiences]).toEqual(['mcp-client', []]);
    expect(d.mcp.resourcePath).toBe('/mcp');
    expect(d.mcp.resourceMetadataUrl).toBe('https://mail.example.test/.well-known/oauth-protected-resource/mcp');
    expect(d.mcp.allowedHosts).toContain('mail.example.test');
  });

  it('Config.logRingSize reads MAILMANAGER_LOG_RING_SIZE (bad value: default + config error)', () => {
    expect(cfg({}).logRingSize).toBe(2000);
    expect(cfg({ MAILMANAGER_LOG_RING_SIZE: '0' }).logRingSize).toBe(0);
    expect(cfg({ MAILMANAGER_LOG_RING_SIZE: '50' }).logRingSize).toBe(50);
    expect(cfg({ MAILMANAGER_LOG_RING_SIZE: 'x' }).logRingSize).toBe(2000);
    expect(cfg({ MAILMANAGER_LOG_RING_SIZE: '99999999' }).errors.join(' ')).toMatch(/LOG_RING_SIZE/);
    expect(cfg({ MAILMANAGER_LOG_RING_SIZE: 'x' }).errors.join(' ')).toMatch(/LOG_RING_SIZE/);
  });
});

describe('IMAP credentials', () => {
  const creds = (map: Record<string, string>) => cfg({ MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify(map) });

  it('binds a password to user + host (+ port), host case-insensitive, port entry first', () => {
    const c = creds({ 'soc@example.test@IMAP.example.test': 'pw1', 'soc@example.test@imap.example.test:143': 'pw2' });
    expect(c.errors).toEqual([]);
    const r = c.mail.resolveCredential;
    expect(r('soc@example.test', 'imap.example.test', 993)).toEqual({ status: 'found', password: 'pw1' });
    expect(r('soc@example.test', 'Imap.Example.Test', 143)).toEqual({ status: 'found', password: 'pw2' });
    expect(r('soc@example.test', 'other.example.test', 993)).toEqual({ status: 'missing' });
    expect(r('SOC@example.test', 'imap.example.test', 993)).toEqual({ status: 'missing' });
    expect(r('soc@EXAMPLE.test', 'imap.example.test', 993)).toEqual({ status: 'found', password: 'pw1' });
  });

  it('splits the key at the LAST @ and refuses malformed keys by position only', () => {
    expect(normalizeCredentialKey('a@b@host.example.test:993')).toBe('a@b@host.example.test:993');
    expect(normalizeCredentialKey('nohost@')).toBeNull();
    expect(normalizeCredentialKey('user@host:99999')).toBeNull();
    expect(credentialKey('u', '[::1]', 993)).toBe('u@[::1]:993');
    const c = creds({ 'bad key': 'x', 'u@h.example.test': '' });
    expect(c.errors).toHaveLength(2);
    expect(c.errors.join(' ')).toMatch(/#1/);
    expect(c.errors.join(' ')).not.toMatch(/bad key/);
  });

  it('reads a file-path value at every call (rotation without restart)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-cred-'));
    const file = join(dir, 'pw');
    writeFileSync(file, 'first\n');
    const c = creds({ 'u@h.example.test': file });
    expect(c.mail.resolveCredential('u', 'h.example.test', 993)).toEqual({ status: 'found', password: 'first' });
    writeFileSync(file, 'second\n');
    expect(c.mail.resolveCredential('u', 'h.example.test', 993)).toEqual({ status: 'found', password: 'second' });
    writeFileSync(file, '');
    expect(c.mail.resolveCredential('u', 'h.example.test', 993)).toEqual({ status: 'unreadable' });
  });
});

describe('the env table', () => {
  it('names every variable src/config.ts reads', () => {
    const src = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8');
    const read = new Set<string>();
    for (const m of src.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) read.add(m[1]);
    for (const m of src.matchAll(/env, '([A-Z][A-Z0-9_]+)'/g)) read.add(m[1]);
    const known = knownEnvNames();
    expect([...read].filter(n => !known.has(n))).toEqual([]);
  });

  it('has one row per name and lists the SCOPE §11 variables', () => {
    const names = ENV_VARS.map(v => v.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of ['PORT', 'LOG_LEVEL', 'MAILMANAGER_DB_PATH', 'MAILMANAGER_API_KEYS', 'MAILMANAGER_IMAP_CREDENTIALS', 'MAILMANAGER_MCP_REPLY_BUDGET_BYTES', 'MAILMANAGER_LOG_RING_SIZE', 'MAILMANAGER_RULES_MAX_PER_POLL']) {
      expect(names).toContain(n);
    }
  });
});
