/**
 * The webhook outbox never loses an undelivered event to the prune (docs/WEBHOOKS.md "When an event can be dropped",
 * SCOPE §9 / §18): pending / held rows are outside the age / cap prune and bounded per webhook by
 * MAILMANAGER_WEBHOOK_MAX_BACKLOG. Receiver down + 3000 arrivals → the newest 1000 pending, the rest failed /
 * backlog_overflow, one warn line per episode, a diagnose finding; receiver back → the 1000 are delivered. Plus: old
 * pending rows survive the age prune, held rows expire to expired_held after the retention days, a full backlog
 * refuses a retry, and a row dropped while it was being sent is not revived by its failure.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { pruneOld, WEBHOOK_OPEN_SQL } from '../../src/db.js';
import { buildDiagnoseReport } from '../../src/diagnose/report.js';
import type { WebhookRuntime } from '../../src/types.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';
import { capturedLogs, clearLogs } from '../helpers/logs.js';
import { startReceiver, type Receiver } from '../helpers/webhook-receiver.js';

const SECRET = 'whsec-Backlog-Signing-Secret-0123456789abcdef';
const DAY = 86_400_000;

let rx: Receiver;
let h: Harness;
let clock = 0;
let secretsFile = '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-whb-'));

const wh = (): WebhookRuntime => h.deps.webhooks!;
const admin = () => ({
  post: (p: string, body?: unknown) => request(h.url).post(`/api/v1${p}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey('admin')}`).set('Content-Type', 'application/json').send(JSON.stringify(body ?? {})),
});

async function boot(env: Record<string, string> = {}): Promise<void> {
  h = await startHarness({
    env: {
      MAILMANAGER_WEBHOOKS_ENABLED: 'true',
      MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: rx.allowEntry,
      MAILMANAGER_WEBHOOK_SECRETS: secretsFile,
      MAILMANAGER_WEBHOOK_MAX_ATTEMPTS: '6',
      MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS: '5000',
      MAILMANAGER_WEBHOOK_MAX_BACKLOG: '1000',
      MAILMANAGER_WEBHOOKS_MAX_PER_POLL: '200',
      MAILMANAGER_RETENTION_DAYS: '30',
      MAILMANAGER_LOG_RING_SIZE: '0',
      ...env,
    },
    webhooks: { now: () => clock, random: () => 0.5 },
  });
}

async function createHook(name: string, url = rx.url(`/${name}`)): Promise<number> {
  const r = await admin().post('/accounts/soc/webhooks', { name, url });
  expect(r.status).toBe(201);
  return r.body.id as number;
}

const count = (where: string, ...args: Array<string | number>): number =>
  Number((h.deps.db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE ${where}`).get(...args) as { n: number }).n);
const prune = () => pruneOld(h.deps.db, { days: 30, auditMaxRows: 0, ruleRunsMaxRows: 0, webhookDeliveriesMaxRows: 5000, auditMinKeepHours: 0 }, clock);

/** `n` messages into INBOX and the watcher polls until it has seen them all. */
async function arrive(n: number): Promise<number> {
  for (let i = 0; i < n; i++) h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: `m${i}` });
  let total = 0;
  for (;;) {
    const got = await wh().watcher!.pollAccount('soc');
    if (!got) return total;
    total += got;
  }
}

beforeAll(async () => {
  rx = await startReceiver();
  secretsFile = path.join(dir, 'secrets.json');
});
afterAll(async () => {
  await rx.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  clock = Date.parse('2026-12-16T10:00:00.000Z');
  rx.requests.length = 0;
  rx.respond = () => ({ status: 200, body: 'ok' });
  fs.writeFileSync(secretsFile, JSON.stringify({ '*': SECRET }));
  clearLogs();
});
afterEach(async () => { await h.close(); });

describe('backlog limit (receiver down)', () => {
  it('3000 arrivals with cap 5000 / backlog 1000: the newest 1000 stay pending, the rest fail backlog_overflow; nothing pending is pruned; the receiver comes back and gets the 1000', async () => {
    await boot();
    const id = await createHook('down');
    expect(await wh().watcher!.pollAccount('soc')).toBe(0); // cursor at the folder's end
    rx.respond = () => ({ status: 503, body: 'down' });
    await wh().sender.runOnce(); // nothing due yet

    expect(await arrive(3000)).toBe(3000);
    expect(count(`webhook_id = ? AND ${WEBHOOK_OPEN_SQL}`, id)).toBe(1000);
    expect(count(`webhook_id = ? AND status = 'pending'`, id)).toBe(1000);
    expect(count(`webhook_id = ? AND status = 'failed' AND last_error = 'backlog_overflow'`, id)).toBe(2000);
    // exactly the NEWEST 1000 are pending
    const uids = (h.deps.db.prepare(`SELECT uid FROM webhook_deliveries WHERE status = 'pending' ORDER BY uid`).all() as Array<{ uid: number }>).map(r => Number(r.uid));
    const all = (h.deps.db.prepare('SELECT uid FROM webhook_deliveries ORDER BY uid').all() as Array<{ uid: number }>).map(r => Number(r.uid));
    expect(uids).toEqual(all.slice(-1000));

    // one warn line for the whole episode (ids and counts only)
    const warns = capturedLogs().filter(l => l.ch === 'webhooks' && l.level === 'warn' && l.msg.startsWith('webhook backlog full'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ account: 'soc', webhook: id, rows: 200, max_backlog: 1000 });

    // the prune (age + cap) never removes a pending row, even long after the retention days
    clock += 40 * DAY;
    prune();
    expect(count(`status = 'pending'`)).toBe(1000);
    expect(count(`status = 'failed'`)).toBe(0); // the dropped rows were history: past retention they go

    // receiver back: every pending row is delivered
    rx.respond = () => ({ status: 200, body: 'ok' });
    for (let i = 0; i < 100 && count(`status = 'pending'`) > 0; i++) await wh().sender.runOnce();
    expect(count(`status = 'delivered'`)).toBe(1000);
    expect(rx.requests.filter(r => r.json.event === 'message.arrived' && r.json.attempt === 1)).toHaveLength(1000);

    // the next arrival ends the episode (info line with the total), a later overflow starts a new one (one warn)
    expect(await arrive(1)).toBe(1);
    expect(capturedLogs().filter(l => l.msg === 'webhook backlog below its limit again')).toEqual([expect.objectContaining({ webhook: id, dropped_rows: 2000 })]);
    rx.respond = () => ({ status: 503, body: 'down' });
    expect(await arrive(1200)).toBe(1200);
    expect(capturedLogs().filter(l => l.level === 'warn' && l.msg.startsWith('webhook backlog full'))).toHaveLength(2);
  });

  it('the delivery list and diagnose show the dropped events; a full backlog refuses a retry', async () => {
    await boot({ MAILMANAGER_WEBHOOK_MAX_BACKLOG: '10' });
    const id = await createHook('small');
    await wh().watcher!.pollAccount('soc');
    expect(await arrive(25)).toBe(25);
    expect(count(`status = 'pending'`)).toBe(10);
    const listed = wh().store.listDeliveries('soc', { limit: 200, status: 'failed' }).deliveries;
    expect(listed).toHaveLength(15);
    expect(listed.every(d => d.last_error === 'backlog_overflow' && d.next_attempt_at === null)).toBe(true);

    const r = buildDiagnoseReport(h.deps, null, { now: new Date(clock), env: {} });
    const acct = r.webhooks.accounts.find(a => a.account === 'soc')!;
    expect(acct.dropped).toEqual([{ webhook: id, backlog_overflow: 15, expired_held: 0, last_at: new Date(clock).toISOString() }]);
    const f = r.findings.find(x => x.code === 'webhook_backlog_overflow');
    expect(f).toMatchObject({ level: 'warn' });
    expect(f?.message).toContain(`webhook ${id}: 15 dropped`);
    expect(r.findings.map(x => x.code)).not.toContain('webhook_held_expired');

    // backlog full: a retry would be dropped again at once → refused (409), the row stays failed
    const res = await admin().post(`/accounts/soc/webhook-deliveries/${listed[0].id}/retry`);
    expect(res.status).toBe(409);
    expect(wh().store.delivery(listed[0].id)?.status).toBe('failed');
    // room again: the retry is accepted
    for (let i = 0; i < 5 && count(`status = 'pending'`) > 0; i++) await wh().sender.runOnce();
    expect((await admin().post(`/accounts/soc/webhook-deliveries/${listed[0].id}/retry`)).status).toBe(200);
  });

  it('a row dropped by the limit while it was being sent is not revived by that send\'s failure', async () => {
    await boot({ MAILMANAGER_WEBHOOK_MAX_BACKLOG: '10' });
    const id = await createHook('race');
    await wh().watcher!.pollAccount('soc');
    await arrive(10);
    const oldest = wh().store.due(new Date(clock).toISOString(), 1)[0];
    await arrive(1); // the oldest is dropped
    expect(wh().store.openDelivery(oldest.id)).toBeNull();
    wh().store.markFailed(oldest.id, 'http_5xx', 503, new Date(clock + 60_000).toISOString(), new Date(clock).toISOString());
    expect(wh().store.delivery(oldest.id)).toMatchObject({ status: 'failed', last_error: 'backlog_overflow', attempts: 0 });
    expect(count(`webhook_id = ? AND ${WEBHOOK_OPEN_SQL}`, id)).toBe(10);
  });
});

describe('held rows', () => {
  it('held rows survive the age prune; past the retention days they expire to failed / expired_held (warn, diagnose)', async () => {
    await boot();
    const id = await createHook('held');
    await wh().watcher!.pollAccount('soc');
    fs.writeFileSync(secretsFile, JSON.stringify({})); // no secret: undeliverable → held
    expect(await arrive(3)).toBe(3);
    await wh().sender.runOnce();
    expect(count(`webhook_id = ? AND status = 'held'`, id)).toBe(3);

    clock += 29 * DAY;
    prune();
    await wh().sender.runOnce();
    expect(count(`status = 'held'`)).toBe(3); // within the retention days: kept, never pruned

    clock += 2 * DAY; // 31 days after the arrival
    await wh().sender.runOnce();
    expect(count(`status = 'held'`)).toBe(0);
    expect(count(`status = 'failed' AND last_error = 'expired_held'`)).toBe(3);
    const warns = capturedLogs().filter(l => l.level === 'warn' && l.msg.startsWith('held webhook deliveries expired'));
    expect(warns).toEqual([expect.objectContaining({ account: 'soc', webhook: id, rows: 3 })]);
    // an expired row is history from now on (age = when it became terminal): the next prune keeps it
    prune();
    expect(count(`last_error = 'expired_held'`)).toBe(3);
    const r = buildDiagnoseReport(h.deps, null, { now: new Date(clock), env: {} });
    expect(r.findings.find(x => x.code === 'webhook_held_expired')?.message).toContain(`webhook ${id}: 3 expired`);
  });

  it('with MAILMANAGER_RETENTION_DAYS=0 held rows never expire', async () => {
    await boot({ MAILMANAGER_RETENTION_DAYS: '0' });
    await createHook('keep');
    await wh().watcher!.pollAccount('soc');
    fs.writeFileSync(secretsFile, JSON.stringify({}));
    await arrive(2);
    await wh().sender.runOnce();
    clock += 400 * DAY;
    await wh().sender.runOnce();
    expect(count(`status = 'held'`)).toBe(2);
  });
});
