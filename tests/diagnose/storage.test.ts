/**
 * GET /api/v1/diagnose/storage and the per-file maintenance routes (src/storage/ops.ts): per-file facts, quick_check,
 * vacuum / checkpoint / backup — unrestricted admin only, audited, refused while busy, nothing private in a reply.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { DB_NAMES, DB_SCHEMAS, dbsOf, type DbName } from '../../src/db.js';
import { HOST, startHarness, type ApiKeyKind, type Harness } from '../helpers/app.js';

const dir = mkdtempSync(join(tmpdir(), 'mm-storage-'));
let h: Harness;
beforeAll(async () => { h = await startHarness({ dataDir: dir }); });
afterAll(async () => { await h.close(); rmSync(dir, { recursive: true, force: true }); });

const call = (method: 'get' | 'post', path: string, key: ApiKeyKind = 'admin'): request.Test =>
  request(h.url)[method](`/api/v1${path}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`);

describe('storage report', () => {
  it('names every file by basename with version, sizes, rows, caps and quick_check; no directory', async () => {
    h.deps.rules.recordRun({ rule_id: 1, account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: 7, message_id: null, subject: 'secret-subject-q7', outcome: 'dry_run', actions: [], code: null });
    const r = await call('get', '/diagnose/storage');
    expect(r.status).toBe(200);
    expect(r.body.files.map((f: { name: string; file: string }) => [f.name, f.file])).toEqual(DB_NAMES.map(n => [n, `${n}.db`]));
    for (const f of r.body.files) {
      expect(f).toMatchObject({ schema_version: DB_SCHEMAS[f.name as DbName].version, schema_current: DB_SCHEMAS[f.name as DbName].version, quick_check: 'ok' });
      expect(f.file_bytes).toBeGreaterThan(0);
      expect(typeof f.page_count).toBe('number');
    }
    const history = r.body.files.find((f: { name: string }) => f.name === 'history');
    expect(history.tables.rule_runs).toMatchObject({ rows: 1, cap: h.config.ruleRunsMaxRows });
    expect(history.tables.rule_runs.oldest_at).toMatch(/^\d{4}-/);
    expect(r.text).not.toContain(dir);
    expect(r.text).not.toContain('secret-subject-q7');
  });

  it('is for unrestricted admins only', async () => {
    for (const key of ['read', 'write', 'scoped', 'scopedAdmin'] as const) expect((await call('get', '/diagnose/storage', key)).status).toBe(403);
    for (const key of ['write', 'scopedAdmin'] as const) expect((await call('post', '/diagnose/storage/diag/vacuum', key)).status).toBe(403);
  });
});

describe('maintenance', () => {
  it('vacuum, checkpoint and backup of a file, each audited', async () => {
    const v = await call('post', '/diagnose/storage/diag/vacuum');
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ db: 'diag' });
    const c = await call('post', '/diagnose/storage/history/checkpoint');
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ db: 'history', busy: 0 });
    const b = await call('post', '/diagnose/storage/config/backup');
    expect(b.status).toBe(200);
    expect(b.body.file).toMatch(/^config\.backup-\d{8}T\d{6}Z\.db$/);
    expect(existsSync(join(dir, b.body.file))).toBe(true);
    const listed = (await call('get', '/diagnose/storage?quick_check=false')).body.files.find((f: { name: string }) => f.name === 'config');
    expect(listed.backups).toEqual([{ file: b.body.file, bytes: b.body.bytes }]);
    const actions = h.deps.audit.list({ limit: 20 }).filter(e => e.action.startsWith('storage.')).map(e => [e.action, e.outcome]);
    expect(actions).toEqual(expect.arrayContaining([['storage.vacuum', 'ok'], ['storage.checkpoint', 'ok'], ['storage.backup', 'ok']]));
  });

  it('an unknown file is refused; a file inside a transaction is busy (409)', async () => {
    expect((await call('post', '/diagnose/storage/mailmanager/vacuum')).status).toBe(400);
    const cfg = dbsOf(h.deps).config;
    cfg.exec('BEGIN');
    try {
      const r = await call('post', '/diagnose/storage/config/vacuum');
      expect(r.status).toBe(409);
      expect(r.body.error).toBe('conflict');
    } finally { cfg.exec('ROLLBACK'); }
    const failed = h.deps.audit.list({ limit: 5 }).find(e => e.action === 'storage.vacuum' && e.outcome === 'error');
    expect(failed?.code).toBe('conflict');
  });
});
