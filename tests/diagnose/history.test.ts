/**
 * Persisted log history, the error log and the restart markers (src/diagnose/log-store.ts, error-log.ts,
 * process-runs.ts, history-routes.ts): batched writes, drop-and-count, every filter and the keyset, NDJSON, the
 * account creation filter, fingerprints, samples, states and reopening, crash and unclean-restart markers, and the
 * privacy canaries (nothing private reaches the stored lines or the samples).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_SCHEMAS, memoryDatabases, openDb, schemaVersionOf } from '../../src/db.js';
import { createErrorLog, errorCounts, fingerprintOf, getErrorGroup, inputFromLine, listErrorGroups, normalizeTemplate, purgeErrorGroups, setErrorState, topFrame } from '../../src/diagnose/error-log.js';
import { createLogStore, queryLogHistory } from '../../src/diagnose/log-store.js';
import { listProcessRuns, startProcessRun } from '../../src/diagnose/process-runs.js';
import { createDiagRuntime, logBootLine } from '../../src/diagnose/runtime.js';
import { withRun } from '../../src/diagnose/context.js';
import { log, type LogRecord } from '../../src/log.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';
import { capturedLogs, clearLogs } from '../helpers/logs.js';

const BOUNDS = { maxLines: 1000, days: 7, maxBytes: 16 * 1024 * 1024 };
const rec = (over: Partial<LogRecord> = {}): LogRecord => ({ t: new Date().toISOString(), level: 'info', ch: 'app', msg: 'hello', ...over });

describe('log store', () => {
  it('queues without writing, then writes the batch in one go', () => {
    const db = memoryDatabases().diag;
    const s = createLogStore(db, BOUNDS, { flushMs: 3_600_000 });
    s.push(rec({ msg: 'one' }));
    s.push(rec({ msg: 'two', level: 'warn', account: 'soc', request_id: 'req-0000000000000001', code: 'timeout' }));
    expect(db.prepare('SELECT COUNT(*) AS n FROM log_lines').get()).toEqual({ n: 0 });
    expect(s.stats()).toMatchObject({ queued: 2, written: 0 });
    s.flush();
    expect(s.stats()).toMatchObject({ queued: 0, written: 2, dropped: 0 });
    const row = db.prepare("SELECT level, ch, msg, account_id, request_id, code FROM log_lines WHERE msg = 'two'").get();
    expect(row).toEqual({ level: 'warn', ch: 'app', msg: 'two', account_id: 'soc', request_id: 'req-0000000000000001', code: 'timeout' });
    s.stop();
  });

  it('drops and counts when the queue is full or a write fails; never throws', () => {
    const db = memoryDatabases().diag;
    const s = createLogStore(db, BOUNDS, { flushMs: 3_600_000, maxQueue: 3 });
    for (let i = 0; i < 5; i++) s.push(rec({ msg: `m${i}` }));
    expect(s.stats()).toMatchObject({ queued: 3, dropped: 2 });
    db.exec('DROP TABLE log_lines');
    expect(() => s.flush()).not.toThrow();
    expect(s.stats()).toMatchObject({ queued: 0, dropped: 5, last_error: expect.any(String) });
  });

  it('is off with maxLines 0 (the ring only)', () => {
    const db = memoryDatabases().diag;
    const s = createLogStore(db, { ...BOUNDS, maxLines: 0 });
    s.push(rec());
    s.flush();
    expect(s.stats()).toMatchObject({ enabled: false, queued: 0, written: 0 });
  });

  it('cuts a huge line to its fixed fields, keeping the ids', () => {
    const db = memoryDatabases().diag;
    const s = createLogStore(db, BOUNDS);
    s.push(rec({ msg: 'big', request_id: 'req-00000000000000aa', blob: 'x'.repeat(20_000) }));
    s.flush();
    const [line] = queryLogHistory(db, {}).lines;
    expect(line).toMatchObject({ msg: 'big', line_cut: true, request_id: 'req-00000000000000aa' });
    expect(line.blob).toBeUndefined();
  });

  it('filters: level, channel, account (from its creation on), request id, run id, since / until, text; keyset', () => {
    const db = memoryDatabases().diag;
    const s = createLogStore(db, BOUNDS);
    const T = (m: number): string => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
    s.push(rec({ t: T(1), msg: 'mailbox call failed', level: 'warn', ch: 'mail', account: 'soc' }));
    s.push(rec({ t: T(2), msg: 'old 100% done_x', level: 'error', ch: 'rules', account: 'soc', run_id: 'run-aaaaaaaaaaaa' }));
    s.push(rec({ t: T(3), msg: 'request', level: 'info', ch: 'api', request_id: 'req-00000000000000bb' }));
    s.push(rec({ t: T(4), msg: 'debug thing', level: 'debug', ch: 'mail', account_id: 'hr' }));
    s.flush();
    const msgs = (q: Parameters<typeof queryLogHistory>[1], created?: (id: string) => string | null): string[] => queryLogHistory(db, q, created).lines.map(l => String(l.msg));
    expect(msgs({ level: 'warn' })).toEqual(['old 100% done_x', 'mailbox call failed']);
    expect(msgs({ ch: 'mail' })).toEqual(['debug thing', 'mailbox call failed']);
    expect(msgs({ account: 'hr' })).toEqual(['debug thing']);
    expect(msgs({ request_id: 'req-00000000000000bb' })).toEqual(['request']);
    expect(msgs({ run_id: 'run-aaaaaaaaaaaa' })).toEqual(['old 100% done_x']);
    expect(msgs({ since: T(2), until: T(3) })).toEqual(['request', 'old 100% done_x']);
    expect(msgs({ q: 'MAILBOX' })).toEqual(['mailbox call failed']);
    // LIKE wildcards in q are literal
    expect(msgs({ q: '100%' })).toEqual(['old 100% done_x']);
    expect(msgs({ q: '%' })).toEqual(['old 100% done_x']);
    expect(msgs({ q: 'e_x' })).toEqual(['old 100% done_x']);
    // the account was (re)created at minute 2: its older lines are not shown; a missing account shows nothing
    expect(msgs({ account: 'soc' }, () => T(2))).toEqual(['old 100% done_x']);
    expect(msgs({ account: 'soc' }, () => null)).toEqual([]);
    const p1 = queryLogHistory(db, { limit: 3 });
    expect(p1.lines).toHaveLength(3);
    expect(p1.next_before_id).toBe(p1.lines[2].id);
    const p2 = queryLogHistory(db, { limit: 3, before_id: p1.next_before_id! });
    expect(p2.lines.map(l => l.msg)).toEqual(['mailbox call failed']);
    expect(p2.next_before_id).toBeNull();
  });
});

describe('error log', () => {
  it('normalizes templates and finds our top frame', () => {
    expect(normalizeTemplate('retry 3 of 10 for deadbeefcafe0123')).toBe('retry # of # for <hex>');
    const stack = ['Error: x', '    at foo (node:internal/x:1:2)', '    at bar (/app/node_modules/lib/index.js:5:6)',
      '    at Object.run (/app/dist/mail/service.js:12:3)', '    at baz (/app/dist/other.js:1:1)'].join('\n');
    expect(topFrame(stack)).toBe('mail/service:run');
    expect(topFrame('Error\n    at file:///app/src/rules/engine.ts:5:1')).toBe('rules/engine:<anonymous>');
    expect(topFrame(undefined)).toBeNull();
    const a = fingerprintOf({ ch: 'mail', code: 'timeout', template: 'op 1 failed', frame: null });
    expect(fingerprintOf({ ch: 'mail', code: 'timeout', template: 'op 2 failed', frame: null })).toBe(a);
    expect(fingerprintOf({ ch: 'mail', code: 'auth_failed', template: 'op 1 failed', frame: null })).not.toBe(a);
    expect(fingerprintOf({ ch: 'rules', code: 'timeout', template: 'op 1 failed', frame: null })).not.toBe(a);
  });

  it('only warn / error lines are occurrences; a self-recorded line is skipped', () => {
    expect(inputFromLine(rec({ level: 'info' }))).toBeNull();
    expect(inputFromLine(rec({ level: 'warn', error_logged: true }))).toBeNull();
    expect(inputFromLine(rec({ level: 'error', code: 'timeout', account: 'soc', request_id: 'req-0000000000000001' }))).toMatchObject({ code: 'timeout', account_id: 'soc', request_id: 'req-0000000000000001' });
  });

  it('one group per distinct error: count, first / last seen, versions, last ids, at most 5 samples', () => {
    const db = memoryDatabases().diag;
    const v1 = createErrorLog(db, { version: '1.0.0', flushMs: 3_600_000 });
    for (let i = 0; i < 8; i++) v1.push(rec({ level: 'warn', ch: 'mail', msg: 'mailbox call failed', code: 'timeout', account: 'soc', request_id: `req-${String(i).padStart(16, '0')}`, op: 'listMessages' }));
    v1.push(rec({ level: 'error', ch: 'rules', msg: 'rule poll failed', code: 'internal' }));
    expect(db.prepare('SELECT COUNT(*) AS n FROM error_groups').get()).toEqual({ n: 0 });
    v1.flush();
    const groups = listErrorGroups(db, {}, null).groups;
    expect(groups).toHaveLength(2);
    const g = groups.find(x => x.ch === 'mail')!;
    expect(g).toMatchObject({ count: 8, code: 'timeout', account_id: 'soc', versions: ['1.0.0'], state: 'open', last_request_id: 'req-0000000000000007', template: 'mailbox call failed' });
    const full = getErrorGroup(db, g.id, null)!;
    expect(full.samples).toHaveLength(5);
    expect(full.samples[0].fields).toMatchObject({ op: 'listMessages', code: 'timeout' });
    // a newer version adds itself; a resolved group reopens on recurrence; an acknowledged one stays acknowledged
    setErrorState(db, g.id, 'resolved', 'key:admin', null);
    const other = groups.find(x => x.ch === 'rules')!;
    setErrorState(db, other.id, 'acknowledged', 'key:admin', null);
    const v2 = createErrorLog(db, { version: '1.1.0', flushMs: 3_600_000 });
    v2.push(rec({ level: 'warn', ch: 'mail', msg: 'mailbox call failed', code: 'timeout', account: 'soc' }));
    v2.push(rec({ level: 'error', ch: 'rules', msg: 'rule poll failed', code: 'internal' }));
    v2.flush();
    expect(getErrorGroup(db, g.id, null)).toMatchObject({ count: 9, versions: ['1.0.0', '1.1.0'], state: 'open', state_by: 'recurrence' });
    expect(getErrorGroup(db, other.id, null)).toMatchObject({ count: 2, state: 'acknowledged' });
    const samples = db.prepare('SELECT COUNT(*) AS n FROM error_samples WHERE group_id = ?').get(g.id) as { n: number };
    expect(samples.n).toBe(5);
  });

  it('a scoped reader sees only its accounts, from each account creation on', () => {
    const db = memoryDatabases().diag;
    const e = createErrorLog(db, { version: 't' });
    e.push(rec({ t: '2026-01-01T00:00:00.000Z', level: 'warn', ch: 'mail', msg: 'a', account: 'soc' }));
    e.push(rec({ t: '2026-01-01T00:00:00.000Z', level: 'warn', ch: 'mail', msg: 'b', account: 'hr' }));
    e.push(rec({ t: '2026-01-01T00:00:00.000Z', level: 'warn', ch: 'app', msg: 'c' }));
    e.flush();
    expect(listErrorGroups(db, {}, null).groups).toHaveLength(3);
    expect(listErrorGroups(db, {}, { accounts: [{ id: 'soc', created_at: '2025-01-01T00:00:00.000Z' }] }).groups.map(g => g.template)).toEqual(['a']);
    expect(listErrorGroups(db, {}, { accounts: [{ id: 'soc', created_at: '2026-06-01T00:00:00.000Z' }] }).groups).toEqual([]);
    expect(listErrorGroups(db, {}, { accounts: [] }).groups).toEqual([]);
  });

  it('one group per scope: the same error in two accounts is two groups; instance-level groups are for unrestricted callers only', () => {
    const db = memoryDatabases().diag;
    const e = createErrorLog(db, { version: 't' });
    const line = (account?: string, request_id?: string) => rec({ t: '2026-01-01T00:00:00.000Z', level: 'warn', ch: 'mail', msg: 'mailbox call failed', code: 'timeout', ...(account ? { account } : {}), ...(request_id ? { request_id } : {}) });
    e.push(line('soc', 'req-soc0000000000001'));
    e.push(line('hr', 'req-hr00000000000001'));
    e.push(line('hr', 'req-hr00000000000002'));
    e.push(line());
    e.flush();
    const all = listErrorGroups(db, {}, null).groups;
    expect(all.map(g => [g.account_id, g.count]).sort()).toEqual([['hr', 2], ['soc', 1], [null, 1]].sort());
    const socOnly = { accounts: [{ id: 'soc', created_at: '2025-01-01T00:00:00.000Z' }] };
    const visible = listErrorGroups(db, {}, socOnly).groups;
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ account_id: 'soc', count: 1, last_request_id: 'req-soc0000000000001' });
    const full = getErrorGroup(db, visible[0].id, socOnly)!;
    expect(full.samples.map(x => x.account_id)).toEqual(['soc']);
    expect(JSON.stringify(full)).not.toContain('req-hr');
    expect(errorCounts(db, socOnly)).toEqual({ open: 1, acknowledged: 0, resolved: 0 });
    const hrGroup = all.find(g => g.account_id === 'hr')!;
    const instance = all.find(g => g.account_id === null)!;
    expect(getErrorGroup(db, hrGroup.id, socOnly)).toBeNull();
    expect(getErrorGroup(db, instance.id, socOnly)).toBeNull();
    expect(setErrorState(db, hrGroup.id, 'resolved', 'x', socOnly)).toBeNull();
    expect(setErrorState(db, instance.id, 'resolved', 'x', socOnly)).toBeNull();
    expect(purgeErrorGroups(db, 'all', socOnly)).toBe(1);
    expect(listErrorGroups(db, {}, null).groups.map(g => g.account_id).sort()).toEqual(['hr', null].sort());
    expect(purgeErrorGroups(db, 'all', { accounts: [] })).toBe(0);
    expect(purgeErrorGroups(db, 'all', null)).toBe(2);
  });

  it('stays bounded: a write failure drops and counts', () => {
    const db = memoryDatabases().diag;
    const e = createErrorLog(db, { version: 't' });
    db.exec('DROP TABLE error_samples');
    e.push(rec({ level: 'warn', msg: 'x' }));
    expect(() => e.flush()).not.toThrow();
    expect(e.stats()).toMatchObject({ dropped: 1, last_error: expect.any(String) });
  });
});

describe('restart markers', () => {
  it('running → stopped is clean; a run left running is unclean at the next start; crash is recorded', () => {
    const db = memoryDatabases().diag;
    let t = Date.UTC(2026, 0, 1);
    const now = (): number => t;
    const r1 = startProcessRun(db, { version: '1.0.0', git_sha: 'abc' }, now);
    expect(r1.previous).toBeNull();
    t += 60_000;
    r1.heartbeat();
    t += 60_000;
    r1.end('stopped', 'SIGTERM');
    const r2 = startProcessRun(db, { version: '1.0.1', git_sha: null }, now);
    expect(r2.previous).toMatchObject({ state: 'stopped', end_reason: 'SIGTERM', uptime_s: 120, version: '1.0.0' });
    t += 30_000;
    r2.heartbeat();
    t += 600_000; // killed: no end
    const r3 = startProcessRun(db, { version: '1.0.1', git_sha: null }, now);
    expect(r3.previous).toMatchObject({ state: 'unclean', end_reason: 'not_stopped', uptime_s: 30 });
    r3.end('crashed', 'uncaught_exception');
    expect(listProcessRuns(db).map(r => r.state)).toEqual(['crashed', 'unclean', 'stopped']);
  });

  it('the boot line says how the previous run ended', () => {
    const db = memoryDatabases().diag;
    startProcessRun(db, { version: '0.9.0', git_sha: null }); // left running
    clearLogs();
    const rt = createDiagRuntime(db, { logHistory: BOUNDS, build: { version: '1.0.0', git_sha: null }, processRun: true, flushMs: 3_600_000 });
    logBootLine(rt);
    const boot = capturedLogs().find(l => l.msg === 'process started');
    expect(boot).toMatchObject({ ch: 'app', previous: { state: 'unclean', clean: false, version: '0.9.0' } });
    expect(capturedLogs().some(l => l.msg === 'the previous run did not stop cleanly' && l.level === 'warn')).toBe(true);
    rt.stop('SIGTERM');
    expect(listProcessRuns(db)[0]).toMatchObject({ state: 'stopped', end_reason: 'SIGTERM' });
    // the lines written while it ran are in the history
    expect(queryLogHistory(db, { q: 'process started' }).lines).toHaveLength(1);
  });

  it('the crash hook observes without changing the crash policy: error group, flushed lines, run crashed', () => {
    const db = memoryDatabases().diag;
    const rt = createDiagRuntime(db, { logHistory: BOUNDS, build: { version: '1.0.0', git_sha: null }, processRun: true, flushMs: 3_600_000 });
    const before = process.listenerCount('uncaughtException');
    const err = new TypeError('secret-crash-text-k3');
    err.stack = 'TypeError: secret-crash-text-k3\n    at boom (/app/dist/rules/engine.js:9:9)';
    process.emit('uncaughtExceptionMonitor', err, 'uncaughtException');
    // no uncaughtException handler was added: Node still exits as before
    expect(process.listenerCount('uncaughtException')).toBe(before);
    expect(listProcessRuns(db)[0]).toMatchObject({ state: 'crashed', end_reason: 'uncaught_exception' });
    const g = listErrorGroups(db, {}, null).groups;
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ code: 'uncaught_exception', frame: 'rules/engine:boom', count: 1 });
    expect(queryLogHistory(db, { q: 'process crashing' }).lines).toHaveLength(1);
    expect(JSON.stringify(db.prepare('SELECT * FROM error_samples').all())).not.toContain('secret-crash-text-k3');
    expect(JSON.stringify(db.prepare('SELECT * FROM log_lines').all())).not.toContain('secret-crash-text-k3');
    rt.stop('test');
    expect(process.listeners('uncaughtExceptionMonitor').length).toBe(0);
  });
});

describe('routes', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => { await h.close(); });
  const call = (method: 'get' | 'patch' | 'delete', path: string, key: Parameters<Harness['apiKey']>[0] = 'admin'): request.Test =>
    request(h.url)[method](`/api/v1${path}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`);

  it('GET /diagnose/logs/history finds the lines of one request by its id, also as NDJSON', async () => {
    const r1 = await call('get', '/accounts/nope');
    const id = r1.body.request_id;
    const r = await call('get', `/diagnose/logs/history?request_id=${id}`);
    expect(r.status).toBe(200);
    expect(r.body.enabled).toBe(true);
    expect(r.body.lines.length).toBeGreaterThan(0);
    expect(r.body.lines.every((l: { request_id: string }) => l.request_id === id)).toBe(true);
    const nd = await call('get', `/diagnose/logs/history?request_id=${id}&format=ndjson`);
    expect(nd.headers['content-type']).toMatch(/application\/x-ndjson/);
    const parsed = nd.text.trim().split('\n').map(l => JSON.parse(l) as { request_id: string });
    expect(parsed.length).toBe(r.body.lines.length);
    for (const bad of ['level=nope', 'q=' + 'x'.repeat(101), 'format=xml', 'before_id=-1', 'account=Bad!', 'since=never']) {
      expect((await call('get', `/diagnose/logs/history?${bad}`)).status).toBe(400);
    }
  });

  it('GET /diagnose/logs filters the ring by request id and run id', async () => {
    const r1 = await call('get', '/accounts/nope');
    const id = r1.body.request_id;
    const ring = await call('get', `/diagnose/logs?request_id=${id}`);
    expect(ring.body.lines.length).toBeGreaterThan(0);
    expect(ring.body.lines.every((l: { request_id: string }) => l.request_id === id)).toBe(true);
    const runId = withRun('rules', () => { log.rules.warn('ring run line'); return String(capturedLogs().at(-1)?.run_id); });
    const byRun = await call('get', `/diagnose/logs?run_id=${runId}`);
    expect(byRun.body.lines.map((l: { msg: string }) => l.msg)).toEqual(['ring run line']);
  });

  it('errors: list, show, acknowledge, resolve, export (audited), purge (audited)', async () => {
    log.mail.warn('mailbox call failed', { account: 'soc', op: 'listFolders', code: 'timeout' });
    const list = await call('get', '/diagnose/errors?state=open');
    expect(list.status).toBe(200);
    const g = list.body.groups.find((x: { template: string }) => x.template === 'mailbox call failed');
    expect(g).toMatchObject({ code: 'timeout', account_id: 'soc', count: 1 });
    expect(list.body.counts.open).toBeGreaterThanOrEqual(1);
    const show = await call('get', `/diagnose/errors/${g.id}`);
    expect(show.body.error_group.samples[0].fields).toMatchObject({ op: 'listFolders' });
    const ack = await call('patch', `/diagnose/errors/${g.id}`).set('Content-Type', 'application/json').send({ state: 'acknowledged' });
    expect(ack.body.error_group).toMatchObject({ state: 'acknowledged', state_by: 'key:test-admin' });
    expect((await call('patch', `/diagnose/errors/${g.id}`).set('Content-Type', 'application/json').send({ state: 'gone' })).status).toBe(400);
    expect((await call('patch', '/diagnose/errors/999999').set('Content-Type', 'application/json').send({ state: 'resolved' })).status).toBe(404);
    await call('patch', `/diagnose/errors/${g.id}`).set('Content-Type', 'application/json').send({ state: 'resolved' });
    const exp = await call('get', '/diagnose/errors/export');
    expect(exp.status).toBe(200);
    expect(exp.text.trim().split('\n').map(l => JSON.parse(l).id)).toContain(g.id);
    const purge = await call('delete', '/diagnose/errors?state=resolved');
    expect(purge.body.removed).toBeGreaterThanOrEqual(1);
    expect((await call('get', `/diagnose/errors/${g.id}`)).status).toBe(404);
    expect((await call('delete', '/diagnose/errors')).status).toBe(400);
    const actions = h.deps.audit.list({ limit: 50 }).filter(e => e.action.startsWith('errors.')).map(e => e.action);
    expect(actions).toEqual(expect.arrayContaining(['errors.state', 'errors.export', 'errors.purge']));
    for (const key of ['read', 'write', 'scoped'] as const) expect((await call('get', '/diagnose/errors', key)).status).toBe(403);
  });

  it('privacy canaries: nothing private is stored in a log line or an error sample', async () => {
    const SUBJECT = 'canary-subject-r8w';
    const PASSWORD = 'canary-password-p4z';
    h.fake.addMessage('soc', 'INBOX', { from: 'canary-sender@example.test', subject: SUBJECT, text: 'canary-body-b2' });
    // a failing write path and an auth failure: both log warn lines and become error groups
    await call('get', '/accounts/soc/messages?subject=canary-search-s1');
    await request(h.url).get('/api/v1/accounts').set('Host', HOST).set('Authorization', `Bearer mm_${PASSWORD}`);
    h.deps.diag!.flush();
    const stored = JSON.stringify(h.deps.diag!.db.prepare('SELECT line FROM log_lines').all())
      + JSON.stringify(h.deps.diag!.db.prepare('SELECT fields FROM error_samples').all())
      + JSON.stringify(h.deps.diag!.db.prepare('SELECT template FROM error_groups').all());
    for (const c of [SUBJECT, PASSWORD, 'canary-sender', 'canary-body-b2', 'canary-search-s1', h.apiKey('admin')]) expect(stored).not.toContain(c);
  });
});

describe('both stores on one shared connection', () => {
  it('a flush during an open transaction waits for the next turn instead of failing', () => {
    const db = openDb(':memory:', 'all');
    const s = createLogStore(db, BOUNDS, { flushMs: 3_600_000 });
    s.push(rec());
    db.exec('BEGIN');
    s.flush();
    expect(s.stats()).toMatchObject({ queued: 1, dropped: 0 });
    db.exec('COMMIT');
    s.flush();
    expect(s.stats()).toMatchObject({ queued: 0, written: 1 });
    s.stop();
  });
});

describe('diag.db step 2', () => {
  it('a step-1 file is upgraded: the error tables are dropped and created with the (fingerprint, account_id) key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-diag2-'));
    const path = join(dir, 'diag.db');
    try {
      const raw = new DatabaseSync(path);
      raw.exec(DB_SCHEMAS.diag.migrations[1]);
      raw.exec('CREATE TABLE schema_versions (file TEXT PRIMARY KEY, version INTEGER NOT NULL)');
      raw.prepare("INSERT INTO schema_versions (file, version) VALUES ('diag', 1)").run();
      raw.prepare("INSERT INTO error_groups (fingerprint, level, ch, template, first_seen, last_seen, account_id) VALUES ('f', 'warn', 'mail', 'm', 't', 't', 'soc')").run();
      raw.prepare("INSERT INTO log_lines (at, level, ch, msg, line, bytes) VALUES ('t', 'info', 'app', 'kept', '{}', 2)").run();
      raw.close();
      const db = openDb(path, 'diag');
      expect(schemaVersionOf(db, 'diag')).toBe(2);
      expect(db.prepare('SELECT COUNT(*) AS n FROM error_groups').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM log_lines').get()).toEqual({ n: 1 });
      db.prepare("INSERT INTO error_groups (fingerprint, account_id, level, ch, template, first_seen, last_seen) VALUES ('f', 'soc', 'warn', 'mail', 'm', 't', 't')").run();
      db.prepare("INSERT INTO error_groups (fingerprint, account_id, level, ch, template, first_seen, last_seen) VALUES ('f', 'hr', 'warn', 'mail', 'm', 't', 't')").run();
      expect(() => db.prepare("INSERT INTO error_groups (fingerprint, account_id, level, ch, template, first_seen, last_seen) VALUES ('f', 'hr', 'warn', 'mail', 'm', 't', 't')").run()).toThrow();
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
