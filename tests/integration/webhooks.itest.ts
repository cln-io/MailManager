/**
 * Webhooks end to end on a real Dovecot (real store, real MailService, real imapflow backend) with a loopback
 * receiver: an arrival after the cursor is delivered once with a valid signature and the envelope read from the real
 * server; mail that was there before never fires; a message moved away by a rule before the send still fires with
 * envelope_unavailable; a recreated folder (new UIDVALIDITY) resets the cursor without firing for old mail.
 *
 * Nothing is started: each poll is an explicit pollAccount and each send an explicit runOnce.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { describeIt } from './env.js';
import { build } from './helpers/mail.js';
import { append, resetUser, uidValidity, withRaw } from './helpers/raw.js';
import { ADMIN, alice, startIt, type ItStack } from './helpers/stack.js';
import type { WebhookRuntime } from '../../src/types.js';
import { startReceiver, verifySignature, type Receiver } from '../helpers/webhook-receiver.js';

const SECRET = 'integration-webhook-secret-0123456789abcdef';
let s: ItStack | null = null;
let rx: Receiver;

const wh = (): WebhookRuntime => s!.deps.webhooks!;

async function deliver(folder: string, subject: string): Promise<{ uid: number; messageId: string }> {
  const b = build({ subject });
  const r = await withRaw(alice(), c => append(c, folder, b.raw));
  return { uid: r.uid, messageId: b.messageId };
}

async function boot(): Promise<void> {
  s = await startIt([{ id: 'acct-a', user: alice() }], {
    MAILMANAGER_WEBHOOKS_ENABLED: 'true',
    MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: rx.allowEntry,
    MAILMANAGER_WEBHOOK_SECRETS: JSON.stringify({ '*': SECRET }),
    MAILMANAGER_RULES_ENABLED: 'true',
  });
}

describeIt('webhooks end to end on a real server', () => {
  beforeAll(async () => { rx = await startReceiver(); });
  afterAll(async () => { await rx.close(); });
  beforeEach(async () => {
    rx.requests.length = 0;
    rx.respond = () => ({ status: 204 });
    await resetUser(alice());
    await withRaw(alice(), async c => { for (const f of ['Hooked', 'Quarantine']) await c.mailboxCreate(f); });
  });
  afterEach(async () => { await s?.close(); s = null; });

  it('an arrival is delivered once, signed, with the envelope from the server; old mail never fires', async () => {
    await boot();
    await deliver('Hooked', 'Already here before the webhook');
    const w = wh().store.create('acct-a', { name: 'it-hook', url: rx.url('/it'), folder: 'Hooked', payload: 'envelope' });
    expect(await wh().watcher!.pollAccount('acct-a')).toBe(0);
    const m = await deliver('Hooked', 'Webhook arrival 1');
    expect(await wh().watcher!.pollAccount('acct-a')).toBe(1);
    expect(await wh().watcher!.pollAccount('acct-a')).toBe(0);
    expect(await wh().sender.runOnce()).toBe(1);
    expect(rx.requests).toHaveLength(1);
    const req = rx.requests[0];
    expect(verifySignature(SECRET, req)).toBe(true);
    expect(req.json).toMatchObject({ event: 'message.arrived', account: 'acct-a', folder: 'Hooked', webhook: { id: w.id, name: 'it-hook' },
      message: { uid: m.uid }, envelope: { subject: 'Webhook arrival 1', message_id: m.messageId } });
    expect(wh().store.listDeliveries('acct-a', { limit: 5 }).deliveries.map(d => [d.uid, d.status])).toEqual([[m.uid, 'delivered']]);
    // the id in the payload opens the message on the real server
    const got = await s!.deps.mail.getMessage(ADMIN, 'acct-a', req.json.message.id, {});
    expect(got.subject).toBe('Webhook arrival 1');
  });

  it('a rule moves the message before the send: the webhook still fires, envelope_unavailable', async () => {
    await boot();
    wh().store.create('acct-a', { name: 'it-hook', url: rx.url('/it'), folder: 'Hooked', payload: 'envelope' });
    s!.deps.rules.create('acct-a', {
      name: 'quarantine all', folder: 'Hooked', enabled: true, mode: 'live',
      match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'Webhook' }] },
      actions: [{ type: 'move', folder: 'Quarantine' }],
    });
    const engine = s!.engine();
    await engine.pollAccount('acct-a');
    await wh().watcher!.pollAccount('acct-a');
    const m = await deliver('Hooked', 'Webhook then rule');
    expect(await wh().watcher!.pollAccount('acct-a')).toBe(1);
    expect(await engine.pollAccount('acct-a')).toBe(1); // moved away before the sender runs
    expect(await wh().sender.runOnce()).toBe(1);
    expect(rx.requests).toHaveLength(1);
    expect(rx.requests[0].json).toMatchObject({ message: { uid: m.uid }, envelope_unavailable: true });
    expect(rx.requests[0].json.envelope).toBeUndefined();
  });

  it('a recreated folder (new UIDVALIDITY) resets the cursor; only mail after that fires', async () => {
    await boot();
    wh().store.create('acct-a', { name: 'it-hook', url: rx.url('/it'), folder: 'Hooked' });
    await wh().watcher!.pollAccount('acct-a');
    const before = await withRaw(alice(), c => uidValidity(c, 'Hooked'));
    await withRaw(alice(), async c => { await c.mailboxDelete('Hooked'); await c.mailboxCreate('Hooked'); });
    await deliver('Hooked', 'In the recreated folder before the poll');
    const after = await withRaw(alice(), c => uidValidity(c, 'Hooked'));
    expect(after).not.toBe(before);
    expect(await wh().watcher!.pollAccount('acct-a')).toBe(0);
    const m = await deliver('Hooked', 'After the reset');
    expect(await wh().watcher!.pollAccount('acct-a')).toBe(1);
    await wh().sender.runOnce();
    expect(rx.requests.map(r => [r.json.message.uid, r.json.message.uidvalidity])).toEqual([[m.uid, after]]);
  });
});
