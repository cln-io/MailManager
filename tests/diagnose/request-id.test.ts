/**
 * Request and run ids (src/diagnose/context.ts): X-Request-Id in and out, `request_id` in every error body, on every
 * log line written while handling the request and on the audit row; `run_id` on every line of a background run.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { currentRunId, REQUEST_ID_RE, withRun } from '../../src/diagnose/context.js';
import { log } from '../../src/log.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';
import { capturedLogs, clearLogs } from '../helpers/logs.js';

const dir = mkdtempSync(join(tmpdir(), 'mm-reqid-'));
let h: Harness;
beforeAll(async () => { h = await startHarness({ dataDir: dir }); });
afterAll(async () => { await h.close(); rmSync(dir, { recursive: true, force: true }); });

const get = (path: string, headers: Record<string, string> = {}): request.Test => {
  let r = request(h.url).get(path).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('admin')}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r;
};

describe('request ids', () => {
  it('generates one when none is sent: response header, error body and every log line of the request', async () => {
    clearLogs();
    const r = await get('/api/v1/accounts/nope');
    expect(r.status).toBe(404);
    const id = r.headers['x-request-id'];
    expect(id).toMatch(/^req-[0-9a-f]{16}$/);
    expect(r.body.request_id).toBe(id);
    const lines = capturedLogs().filter(l => l.ch === 'api');
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l.request_id).toBe(id);
  });

  it('keeps a sane inbound id and replaces anything else', async () => {
    const kept = await get('/api/v1/accounts', { 'X-Request-Id': 'proxy-1234.abcd:ef' });
    expect(kept.headers['x-request-id']).toBe('proxy-1234.abcd:ef');
    for (const bad of ['short', 'x'.repeat(65), 'has space in it', 'semi;colon-12345', 'newéline-12345']) {
      expect(REQUEST_ID_RE.test(bad)).toBe(false);
    }
    const replaced = await get('/api/v1/accounts', { 'X-Request-Id': 'a b c d e f g h' });
    expect(replaced.headers['x-request-id']).toMatch(/^req-[0-9a-f]{16}$/);
  });

  it('two requests never share an id', async () => {
    const a = await get('/api/v1/accounts');
    const b = await get('/api/v1/accounts');
    expect(a.headers['x-request-id']).not.toBe(b.headers['x-request-id']);
  });

  it('the audit row carries the request id', async () => {
    const r = await request(h.url).post('/api/v1/diagnose/storage/diag/checkpoint').set('Host', HOST)
      .set('Authorization', `Bearer ${h.apiKey('admin')}`).set('X-Request-Id', 'audit-check-0001');
    expect(r.status).toBe(200);
    const row = h.deps.audit.list({ limit: 5, action: 'storage.checkpoint' })[0];
    expect(row?.request_id).toBe('audit-check-0001');
    const auditLine = capturedLogs().find(l => l.ch === 'audit' && l.action === 'storage.checkpoint' && l.msg === 'audit event');
    expect(auditLine?.request_id).toBe('audit-check-0001');
  });

  it('/healthz answers with a request id header too', async () => {
    const r = await request(h.url).get('/healthz').set('Host', HOST);
    expect(r.headers['x-request-id']).toMatch(/^req-/);
  });
});

describe('run ids', () => {
  it('every line of a background run carries its run_id; a nested run keeps the outer one', () => {
    clearLogs();
    let inner: string | null = null;
    const outer = withRun('rules', () => {
      log.rules.info('first');
      withRun('webhook_send', () => { inner = currentRunId(); log.rules.info('nested'); });
      return currentRunId();
    });
    expect(outer).toMatch(/^run-[0-9a-f]{12}$/);
    expect(inner).toBe(outer);
    const lines = capturedLogs().filter(l => l.msg === 'first' || l.msg === 'nested');
    expect(lines.map(l => l.run_id)).toEqual([outer, outer]);
    expect(currentRunId()).toBeNull();
  });

  it('two runs get different ids', () => {
    expect(withRun('a', currentRunId)).not.toBe(withRun('a', currentRunId));
  });
});
