/**
 * Where a webhook may call and how it is signed (docs/WEBHOOKS.md): allow-list parsing and matching, the stored URL's
 * rules (no userinfo, no fragment), query masking, and the signing-secret resolver (keys, default, files re-read).
 */
import { afterAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfig } from '../../src/config.js';
import { checkWebhookUrl, isAllowed, maskWebhookUrl, parseWebhookAllowList, webhookOrigin } from '../../src/webhooks/url.js';
import { parseWebhookSecrets, webhookSecretResolver } from '../../src/webhooks/secrets.js';
import { backoffMs, classifyFetchError, signWebhook } from '../../src/webhooks/sender.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-wh-secrets-'));
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const SECRET = 'whsec-0123456789abcdefghijklmnopqrstuv';

describe('allow list', () => {
  it('parses host, host:port and http://host:port; exact, case-insensitive', () => {
    const errors: string[] = [];
    const list = parseWebhookAllowList('Hooks.Example.Test, pipeline.example.test:8443, http://127.0.0.1:9000, [::1]:8443', errors);
    expect(errors).toEqual([]);
    expect(list).toEqual([
      { scheme: 'https', host: 'hooks.example.test', port: 443 },
      { scheme: 'https', host: 'pipeline.example.test', port: 8443 },
      { scheme: 'http', host: '127.0.0.1', port: 9000 },
      { scheme: 'https', host: '[::1]', port: 8443 },
    ]);
    expect(isAllowed('https://HOOKS.example.test/x?y=1', list)).toBe(true);
    expect(isAllowed('https://hooks.example.test:443/x', list)).toBe(true);
    expect(isAllowed('https://hooks.example.test:8443/x', list)).toBe(false); // other port
    expect(isAllowed('http://hooks.example.test/x', list)).toBe(false); // http needs its own entry
    expect(isAllowed('https://evil.hooks.example.test/x', list)).toBe(false); // no suffix match
    expect(isAllowed('https://pipeline.example.test:8443/', list)).toBe(true);
    expect(isAllowed('http://127.0.0.1:9000/hook', list)).toBe(true);
    expect(isAllowed('https://127.0.0.1:9000/hook', list)).toBe(false);
    expect(isAllowed('https://user:pw@hooks.example.test/', list)).toBe(false);
  });

  it('refuses wildcards, ranges, paths and http without a port (by position, value not echoed)', () => {
    for (const bad of ['*.example.test', '10.0.0.0/8', 'hooks.example.test/path', 'http://hooks.example.test', 'host:99999']) {
      const errors: string[] = [];
      expect(parseWebhookAllowList(bad, errors)).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/MAILMANAGER_WEBHOOK_ALLOWED_HOSTS entry #1/);
      expect(errors[0]).not.toContain(bad);
    }
  });

  it('a malformed list is a configuration error; the switch without a list is a warning', () => {
    expect(readConfig({ MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: '*.example.test' }).errors.join(' ')).toMatch(/MAILMANAGER_WEBHOOK_ALLOWED_HOSTS/);
    const c = readConfig({ MAILMANAGER_WEBHOOKS_ENABLED: 'true' });
    expect(c.webhooks.enabled).toBe(true);
    expect(c.warnings.join(' ')).toMatch(/MAILMANAGER_WEBHOOK_ALLOWED_HOSTS/);
    expect(readConfig({}).webhooks).toMatchObject({ enabled: false, allowedHosts: [], minPollSec: 30, maxPerPoll: 200, timeoutMs: 10000, maxAttempts: 6, deliveriesMaxRows: 5000, maxBacklog: 1000 });
  });
});

describe('stored URL', () => {
  it('accepts https / http with a query, canonicalised', () => {
    expect(checkWebhookUrl('https://hooks.example.test/in?token=abc')).toBe('https://hooks.example.test/in?token=abc');
    expect(checkWebhookUrl('http://127.0.0.1:9000/x')).toBe('http://127.0.0.1:9000/x');
  });

  it('refuses userinfo, fragments, other schemes, junk', () => {
    for (const bad of ['https://user:pw@hooks.example.test/', 'https://user@hooks.example.test/', 'https://hooks.example.test/#frag', 'https://hooks.example.test/#',
      'ftp://hooks.example.test/', 'file:///etc/passwd', 'not a url', '', 42, `https://hooks.example.test/${'a'.repeat(3000)}`]) {
      expect(() => checkWebhookUrl(bad)).toThrow(expect.objectContaining({ code: 'invalid_argument' }) as unknown as Error);
    }
  });

  it('masks everything after the origin (path tokens and query)', () => {
    expect(maskWebhookUrl('https://hooks.example.test/in?token=abc')).toBe('https://hooks.example.test/…');
    expect(maskWebhookUrl('https://hooks.example.test/hooks/path-token-123')).toBe('https://hooks.example.test/…');
    expect(maskWebhookUrl('https://Hooks.Example.Test:8443/')).toBe('https://hooks.example.test:8443/…');
    expect(maskWebhookUrl('http://127.0.0.1:9000/x')).toBe('http://127.0.0.1:9000/…');
    expect(webhookOrigin('https://hooks.example.test:443/x?y')).toBe('https://hooks.example.test');
    expect(webhookOrigin('nope')).toBe('');
  });
});

describe('signing secrets', () => {
  it('per webhook, then "*"; values may be files, re-read on every lookup', () => {
    const file = path.join(dir, 'hook-secret');
    fs.writeFileSync(file, `${SECRET}-file\n`);
    const errors: string[] = [];
    const resolve = webhookSecretResolver({ MAILMANAGER_WEBHOOK_SECRETS: JSON.stringify({ 'soc/pipeline': file, '*': SECRET }), SECRETS_DIR: '/nonexistent' }, errors);
    expect(errors).toEqual([]);
    expect(resolve('soc', 'pipeline')).toEqual({ status: 'found', secret: `${SECRET}-file` });
    expect(resolve('hr', 'other')).toEqual({ status: 'found', secret: SECRET });
    fs.writeFileSync(file, `${SECRET}-rotated`);
    expect(resolve('soc', 'pipeline')).toEqual({ status: 'found', secret: `${SECRET}-rotated` });
    fs.writeFileSync(file, 'short');
    expect(resolve('soc', 'pipeline')).toEqual({ status: 'unreadable' });
  });

  it('the variable itself may be a file, re-read at send time; no entry = missing', () => {
    const file = path.join(dir, 'secrets.json');
    fs.writeFileSync(file, '{}');
    const resolve = webhookSecretResolver({ MAILMANAGER_WEBHOOK_SECRETS: file }, []);
    expect(resolve('soc', 'x')).toEqual({ status: 'missing' });
    fs.writeFileSync(file, JSON.stringify({ 'soc/x': SECRET }));
    expect(resolve('soc', 'x')).toEqual({ status: 'found', secret: SECRET });
    fs.writeFileSync(file, 'not json');
    expect(resolve('soc', 'x')).toEqual({ status: 'unreadable' });
  });

  it('malformed values are configuration errors by position, never echoing a key or a secret', () => {
    const errors: string[] = [];
    parseWebhookSecrets(JSON.stringify({ 'soc/ok': SECRET, 'bad key': SECRET, 'soc/short': 'tooshort-secret' }), errors);
    expect(errors).toHaveLength(2);
    expect(errors.join(' ')).not.toContain('tooshort-secret');
    expect(errors.join(' ')).not.toContain('bad key');
    expect(readConfig({ MAILMANAGER_WEBHOOK_SECRETS: '{not json' }).errors.join(' ')).toMatch(/MAILMANAGER_WEBHOOK_SECRETS is not valid JSON/);
  });
});

describe('sender helpers', () => {
  it('signs timestamp + "." + body with HMAC-SHA256', () => {
    expect(signWebhook('k'.repeat(32), 1700000000, '{"a":1}')).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(signWebhook('k'.repeat(32), 1700000000, '{"a":1}')).not.toBe(signWebhook('k'.repeat(32), 1700000001, '{"a":1}'));
  });

  it('backs off 1 m, 5 m, 15 m, 1 h, 6 h with ±20 % jitter', () => {
    expect([1, 2, 3, 4, 5, 6].map(n => backoffMs(n, () => 0.5))).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000, 21_600_000]);
    expect(backoffMs(1, () => 0)).toBe(48_000);
    expect(backoffMs(1, () => 1)).toBe(72_000);
  });

  it('classifies fetch failures by name / code only', () => {
    expect(classifyFetchError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe('timeout');
    expect(classifyFetchError(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }))).toBe('connect_failed');
    expect(classifyFetchError(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) }))).toBe('tls_failed');
    expect(classifyFetchError(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }))).toBe('timeout');
    expect(classifyFetchError('weird')).toBe('connect_failed');
  });
});
