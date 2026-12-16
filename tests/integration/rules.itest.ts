/**
 * The rule engine end to end on a real Dovecot (real store, real MailService, real imapflow backend): new mail
 * after the cursor is matched and moved (live) or recorded (dry run), mail that was there before is never
 * touched, header:<name> conditions, writes off, the cursor survives an engine restart, and the documented
 * partial apply resuming after the last completed action (the former Known gap; docs/SCOPE.md §7).
 *
 * The engine is never start()ed: each poll is an explicit pollAccount, so nothing races the assertions.
 */
import { afterEach, beforeEach, expect, it } from '@jest/globals';
import { describeIt } from './env.js';
import { build } from './helpers/mail.js';
import { append, flagsOf, folderMessages, resetUser, withRaw } from './helpers/raw.js';
import { alice, startIt, type ItStack } from './helpers/stack.js';
import { createRuleEngine } from '../../src/rules/engine.js';
import { MailError, type MailService, type RuleCreate } from '../../src/types.js';

let s: ItStack | null = null;

const phishRule = (over: Partial<RuleCreate> = {}): RuleCreate => ({
  name: 'quarantine invoices',
  folder: 'Inbox2',
  enabled: true,
  mode: 'live',
  match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }] },
  actions: [{ type: 'move', folder: 'Quarantine' }],
  ...over,
});

async function deliver(subject: string, headers?: Record<string, string>): Promise<{ uid: number; messageId: string }> {
  const b = build({ subject, ...(headers ? { headers } : {}) });
  const r = await withRaw(alice(), c => append(c, 'Inbox2', b.raw));
  return { uid: r.uid, messageId: b.messageId };
}

async function ids(folder: string): Promise<Array<string | null>> {
  return (await withRaw(alice(), c => folderMessages(c, folder))).map(m => m.messageId);
}

describeIt('rule engine end to end on a real server', () => {
  beforeEach(async () => {
    await resetUser(alice());
    await withRaw(alice(), async c => { for (const f of ['Inbox2', 'Quarantine', 'Copies']) await c.mailboxCreate(f); });
  });
  afterEach(async () => { await s?.close(); s = null; });

  it('live: a new matching message is moved; a non-matching one and mail that was already there are untouched', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    const old = await deliver('Old invoice from last week');
    const rule = s.deps.rules.create('acct-a', phishRule());
    const engine = s.engine();
    expect(await engine.pollAccount('acct-a')).toBe(0); // first poll: cursor at UIDNEXT - 1, nothing acted on
    const hit = await deliver('Your invoice 7781');
    const miss = await deliver('Lunch on Friday');
    expect(await engine.pollAccount('acct-a')).toBe(1);
    expect(await ids('Quarantine')).toEqual([hit.messageId]);
    expect(await ids('Inbox2')).toEqual([old.messageId, miss.messageId]);
    const runs = s.deps.rules.listRuns('acct-a', { limit: 10 }).runs;
    expect(runs.map(r => [r.rule_id, r.uid, r.outcome, r.code])).toEqual([[rule.id, hit.uid, 'applied', null]]);
    expect(runs[0].actions).toEqual([{ type: 'move', folder: 'Quarantine' }]);
    // A further poll finds nothing new.
    expect(await engine.pollAccount('acct-a')).toBe(0);
    expect(s.deps.rules.listRuns('acct-a', { limit: 10 }).runs).toHaveLength(1);
  });

  it('consecutive polls on one kept-alive connection see mail delivered between them (bug fixed)', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    s.deps.rules.create('acct-a', phishRule({ actions: [{ type: 'copy', folder: 'Copies' }] }));
    const engine = s.engine();
    await engine.pollAccount('acct-a');
    const one = await deliver('Invoice one');
    expect(await engine.pollAccount('acct-a')).toBe(1); // leaves Inbox2 open on the connection (listSince)
    const two = await deliver('Invoice two');
    // Before the fix folderStatus answered the stale UIDNEXT of the open folder: 0 here, and forever after.
    expect(await engine.pollAccount('acct-a')).toBe(1);
    const three = await deliver('Invoice three');
    expect(await engine.pollAccount('acct-a')).toBe(1);
    expect(await ids('Copies')).toEqual([one.messageId, two.messageId, three.messageId]);
    expect(s.opened()).toBe(1);
  });

  it('dry run: the match is recorded, the server is not changed', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    s.deps.rules.create('acct-a', phishRule({ mode: 'dry_run' }));
    const engine = s.engine();
    await engine.pollAccount('acct-a');
    const hit = await deliver('Invoice reminder');
    expect(await engine.pollAccount('acct-a')).toBe(1);
    expect(await ids('Quarantine')).toEqual([]);
    expect(await ids('Inbox2')).toEqual([hit.messageId]);
    expect(await withRaw(alice(), c => flagsOf(c, 'Inbox2', hit.uid))).toEqual([]);
    expect(s.deps.rules.listRuns('acct-a', { limit: 10 }).runs.map(r => r.outcome)).toEqual(['dry_run']);
  });

  it('header:<name> conditions read the real header; actions copy and flag (keyword)', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    s.deps.rules.create('acct-a', phishRule({
      name: 'scored by the gateway',
      match: { mode: 'all', conditions: [{ field: 'header:x-gateway-verdict', op: 'equals', value: 'phish' }] },
      actions: [{ type: 'copy', folder: 'Copies' }, { type: 'add_flags', flags: ['$Phishing'] }],
    }));
    const engine = s.engine();
    await engine.pollAccount('acct-a');
    const hit = await deliver('Looks normal', { 'X-Gateway-Verdict': 'phish' });
    const miss = await deliver('Looks normal too', { 'X-Gateway-Verdict': 'clean' });
    expect(await engine.pollAccount('acct-a')).toBe(1);
    expect(await ids('Copies')).toEqual([hit.messageId]);
    expect(await withRaw(alice(), c => flagsOf(c, 'Inbox2', hit.uid))).toEqual(['$Phishing']);
    expect(await withRaw(alice(), c => flagsOf(c, 'Inbox2', miss.uid))).toEqual([]);
  });

  it('writes off: a live rule records skipped_writes_off and changes nothing; the cursor still advances', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }], { MAILMANAGER_WRITES_ENABLED: 'false' });
    s.deps.rules.create('acct-a', phishRule());
    const engine = s.engine();
    await engine.pollAccount('acct-a');
    const hit = await deliver('Invoice 1');
    await engine.pollAccount('acct-a');
    expect(await ids('Inbox2')).toEqual([hit.messageId]);
    expect(await ids('Quarantine')).toEqual([]);
    expect(s.deps.rules.listRuns('acct-a', { limit: 10 }).runs.map(r => [r.outcome, r.code])).toEqual([['skipped_writes_off', 'writes_disabled']]);
    expect(s.deps.rules.getCursor('acct-a', 'Inbox2')!.last_uid).toBe(hit.uid);
  });

  it('the cursor survives an engine restart: earlier mail is not handled again, new mail is', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    s.deps.rules.create('acct-a', phishRule({ actions: [{ type: 'copy', folder: 'Copies' }] }));
    const first = s.engine();
    await first.pollAccount('acct-a');
    const one = await deliver('Invoice one');
    await first.pollAccount('acct-a');
    await first.stop();
    const cursor = s.deps.rules.getCursor('acct-a', 'Inbox2');
    expect(cursor!.last_uid).toBe(one.uid);

    const second = s.engine(); // a new engine over the same database, as after a service restart
    const two = await deliver('Invoice two');
    expect(await second.pollAccount('acct-a')).toBe(1);
    expect(await ids('Copies')).toEqual([one.messageId, two.messageId]);
    expect(s.deps.rules.listRuns('acct-a', { limit: 10 }).runs.map(r => r.uid)).toEqual([two.uid, one.uid]);
    await second.stop();
  });

  it('a folder recreated under the rule (new UIDVALIDITY) resets the cursor: the new folder\'s old mail is not acted on', async () => {
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    s.deps.rules.create('acct-a', phishRule());
    const engine = s.engine();
    await engine.pollAccount('acct-a');
    await withRaw(alice(), async c => { await c.mailboxDelete('Inbox2'); await c.mailboxCreate('Inbox2'); });
    const pre = await deliver('Invoice in the recreated folder');
    expect(await engine.pollAccount('acct-a')).toBe(0);
    const post = await deliver('Invoice after the reset');
    expect(await engine.pollAccount('acct-a')).toBe(1);
    expect(await ids('Quarantine')).toEqual([post.messageId]);
    expect(await ids('Inbox2')).toEqual([pre.messageId]);
  });

  it('partial apply: copy done, then a retryable failure → the next poll resumes after the copy (ONE copy)', async () => {
    // Was the KNOWN GAP (the rule re-ran from its first action and copied twice); closed by rule_applied
    // (docs/SCOPE.md §7). The retryable failure of the second action is injected in front of the real MailService
    // (the copy really happens on Dovecot).
    s = await startIt([{ id: 'acct-a', user: alice() }]);
    s.deps.rules.create('acct-a', phishRule({ actions: [{ type: 'copy', folder: 'Copies' }, { type: 'move', folder: 'Quarantine' }] }));
    const real = s.deps.mail;
    let failMoves = 1;
    const mail: Pick<MailService, 'folderStatus' | 'listSince' | 'listMessages' | 'move' | 'copy' | 'setFlags'> = {
      folderStatus: (...a) => real.folderStatus(...a),
      listSince: (...a) => real.listSince(...a),
      listMessages: (...a) => real.listMessages(...a),
      copy: (...a) => real.copy(...a),
      setFlags: (...a) => real.setFlags(...a),
      move: (...a) => {
        if (failMoves-- > 0) return Promise.reject(new MailError('mailbox_unavailable', 'Injected: connection lost.'));
        return real.move(...a);
      },
    };
    const engine = createRuleEngine({ config: s.config, accounts: s.deps.accounts, rules: s.deps.rules, mail });
    await engine.pollAccount('acct-a');
    const hit = await deliver('Invoice with a twist');
    await engine.pollAccount('acct-a'); // copy ok, move fails retryably: poll stops, cursor held
    expect(s.deps.rules.getCursor('acct-a', 'Inbox2')!.last_uid).toBe(hit.uid - 1);
    await engine.pollAccount('acct-a'); // resumes after the completed copy
    expect(await ids('Quarantine')).toEqual([hit.messageId]);
    expect(await ids('Copies')).toEqual([hit.messageId]); // one copy
    const runs = s.deps.rules.listRuns('acct-a', { limit: 10 }).runs;
    // the applied run lists the actions of the pass that finished the rule (the move); the failed one the copy
    expect(runs.map(r => [r.outcome, r.code, r.actions.map(a => a.type)])).toEqual([['applied', null, ['move']], ['failed', 'mailbox_unavailable', ['copy']]]);
  });
});
