/**
 * The webhooks part of the diagnose report: switch, states per account, deliveries by status, oldest pending age,
 * host TOKENS, and the five findings; paste-safe (no URL, path, query, folder or secret).
 */
import { describe, expect, it } from '@jest/globals';
import { buildDiagnoseReport } from '../../src/diagnose/report.js';
import { hostToken } from '../../src/diagnose/redact.js';
import type { Deps, WebhooksConfig } from '../../src/types.js';
import { webhooksOf } from '../../src/webhooks/index.js';
import { assertNoCanary, CANARY, makeConfig, makeDeps } from '../diagnose/fixtures.js';

const NOW = new Date('2026-12-16T10:00:00.000Z');
const SECRET = 'CanaryWebhookSigningSecret-0123456789abcdef';
const QUERY = 'canary-query-token-x1';

function webhooksConfig(over: Partial<WebhooksConfig> = {}): WebhooksConfig {
  return {
    enabled: true, allowedHosts: [{ scheme: 'https', host: 'hooks.example.test', port: 443 }], minPollSec: 30, maxPerPoll: 200, timeoutMs: 10000,
    maxAttempts: 6, deliveriesMaxRows: 5000, maxBacklog: 1000, resolveSecret: (_a, name) => (name === 'nosecret' ? { status: 'missing' } : { status: 'found', secret: SECRET }), ...over,
  };
}

function seed(deps: Deps): void {
  deps.db.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES ('soc', 'n', 'h', 993, 'implicit', 'u', 't', 't')`).run();
  const store = webhooksOf(deps).store;
  const ok = store.create('soc', { name: 'ok', url: `https://hooks.example.test/in?token=${QUERY}`, folder: CANARY.folder });
  store.create('soc', { name: 'blocked', url: `https://${CANARY.host}/x` });
  store.create('soc', { name: 'nosecret', url: 'https://hooks.example.test/y' });
  store.create('soc', { name: 'off', url: 'https://hooks.example.test/z', enabled: false });
  const arrivals = [1, 2, 3, 4, 5, 6].map(uid => ({ uidvalidity: 7, uid, received_at: null, size: 1 }));
  store.recordArrivals('soc', CANARY.folder, [ok.id], arrivals, 7, 6);
  const rows = store.listDeliveries('soc', { limit: 10 }).deliveries;
  for (const d of rows.slice(0, 5)) store.markFailed(d.id, 'too_many_attempts', 500, null, NOW.toISOString(), 'http_5xx');
}

describe('diagnose: webhooks', () => {
  it('reports states, deliveries, host tokens and findings without any URL, folder or secret', () => {
    const deps = makeDeps({ config: makeConfig({ webhooks: webhooksConfig() }) });
    seed(deps);
    const r = buildDiagnoseReport(deps, null, { now: NOW, env: {} });
    expect(r.switches.webhooks_enabled).toBe(true);
    expect(r.db.tables).toMatchObject({ webhooks: 4, webhook_cursors: 1, webhook_deliveries: 6 });
    expect(r.webhooks.allowed_hosts).toBe(1);
    expect(r.webhooks.accounts).toHaveLength(1);
    const a = r.webhooks.accounts[0];
    expect(a.account).toBe('soc');
    expect(a.by_state).toEqual({ active: 1, disabled: 1, blocked_host: 1, no_secret: 1, engine_off: 0 });
    expect(a.deliveries).toEqual({ pending: 1, delivered: 0, failed: 5, held: 0 });
    expect(a.oldest_pending_age_sec).not.toBeNull();
    expect(a.hosts).toEqual([hostToken('hooks.example.test'), hostToken(CANARY.host)].sort());
    expect(a.failing).toEqual([expect.objectContaining({ consecutive_failures: 5, last_error: 'http_5xx' })]);
    const codes = r.findings.map(f => f.code);
    expect(codes).toEqual(expect.arrayContaining(['webhook_blocked_host', 'webhook_no_secret', 'webhook_failing', 'webhook_shared_secret']));
    expect(codes).not.toContain('webhooks_engine_off');
    expect(codes).not.toContain('webhook_allow_list_empty');
    const text = JSON.stringify(r);
    assertNoCanary(text);
    for (const v of [QUERY, SECRET, 'hooks.example.test', '/in', 'token=']) expect(text).not.toContain(v);
    deps.db.close();
  });

  it('switch off with enabled webhooks, and an empty allow list, are findings', () => {
    const deps = makeDeps({ config: makeConfig({ webhooks: webhooksConfig({ enabled: false, allowedHosts: [] }) }) });
    seed(deps);
    const r = buildDiagnoseReport(deps, null, { now: NOW, env: {} });
    expect(r.switches.webhooks_enabled).toBe(false);
    expect(r.webhooks.accounts[0].by_state).toMatchObject({ disabled: 1, blocked_host: 3 });
    expect(r.findings.map(f => f.code)).toEqual(expect.arrayContaining(['webhooks_engine_off', 'webhook_allow_list_empty']));
    deps.db.close();
  });

  it('per-webhook secrets: no shared-secret finding, and no digest anywhere in the report', () => {
    const resolveSecret: WebhooksConfig['resolveSecret'] = (_a, name) => ({ status: 'found', secret: `${SECRET}-${name}` });
    const deps = makeDeps({ config: makeConfig({ webhooks: webhooksConfig({ resolveSecret }) }) });
    seed(deps);
    const r = buildDiagnoseReport(deps, null, { now: NOW, env: {} });
    expect(r.findings.map(f => f.code)).not.toContain('webhook_shared_secret');
    expect(JSON.stringify(r)).not.toMatch(/[0-9a-f]{64}/);
    deps.db.close();
  });

  it('no webhooks: an empty section and no webhook finding', () => {
    const deps = makeDeps();
    const r = buildDiagnoseReport(deps, null, { now: NOW, env: {} });
    expect(r.webhooks).toEqual({ enabled: false, watcher_running: false, allowed_hosts: 0, accounts: [] });
    expect(r.findings.filter(f => f.code.startsWith('webhook'))).toEqual([]);
    deps.db.close();
  });
});
