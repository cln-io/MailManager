/**
 * Webhooks end to end on the harness (fake mailboxes) and a loopback receiver: REST CRUD + states, the signed request
 * (headers, signature recomputed, body shape of both payloads), arrival → exactly one delivery, pre-existing mail
 * never fires, the outbox transaction, retries with backoff on an injected clock, give-up, retry, redirect refused,
 * a non-allow-listed host never contacted, no secret → held → released, switch off, UIDVALIDITY change, a message
 * gone before the send, URL masking, and canaries (URL host / path / query token, secret, response body) never logged.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { decodeMessageId } from '../../src/mail/message-id.js';
import type { WebhookRuntime } from '../../src/types.js';
import { HOST, startHarness, type Harness } from '../helpers/app.js';
import { allLogText, capturedLogs, clearLogs } from '../helpers/logs.js';
import { startReceiver, verifySignature, type Receiver } from '../helpers/webhook-receiver.js';

const SECRET = 'whsec-Canary-Signing-Secret-0123456789abcdef';
const QUERY_TOKEN = 'qtok-Canary-Receiver-Token-77zz';
const PATH_CANARY = 'canary-hook-path-xq';
const RESPONSE_CANARY = 'Canary-Receiver-Response-Body-9t';
const SUBJECT = 'Canary Webhook Subject Invoice';

let rx: Receiver;
let other: Receiver;
let h: Harness;
let clock = 0;
let secretsFile = '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-wh-'));

const wh = (): WebhookRuntime => h.deps.webhooks!;
const api = (key: Parameters<Harness['apiKey']>[0] = 'admin') => ({
  get: (p: string) => request(h.url).get(`/api/v1${p}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`),
  post: (p: string, body?: unknown) => request(h.url).post(`/api/v1${p}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`).set('Content-Type', 'application/json').send(JSON.stringify(body ?? {})),
  patch: (p: string, body: unknown) => request(h.url).patch(`/api/v1${p}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`).set('Content-Type', 'application/json').send(JSON.stringify(body)),
  del: (p: string) => request(h.url).delete(`/api/v1${p}`).set('Host', HOST).set('Authorization', `Bearer ${h.apiKey(key)}`),
});

function writeSecrets(map: Record<string, string>): void {
  fs.writeFileSync(secretsFile, JSON.stringify(map));
}

async function boot(env: Record<string, string> = {}): Promise<void> {
  h = await startHarness({
    env: {
      MAILMANAGER_WEBHOOKS_ENABLED: 'true',
      MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: rx.allowEntry,
      MAILMANAGER_WEBHOOK_SECRETS: secretsFile,
      MAILMANAGER_WEBHOOK_MAX_ATTEMPTS: '3',
      MAILMANAGER_LOG_RING_SIZE: '0',
      ...env,
    },
    webhooks: { now: () => clock, random: () => 0.5 },
  });
}

async function createHook(body: Record<string, unknown>): Promise<number> {
  const r = await api().post('/accounts/soc/webhooks', body);
  expect(r.status).toBe(201);
  return r.body.id as number;
}

beforeAll(async () => {
  rx = await startReceiver();
  other = await startReceiver();
  secretsFile = path.join(dir, 'webhook-secrets.json');
});
afterAll(async () => {
  await rx.close();
  await other.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  clock = Date.now();
  rx.requests.length = 0; rx.connections = 0;
  other.requests.length = 0; other.connections = 0;
  rx.respond = () => ({ status: 200, body: RESPONSE_CANARY });
  writeSecrets({ '*': SECRET });
  clearLogs();
});
afterEach(async () => { await h.close(); });

describe('REST and states', () => {
  it('creates, reads, masks the query, changes and deletes; states follow the configuration', async () => {
    await boot();
    const url = rx.url(`/${PATH_CANARY}?token=${QUERY_TOKEN}`);
    const created = await api().post('/accounts/soc/webhooks', { name: 'pipeline', url });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'pipeline', folder: 'INBOX', payload: 'ids', enabled: true, url, url_has_query: true, state: 'active', consecutive_failures: 0 });
    const id = created.body.id as number;

    // a read key and a restricted admin see the query masked
    for (const key of ['read', 'scopedAdmin'] as const) {
      const r = await api(key).get(`/accounts/soc/webhooks/${id}`);
      expect(r.status).toBe(200);
      expect(r.body.url).toBe(`http://127.0.0.1:${rx.port}/…`);
      expect(r.text).not.toContain(QUERY_TOKEN);
      expect(r.text).not.toContain(PATH_CANARY);
      const list = await api(key).get('/accounts/soc/webhooks');
      expect(list.text).not.toContain(QUERY_TOKEN);
      expect(list.text).not.toContain(PATH_CANARY);
      expect(list.body.webhooks[0].url).toBe(`http://127.0.0.1:${rx.port}/…`);
    }

    // states
    writeSecrets({});
    expect((await api().get(`/accounts/soc/webhooks/${id}`)).body.state).toBe('no_secret');
    writeSecrets({ 'soc/pipeline': SECRET });
    expect((await api().patch(`/accounts/soc/webhooks/${id}`, { enabled: false })).body.state).toBe('disabled');
    expect((await api().patch(`/accounts/soc/webhooks/${id}`, { enabled: true, url: other.url('/x') })).body.state).toBe('blocked_host');
    expect((await api().patch(`/accounts/soc/webhooks/${id}`, { url: rx.url('/x'), payload: 'envelope', folder: 'Archive' })).body).toMatchObject({ state: 'active', payload: 'envelope', folder: 'Archive' });

    // a duplicate name, a bad url, unknown fields
    const dup = await api().post('/accounts/soc/webhooks', { name: 'pipeline', url });
    expect(dup.status).toBe(409);
    expect((await api().post('/accounts/soc/webhooks', { name: 'x', url: 'https://user:pw@hooks.example.test/' })).body.error).toBe('invalid_argument');
    expect((await api().post('/accounts/soc/webhooks', { name: 'x', url: 'https://hooks.example.test/#f' })).body.error).toBe('invalid_argument');
    expect((await api().post('/accounts/soc/webhooks', { name: 'x', url, secret: 'nope' })).body.error).toBe('invalid_argument');
    expect((await api().post('/accounts/soc/webhooks', { name: 'Bad Name', url })).body.error).toBe('invalid_argument');

    expect((await api().del(`/accounts/soc/webhooks/${id}`)).body).toEqual({ ok: true, id });
    expect((await api().get(`/accounts/soc/webhooks/${id}`)).status).toBe(404);

    const actions = h.deps.audit.list({ limit: 50, account_id: 'soc' }).filter(a => a.outcome === 'ok').map(a => a.action);
    expect(actions.filter(a => a === 'webhook.create')).toHaveLength(1);
    expect(actions.filter(a => a === 'webhook.update')).toHaveLength(3);
    expect(actions).toContain('webhook.delete');
  });

  it('engine_off with the switch off; a restricted admin may only turn a webhook off (a rename is a secret change)', async () => {
    await boot({ MAILMANAGER_WEBHOOKS_ENABLED: 'false' });
    expect(wh().watcher).toBeNull();
    const id = await createHook({ name: 'a', url: rx.url('/a') });
    expect((await api().get(`/accounts/soc/webhooks/${id}`)).body.state).toBe('engine_off');

    expect((await api('scopedAdmin').post('/accounts/soc/webhooks', { name: 'b', url: rx.url('/b') })).status).toBe(403);
    expect((await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { url: rx.url('/c') })).status).toBe(403);
    expect((await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { folder: 'Archive' })).status).toBe(403);
    expect((await api('scopedAdmin').del(`/accounts/soc/webhooks/${id}`)).status).toBe(403);
    expect((await api('scopedAdmin').post(`/accounts/soc/webhooks/${id}/test`)).status).toBe(403);
    expect((await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { name: 'renamed' })).status).toBe(403);
    expect((await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { enabled: false, name: 'renamed' })).status).toBe(403);
    expect((await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { enabled: false })).body).toMatchObject({ enabled: false, name: 'a' });
    expect((await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { enabled: true })).status).toBe(403);
    expect((await api().patch(`/accounts/soc/webhooks/${id}`, { name: 'renamed' })).body).toMatchObject({ name: 'renamed' });
    expect((await api('write').post('/accounts/soc/webhooks', { name: 'c', url: rx.url('/c') })).status).toBe(403);
    expect((await api('read').get('/accounts/soc/webhooks')).status).toBe(200);
  });
});

describe('the signed request', () => {
  it('test sends a signed ping even with the switch off; headers and signature check out', async () => {
    await boot({ MAILMANAGER_WEBHOOKS_ENABLED: 'false' });
    const id = await createHook({ name: 'ping', url: rx.url(`/${PATH_CANARY}?token=${QUERY_TOKEN}`) });
    const r = await api().post(`/accounts/soc/webhooks/${id}/test`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status_code: 200, code: null });
    expect(rx.requests).toHaveLength(1);
    const req = rx.requests[0];
    expect(req.method).toBe('POST');
    expect(req.path).toBe(`/${PATH_CANARY}?token=${QUERY_TOKEN}`);
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['user-agent']).toMatch(/^MailManager\//);
    expect(req.headers['x-mailmanager-event']).toBe('ping');
    expect(req.headers['x-mailmanager-delivery']).toBe(req.json.delivery_id);
    expect(Math.abs(Number(req.headers['x-mailmanager-timestamp']) - clock / 1000)).toBeLessThan(2);
    expect(verifySignature(SECRET, req)).toBe(true);
    expect(verifySignature(`${SECRET}x`, req)).toBe(false);
    expect(req.json).toMatchObject({ version: 1, event: 'ping', attempt: 1, account: 'soc', folder: 'INBOX', webhook: { id, name: 'ping' }, destination: `http://127.0.0.1:${rx.port}` });
    // the signature covers webhook + destination: a body re-pointed at another webhook or receiver fails verification
    for (const forged of [{ ...req.json, webhook: { id: id + 1, name: 'other' } }, { ...req.json, destination: 'https://hooks.example.test' }]) {
      expect(verifySignature(SECRET, { ...req, raw: JSON.stringify(forged) })).toBe(false);
    }
    // no delivery row for a test; an audit row
    expect(wh().store.listDeliveries('soc', { limit: 10 }).deliveries).toEqual([]);
    expect(h.deps.audit.list({ limit: 10, action: 'webhook.test' })).toHaveLength(1);
  });

  it('arrival → exactly one delivery; mail already there never fires; ids payload carries no mail content', async () => {
    await boot();
    h.fake.addMessage('soc', 'INBOX', { from: 'old@example.test', subject: 'already here' });
    const id = await createHook({ name: 'ids', url: rx.url('/ids') });
    expect(await wh().watcher!.pollAccount('soc')).toBe(0); // first poll: the cursor is created at UIDNEXT - 1
    await wh().sender.runOnce();
    expect(rx.requests).toHaveLength(0);

    const ref = h.fake.addMessage('soc', 'INBOX', { from: 'attacker@phish.example.test', to: 'soc@example.test', subject: SUBJECT, text: 'secret body' });
    expect(await wh().watcher!.pollAccount('soc')).toBe(1);
    expect(await wh().watcher!.pollAccount('soc')).toBe(0); // nothing new
    expect(await wh().sender.runOnce()).toBe(1);
    expect(await wh().sender.runOnce()).toBe(0);
    expect(rx.requests).toHaveLength(1);
    const req = rx.requests[0];
    expect(verifySignature(SECRET, req)).toBe(true);
    expect(req.headers['x-mailmanager-event']).toBe('message.arrived');
    expect(Object.keys(req.json).sort()).toEqual(['account', 'attempt', 'delivery_id', 'destination', 'event', 'folder', 'message', 'sent_at', 'version', 'webhook']);
    expect(req.json).toMatchObject({ version: 1, event: 'message.arrived', attempt: 1, account: 'soc', folder: 'INBOX', message: { uid: ref.uid, uidvalidity: ref.uidvalidity },
      webhook: { id, name: 'ids' }, destination: `http://127.0.0.1:${rx.port}` });
    expect(decodeMessageId(req.json.message.id)).toEqual(ref);
    expect(typeof req.json.message.size).toBe('number');
    expect(typeof req.json.message.received_at).toBe('string');
    expect(req.raw).not.toContain(SUBJECT);
    expect(req.raw).not.toContain('phish.example.test');
    expect(req.raw).not.toContain('secret body');

    const list = await api('read').get(`/accounts/soc/webhook-deliveries?webhook_id=${id}`);
    expect(list.body.deliveries).toHaveLength(1);
    expect(list.body.deliveries[0]).toMatchObject({ status: 'delivered', attempts: 1, last_status_code: 200, last_error: null, delivery_id: req.json.delivery_id });
    expect((await api('read').get(`/accounts/soc/webhooks/${id}`)).body).toMatchObject({ last_status_code: 200, last_error: null, consecutive_failures: 0 });

    // the message id in the payload opens the message through the API
    const msg = await api('read').get(`/accounts/soc/messages/${req.json.message.id}`);
    expect(msg.body.subject).toBe(SUBJECT);
  });

  it('envelope payload: envelope fields, never a body or attachments; a message gone before the send → envelope_unavailable', async () => {
    await boot();
    await createHook({ name: 'env', url: rx.url('/env'), payload: 'envelope' });
    await wh().watcher!.pollAccount('soc');
    const ref = h.fake.addMessage('soc', 'INBOX', {
      from: 'Attacker <attacker@phish.example.test>', to: 'soc@example.test', cc: 'cc@example.test', subject: SUBJECT, text: 'secret body',
      headers: { 'Message-ID': '<env-1@phish.example.test>' }, attachments: [{ filename: 'a.txt', content: 'attachment-bytes-x' }],
    });
    await wh().watcher!.pollAccount('soc');
    await wh().sender.runOnce();
    const req = rx.requests[0];
    expect(Object.keys(req.json.envelope).sort()).toEqual(['cc', 'date', 'flags', 'from', 'has_attachments', 'message_id', 'size', 'subject', 'to']);
    expect(req.json.envelope).toMatchObject({ subject: SUBJECT, message_id: '<env-1@phish.example.test>', has_attachments: true, from: [{ address: 'attacker@phish.example.test' }] });
    expect(req.raw).not.toContain('secret body');
    expect(req.raw).not.toContain('attachment-bytes-x');
    expect(req.json.envelope_unavailable).toBeUndefined();

    // the next message is moved away (a rule, a person) between detection and send
    const ref2 = h.fake.addMessage('soc', 'INBOX', { from: 'x@example.test', subject: 'gone soon' });
    await wh().watcher!.pollAccount('soc');
    h.fake.expunge('soc', 'INBOX', ref2.uid);
    await wh().sender.runOnce();
    expect(rx.requests).toHaveLength(2);
    expect(rx.requests[1].json.envelope).toBeUndefined();
    expect(rx.requests[1].json.envelope_unavailable).toBe(true);
    expect(rx.requests[1].json.message.uid).toBe(ref2.uid);
    expect(ref.uid).toBeLessThan(ref2.uid);
  });
});

describe('the outbox', () => {
  it('insert + cursor are one transaction; a re-read of the same messages adds no row', async () => {
    await boot();
    const id = await createHook({ name: 'tx', url: rx.url('/tx') });
    await wh().watcher!.pollAccount('soc');
    const cur0 = wh().store.getCursor('soc', 'INBOX')!;
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'one' });
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'two' });

    // a failing insert (unknown webhook id → foreign key) rolls the whole batch back, cursor included
    expect(() => wh().store.recordArrivals('soc', 'INBOX', [id, 999_999], [{ uidvalidity: cur0.uidvalidity, uid: cur0.last_uid + 1, received_at: null, size: 1 }], cur0.uidvalidity, cur0.last_uid + 1)).toThrow();
    expect(wh().store.getCursor('soc', 'INBOX')).toEqual(cur0);
    expect(wh().store.listDeliveries('soc', { limit: 10 }).deliveries).toEqual([]);

    expect(await wh().watcher!.pollAccount('soc')).toBe(2);
    // as after a crash before anything was sent: the cursor goes back, the same messages are read again
    wh().store.setCursor('soc', 'INBOX', cur0.uidvalidity, cur0.last_uid);
    expect(await wh().watcher!.pollAccount('soc')).toBe(0);
    expect(wh().store.listDeliveries('soc', { limit: 10 }).deliveries).toHaveLength(2);
  });

  it('retries with backoff on the injected clock, gives up after max attempts, retry re-queues', async () => {
    await boot();
    const id = await createHook({ name: 'flaky', url: rx.url('/flaky') });
    await wh().watcher!.pollAccount('soc');
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    await wh().watcher!.pollAccount('soc');
    rx.respond = () => ({ status: 503, body: RESPONSE_CANARY });

    expect(await wh().sender.runOnce()).toBe(1);
    let d = wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0];
    expect(d).toMatchObject({ status: 'pending', attempts: 1, last_status_code: 503, last_error: 'http_5xx' });
    expect(Date.parse(d.next_attempt_at!) - clock).toBe(60_000);
    expect(await wh().sender.runOnce()).toBe(0); // not due yet
    clock += 60_001;
    expect(await wh().sender.runOnce()).toBe(1);
    d = wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0];
    expect(d.attempts).toBe(2);
    expect(Date.parse(d.next_attempt_at!) - clock).toBe(300_000);
    clock += 300_001;
    expect(await wh().sender.runOnce()).toBe(1);
    d = wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0];
    expect(d).toMatchObject({ status: 'failed', attempts: 3, last_error: 'too_many_attempts', last_status_code: 503, next_attempt_at: null });
    expect(rx.requests.map(r => r.json.attempt)).toEqual([1, 2, 3]);
    expect(new Set(rx.requests.map(r => r.headers['x-mailmanager-delivery'])).size).toBe(1); // one idempotency key
    expect((await api('read').get(`/accounts/soc/webhooks/${id}`)).body).toMatchObject({ consecutive_failures: 3, last_error: 'http_5xx', last_status_code: 503 });
    clock += 10 * 3_600_000;
    expect(await wh().sender.runOnce()).toBe(0);

    // retry: unrestricted admin only; only a failed row
    expect((await api('scopedAdmin').post(`/accounts/soc/webhook-deliveries/${d.id}/retry`)).status).toBe(403);
    expect((await api('read').get('/accounts/soc/webhook-deliveries?status=failed')).body.deliveries).toHaveLength(1);
    rx.respond = () => ({ status: 204 });
    const r = await api().post(`/accounts/soc/webhook-deliveries/${d.id}/retry`);
    expect(r.body).toMatchObject({ ok: true, delivery: { status: 'pending', attempts: 0 } });
    expect((await api().post(`/accounts/soc/webhook-deliveries/${d.id}/retry`)).status).toBe(409);
    expect(await wh().sender.runOnce()).toBe(1);
    expect(wh().store.delivery(d.id)).toMatchObject({ status: 'delivered', last_status_code: 204 });
    expect((await api('read').get(`/accounts/soc/webhooks/${id}`)).body.consecutive_failures).toBe(0);
    expect((await api().post('/accounts/soc/webhook-deliveries/999999/retry')).status).toBe(404);
    expect(h.deps.audit.list({ limit: 10, action: 'webhook_delivery.retry' }).map(a => a.outcome).sort()).toEqual(['error', 'ok']);
  });

  it('a redirect is a failed delivery and is never followed', async () => {
    await boot();
    const id = await createHook({ name: 'redir', url: rx.url('/r') });
    rx.respond = () => ({ status: 302, headers: { Location: other.url('/elsewhere') } });
    const t = await api().post(`/accounts/soc/webhooks/${id}/test`);
    expect(t.body).toMatchObject({ ok: false, status_code: 302, code: 'redirect_refused' });
    expect(other.connections).toBe(0);
    await wh().watcher!.pollAccount('soc');
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    await wh().watcher!.pollAccount('soc');
    await wh().sender.runOnce();
    expect(wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0]).toMatchObject({ status: 'pending', last_error: 'redirect_refused', last_status_code: 302 });
    expect(other.connections).toBe(0);
  });

  it('a host that is not allow-listed is never contacted: blocked_host, rows held', async () => {
    await boot();
    const id = await createHook({ name: 'blocked', url: other.url('/x') });
    expect((await api().get(`/accounts/soc/webhooks/${id}`)).body.state).toBe('blocked_host');
    expect((await api().post(`/accounts/soc/webhooks/${id}/test`)).body).toMatchObject({ ok: false, status_code: null, code: 'blocked_host' });
    await wh().watcher!.pollAccount('soc');
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    expect(await wh().watcher!.pollAccount('soc')).toBe(1);
    expect(await wh().sender.runOnce()).toBe(0);
    expect(wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0]).toMatchObject({ status: 'held', last_error: 'blocked_host', attempts: 0 });
    expect(other.connections).toBe(0);
    expect(rx.connections).toBe(0);
  });

  it('no secret → held; a secret added later (file re-read) releases and delivers', async () => {
    await boot();
    writeSecrets({ 'soc/other-hook': SECRET });
    const id = await createHook({ name: 'nosecret', url: rx.url('/n') });
    expect((await api().get(`/accounts/soc/webhooks/${id}`)).body.state).toBe('no_secret');
    expect((await api().post(`/accounts/soc/webhooks/${id}/test`)).body.code).toBe('no_secret');
    await wh().watcher!.pollAccount('soc');
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    await wh().watcher!.pollAccount('soc');
    await wh().sender.runOnce();
    expect(wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0]).toMatchObject({ status: 'held', last_error: 'no_secret' });
    expect(rx.connections).toBe(0);
    writeSecrets({ 'soc/nosecret': `${SECRET}-own` });
    expect(await wh().sender.runOnce()).toBe(1);
    expect(rx.requests).toHaveLength(1);
    expect(verifySignature(`${SECRET}-own`, rx.requests[0])).toBe(true);
    // disabled webhook: its rows are held too
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'y' });
    await wh().watcher!.pollAccount('soc');
    await api().patch(`/accounts/soc/webhooks/${id}`, { enabled: false });
    expect(await wh().sender.runOnce()).toBe(0);
    expect(wh().store.listDeliveries('soc', { limit: 1 }).deliveries[0].status).toBe('held');
  });

  it('switch off: nothing is watched or sent, but the explicit test works', async () => {
    await boot({ MAILMANAGER_WEBHOOKS_ENABLED: 'false' });
    const id = await createHook({ name: 'off', url: rx.url('/off') });
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    expect(wh().watcher).toBeNull();
    expect(await wh().sender.runOnce()).toBe(0);
    expect(rx.connections).toBe(0);
    expect((await api().post(`/accounts/soc/webhooks/${id}/test`)).body.ok).toBe(true);
    expect(rx.requests.map(r => r.json.event)).toEqual(['ping']);
    expect((await api().get('/status')).body.switches.webhooks_enabled).toBe(false);
  });

  it('a UIDVALIDITY change resets the cursor with one warn line and fires nothing for old mail', async () => {
    await boot();
    await createHook({ name: 'uv', url: rx.url('/uv') });
    h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    await wh().watcher!.pollAccount('soc');
    h.fake.bumpUidValidity('soc', 'INBOX');
    expect(await wh().watcher!.pollAccount('soc')).toBe(0);
    expect(capturedLogs().filter(l => l.ch === 'webhooks' && l.msg.includes('UIDVALIDITY changed'))).toHaveLength(1);
    const ref = h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'new' });
    expect(await wh().watcher!.pollAccount('soc')).toBe(1);
    await wh().sender.runOnce();
    expect(rx.requests.map(r => r.json.message.uid)).toEqual([ref.uid]);
  });

  it('a rule moving the message in the same interval: the webhook still fires for the arrival', async () => {
    await boot({ MAILMANAGER_WRITES_ENABLED: 'true' });
    h.fake.addFolder('soc', 'Phish');
    await createHook({ name: 'order', url: rx.url('/o') });
    await wh().watcher!.pollAccount('soc');
    const ref = h.fake.addMessage('soc', 'INBOX', { from: 'a@example.test', subject: 'x' });
    await wh().watcher!.pollAccount('soc');
    await h.deps.mail.move({ kind: 'api_key', name: 't', sub: 'key:t', role: 'write', groups: [], scopes: [], clientId: '', accounts: null }, 'soc',
      (await api('read').get('/accounts/soc/messages')).body.messages[0].id, 'Phish');
    await wh().sender.runOnce();
    expect(rx.requests).toHaveLength(1);
    expect(rx.requests[0].json.message.uid).toBe(ref.uid);
  });
});

describe('privacy', () => {
  it('URL host, path, query token, secret, response body, subject and folder never reach a log line or a non-admin reply', async () => {
    await boot();
    h.fake.addFolder('soc', 'CanaryFolderWebhooks');
    const url = rx.url(`/${PATH_CANARY}?token=${QUERY_TOKEN}`);
    const id = await createHook({ name: 'canary', url, payload: 'envelope', folder: 'CanaryFolderWebhooks' });
    await api().post(`/accounts/soc/webhooks/${id}/test`);
    await wh().watcher!.pollAccount('soc');
    h.fake.addMessage('soc', 'CanaryFolderWebhooks', { from: 'a@example.test', subject: SUBJECT });
    await wh().watcher!.pollAccount('soc');
    await wh().sender.runOnce();
    rx.respond = () => ({ status: 500, body: RESPONSE_CANARY });
    h.fake.addMessage('soc', 'CanaryFolderWebhooks', { from: 'a@example.test', subject: SUBJECT });
    await wh().watcher!.pollAccount('soc');
    await wh().sender.runOnce();
    expect(rx.requests.length).toBe(3);

    const logs = allLogText();
    for (const canary of [QUERY_TOKEN, PATH_CANARY, SECRET, RESPONSE_CANARY, SUBJECT, 'CanaryFolderWebhooks', '127.0.0.1:' + rx.port]) expect(logs).not.toContain(canary);
    expect(capturedLogs().some(l => l.ch === 'webhooks' && l.msg === 'webhook delivered')).toBe(true);

    const diag = await api().get('/diagnose');
    for (const canary of [QUERY_TOKEN, PATH_CANARY, SECRET, 'CanaryFolderWebhooks', `127.0.0.1:${rx.port}`]) expect(diag.text).not.toContain(canary);
    const deliveries = await api('read').get('/accounts/soc/webhook-deliveries');
    expect(deliveries.text).not.toContain(RESPONSE_CANARY);
    expect(deliveries.text).not.toContain(SUBJECT);

    // error replies carry fixed text only: neither the path token nor the query token comes back
    const errs = [
      await api().post('/accounts/soc/webhooks', { name: 'canary', url }), // duplicate name
      await api().post('/accounts/soc/webhooks', { name: 'x2', url: `${url}#frag` }),
      await api().post('/accounts/soc/webhooks', { name: 'x3', url: rx.url(`/${PATH_CANARY}`).replace('http://', 'http://user:pw@') }),
      await api('scopedAdmin').patch(`/accounts/soc/webhooks/${id}`, { url }),
      await api('read').post(`/accounts/soc/webhooks/${id}/test`),
    ];
    for (const e of errs) {
      expect(e.status).toBeGreaterThanOrEqual(400);
      for (const canary of [QUERY_TOKEN, PATH_CANARY]) expect(e.text).not.toContain(canary);
    }
    for (const canary of [QUERY_TOKEN, PATH_CANARY, SECRET]) expect(allLogText()).not.toContain(canary);
  });
});
