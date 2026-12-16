/**
 * Rule engine tests on a small in-test MailService double (implements the types.ts interface methods the
 * engine uses), so these tests do not depend on src/mail/.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { openDb } from '../../src/db.js';
import { createRuleEngine } from '../../src/rules/engine.js';
import { createRuleStore } from '../../src/rules/store.js';
import {
  MailError, RULES_PRINCIPAL_SUB, type Account, type CallOptions, type Db, type ErrorCode, type MailService,
  type MessagePage, type MessageQuery, type MessageSummary, type Principal, type RuleCreate, type RuleEngine, type RuleStore, type WriteResult,
} from '../../src/types.js';
import { allLogText, capturedLogs, clearLogs } from '../helpers/logs.js';
import { insertAccount } from './helpers.js';

type Listed = MessageSummary & { headers: Record<string, string[]> };
interface Folder { uidvalidity: number; uidnext: number; messages: Map<number, Listed> }
interface Call { method: string; accountId: string; args: unknown[]; principal: Principal; via: string | undefined }

class MailDouble implements Pick<MailService, 'folderStatus' | 'listSince' | 'listMessages' | 'move' | 'copy' | 'setFlags'> {
  folders = new Map<string, Folder>();
  calls: Call[] = [];
  writesOff: ErrorCode | null = null;
  failures: Array<{ method: string; uid?: number; code: ErrorCode }> = [];
  /** Failures thrown AFTER the write was done (the server did it, the reply was lost). */
  failuresAfter: Array<{ method: string; uid?: number; code: ErrorCode }> = [];
  delayMs = 0;

  folder(path: string): Folder {
    let f = this.folders.get(path);
    if (!f) { f = { uidvalidity: 1, uidnext: 1, messages: new Map() }; this.folders.set(path, f); }
    return f;
  }

  add(path: string, over: Partial<Listed> = {}): Listed {
    const f = this.folder(path);
    const uid = f.uidnext++;
    const m: Listed = {
      id: `m_${path}_${f.uidvalidity}_${uid}`,
      ref: { folder: path, uidvalidity: f.uidvalidity, uid },
      message_id: `<${uid}@sender.test>`,
      subject: `message ${uid}`,
      from: [{ name: 'Sender', address: 'someone@sender.test' }],
      to: [{ name: '', address: 'soc@corp.test' }],
      cc: [],
      date: new Date().toISOString(),
      received_at: new Date().toISOString(),
      size: 1000,
      flags: [],
      seen: false,
      flagged: false,
      has_attachments: false,
      headers: {},
      ...over,
    };
    f.messages.set(uid, m);
    return m;
  }

  bumpUidValidity(path: string): void {
    const f = this.folder(path);
    f.uidvalidity++;
    const old = [...f.messages.values()];
    f.messages.clear();
    for (const m of old) f.messages.set(m.ref.uid, { ...m, ref: { ...m.ref, uidvalidity: f.uidvalidity }, id: `m_${path}_${f.uidvalidity}_${m.ref.uid}` });
  }

  private async enter(method: string, p: Principal, accountId: string, args: unknown[], o?: CallOptions, uid?: number): Promise<void> {
    this.calls.push({ method, accountId, args, principal: p, via: o?.via });
    if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs));
    const i = this.failures.findIndex(f => f.method === method && (f.uid === undefined || f.uid === uid));
    if (i !== -1) {
      const [f] = this.failures.splice(i, 1);
      throw new MailError(f.code, 'test failure');
    }
  }

  private locate(messageId: string): { f: Folder; m: Listed } {
    for (const f of this.folders.values()) for (const m of f.messages.values()) if (m.id === messageId) return { f, m };
    throw new MailError('message_not_found', 'message not found');
  }

  private async write(method: string, p: Principal, accountId: string, messageId: string, args: unknown[], o?: CallOptions): Promise<{ f: Folder; m: Listed }> {
    const uid = Number(messageId.split('_').pop());
    await this.enter(method, p, accountId, [messageId, ...args], o, uid);
    if (this.writesOff) throw new MailError(this.writesOff, 'writes are off');
    return this.locate(messageId);
  }

  async folderStatus(p: Principal, accountId: string, folder: string, o?: CallOptions) {
    await this.enter('folderStatus', p, accountId, [folder], o);
    const f = this.folder(folder);
    return { uidvalidity: f.uidvalidity, uidnext: f.uidnext, messages: f.messages.size };
  }

  async listSince(p: Principal, accountId: string, folder: string, afterUid: number, limit: number, headers: string[], o?: CallOptions) {
    await this.enter('listSince', p, accountId, [folder, afterUid, limit, headers], o);
    const f = this.folder(folder);
    return [...f.messages.values()].filter(m => m.ref.uid > afterUid).sort((a, b) => a.ref.uid - b.ref.uid).slice(0, limit)
      .map(m => ({ ...m, headers: Object.fromEntries(Object.entries(m.headers).filter(([k]) => headers.includes(k))) }));
  }

  async listMessages(p: Principal, accountId: string, query: MessageQuery, o?: CallOptions): Promise<MessagePage> {
    await this.enter('listMessages', p, accountId, [query], o);
    const f = this.folder(query.folder);
    const msgs = [...f.messages.values()].filter(m => !query.message_id || m.message_id === query.message_id).sort((a, b) => b.ref.uid - a.ref.uid).slice(0, query.limit);
    return { folder: query.folder, uidvalidity: f.uidvalidity, messages: msgs, next_before_uid: null };
  }

  async move(p: Principal, accountId: string, messageId: string, destination: string, expect?: string, o?: CallOptions): Promise<WriteResult> {
    const { f, m } = await this.write('move', p, accountId, messageId, [destination, expect], o);
    f.messages.delete(m.ref.uid);
    this.add(destination, { ...m });
    return { ok: true, new_id: null };
  }

  async copy(p: Principal, accountId: string, messageId: string, destination: string, expect?: string, o?: CallOptions): Promise<WriteResult> {
    const { m } = await this.write('copy', p, accountId, messageId, [destination, expect], o);
    this.add(destination, { ...m });
    const i = this.failuresAfter.findIndex(f => f.method === 'copy' && (f.uid === undefined || f.uid === m.ref.uid));
    if (i !== -1) {
      const [f] = this.failuresAfter.splice(i, 1);
      throw new MailError(f.code, 'test failure after the write');
    }
    return { ok: true, new_id: null };
  }

  async setFlags(p: Principal, accountId: string, messageId: string, add: string[], remove: string[], expect?: string, o?: CallOptions): Promise<WriteResult> {
    const { m } = await this.write('setFlags', p, accountId, messageId, [add, remove, expect], o);
    m.flags = [...new Set([...m.flags, ...add])].filter(x => !remove.includes(x));
    return { ok: true, new_id: null };
  }

  writes(): Call[] {
    return this.calls.filter(c => ['move', 'copy', 'setFlags'].includes(c.method));
  }
}

function account(id: string, over: Partial<Account> = {}): Account {
  return {
    id, name: id, host: 'imap.example.test', port: 993, tls: 'implicit', tls_verify: true, username: 'u', auth_type: 'password',
    enabled: true, allow_writes: true, poll_interval_sec: 60, created_at: '', updated_at: '', last_ok_at: null, last_error: null,
    last_error_at: null, ...over,
  };
}

const spamRule: RuleCreate = {
  name: 'spam to junk',
  mode: 'live',
  match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'spam' }] },
  actions: [{ type: 'add_flags', flags: ['$Junk'] }, { type: 'move', folder: 'Junk' }],
};

describe('rule engine', () => {
  let db: Db;
  let store: RuleStore;
  let mail: MailDouble;
  let accounts: Map<string, Account>;
  let engine: RuleEngine;

  const make = (opts: { maxPerPoll?: number; tickMs?: number } = {}): RuleEngine => createRuleEngine({
    config: { rules: { enabled: true, minPollSec: 30, maxPerPoll: opts.maxPerPoll ?? 200 } },
    accounts: { get: id => accounts.get(id) ?? null, list: () => [...accounts.values()] },
    rules: store,
    mail,
    tickMs: opts.tickMs,
  });

  beforeEach(() => {
    db = openDb(':memory:');
    insertAccount(db, 'soc');
    store = createRuleStore(db);
    mail = new MailDouble();
    accounts = new Map([['soc', account('soc')]]);
    engine = make();
    clearLogs();
  });

  afterEach(async () => { await engine.stop(); });

  it('first poll only creates the cursor: existing mail is never acted on', async () => {
    store.create('soc', spamRule);
    mail.add('INBOX', { subject: 'old spam' });
    mail.add('INBOX', { subject: 'old spam 2' });
    expect(await engine.pollAccount('soc')).toBe(0);
    expect(store.getCursor('soc', 'INBOX')).toEqual({ uidvalidity: 1, last_uid: 2 });
    expect(mail.calls.filter(c => c.method === 'listSince')).toHaveLength(0);
    expect(mail.writes()).toHaveLength(0);
    expect(await engine.pollAccount('soc')).toBe(0);
    expect(mail.writes()).toHaveLength(0);
    expect(store.listRuns('soc', { limit: 10 }).runs).toEqual([]);
  });

  it('a new message is matched, flagged and moved through MailService as the rules principal', async () => {
    const rule = store.create('soc', spamRule);
    await engine.pollAccount('soc');
    const ham = mail.add('INBOX', { subject: 'hello' });
    const spam = mail.add('INBOX', { subject: 'Buy SPAM now' });
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(mail.folder('INBOX').messages.has(spam.ref.uid)).toBe(false);
    expect(mail.folder('INBOX').messages.has(ham.ref.uid)).toBe(true);
    expect([...mail.folder('Junk').messages.values()].map(m => m.subject)).toEqual(['Buy SPAM now']);
    const writes = mail.writes();
    expect(writes.map(w => w.method)).toEqual(['setFlags', 'move']);
    for (const w of writes) {
      expect(w.via).toBe('rules');
      expect(w.principal).toMatchObject({ kind: 'api_key', name: 'rules', sub: RULES_PRINCIPAL_SUB, role: 'write', accounts: null });
    }
    expect(writes[1].args).toEqual([spam.id, 'Junk', spam.message_id]);
    const runs = store.listRuns('soc', { limit: 10 }).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ rule_id: rule.id, uid: spam.ref.uid, outcome: 'applied', code: null, actions: spamRule.actions });
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(spam.ref.uid);
    expect(allLogText()).not.toContain('SPAM');
    expect(allLogText()).not.toContain('sender.test');
    expect(allLogText()).not.toContain('Junk');
  });

  it('dry run records what it would do and calls no write', async () => {
    store.create('soc', { ...spamRule, mode: 'dry_run' });
    await engine.pollAccount('soc');
    const spam = mail.add('INBOX', { subject: 'spam', });
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(mail.writes()).toHaveLength(0);
    expect(mail.folder('INBOX').messages.has(spam.ref.uid)).toBe(true);
    expect(store.listRuns('soc', { limit: 10 }).runs[0]).toMatchObject({ outcome: 'dry_run', actions: spamRule.actions });
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(spam.ref.uid);
  });

  it.each(['writes_disabled', 'account_writes_disabled'] as const)('%s → skipped_writes_off, cursor still advances', async code => {
    store.create('soc', spamRule);
    await engine.pollAccount('soc');
    mail.writesOff = code;
    const spam = mail.add('INBOX', { subject: 'spam' });
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(store.listRuns('soc', { limit: 10 }).runs[0]).toMatchObject({ outcome: 'skipped_writes_off', code, actions: spamRule.actions });
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(spam.ref.uid);
    expect(engine.state().accounts.soc.last_code).toBeNull();
  });

  it('a retryable failure stops the poll and holds the cursor at the last fully handled message', async () => {
    store.create('soc', spamRule);
    await engine.pollAccount('soc');
    const a = mail.add('INBOX', { subject: 'spam a' });
    const b = mail.add('INBOX', { subject: 'spam b' });
    const c = mail.add('INBOX', { subject: 'spam c' });
    mail.failures.push({ method: 'move', uid: b.ref.uid, code: 'mailbox_unavailable' });
    expect(await engine.pollAccount('soc')).toBe(2);
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(a.ref.uid);
    const runs = store.listRuns('soc', { limit: 10 }).runs;
    expect(runs.map(r => [r.uid, r.outcome, r.code])).toEqual([[b.ref.uid, 'failed', 'mailbox_unavailable'], [a.ref.uid, 'applied', null]]);
    // the failed run lists the actions completed before the failure
    expect(runs[0].actions).toEqual([{ type: 'add_flags', flags: ['$Junk'] }]);
    expect(engine.state().accounts.soc.last_code).toBe('mailbox_unavailable');
    expect(mail.folder('INBOX').messages.has(c.ref.uid)).toBe(true);
    // next poll retries b and handles c
    expect(await engine.pollAccount('soc')).toBe(2);
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(c.ref.uid);
    expect(mail.folder('INBOX').messages.size).toBe(0);
    expect(engine.state().accounts.soc.last_code).toBeNull();
  });

  it('after a retryable failure the next poll does not re-apply an earlier rule (no second copy)', async () => {
    const copy = store.create('soc', { ...spamRule, name: 'copy', priority: 1, actions: [{ type: 'copy', folder: 'Archive' }] });
    const seen = store.create('soc', { ...spamRule, name: 'seen', priority: 2, actions: [{ type: 'mark_seen' }] });
    await engine.pollAccount('soc');
    const m = mail.add('INBOX', { subject: 'spam' });
    mail.failures.push({ method: 'setFlags', uid: m.ref.uid, code: 'timeout' });
    await engine.pollAccount('soc');
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(0);
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(mail.folder('Archive').messages.size).toBe(1);
    expect(mail.writes().filter(w => w.method === 'copy')).toHaveLength(1);
    const runs = store.listRuns('soc', { limit: 10 }).runs.map(r => [r.rule_id, r.outcome, r.uidvalidity, r.uid]);
    expect(runs).toEqual([[seen.id, 'applied', 1, m.ref.uid], [seen.id, 'failed', 1, m.ref.uid], [copy.id, 'applied', 1, m.ref.uid]]);
    // the markers went when the cursor passed the message
    expect(store.getProgress(copy.id, 'soc', 'INBOX', 1, m.ref.uid)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM rule_applied').get()).toEqual({ n: 0 });
  });

  describe('progress markers (rule_applied, never pruned)', () => {
    const applied = (): Array<{ rule_id: number; uid: number; actions_done: number }> =>
      db.prepare('SELECT rule_id, uid, actions_done FROM rule_applied ORDER BY rule_id, uid').all().map(r => ({ ...(r as { rule_id: number; uid: number; actions_done: number }) }));
    const copyThenMove: RuleCreate = { ...spamRule, name: 'copy+move', actions: [{ type: 'copy', folder: 'Archive' }, { type: 'move', folder: 'Junk' }] };

    it('empty after a clean poll; holds exactly the pairs in progress after a poll that stopped on a retryable failure', async () => {
      const r1 = store.create('soc', { ...spamRule, name: 'flag', priority: 1, actions: [{ type: 'add_flags', flags: ['$A'] }] });
      const r2 = store.create('soc', { ...copyThenMove, priority: 2 });
      await engine.pollAccount('soc');
      const a = mail.add('INBOX', { subject: 'spam a' });
      await engine.pollAccount('soc');
      expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(a.ref.uid);
      expect(applied()).toEqual([]);
      const b = mail.add('INBOX', { subject: 'spam b' });
      mail.add('INBOX', { subject: 'spam c' });
      mail.failures.push({ method: 'move', uid: b.ref.uid, code: 'timeout' });
      await engine.pollAccount('soc');
      expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(a.ref.uid);
      // r1 fully applied (1 of 1), r2 part-way (copy done, move not); nothing for c (never reached)
      expect(applied()).toEqual([{ rule_id: r1.id, uid: b.ref.uid, actions_done: 1 }, { rule_id: r2.id, uid: b.ref.uid, actions_done: 1 }]);
      await engine.pollAccount('soc');
      expect(applied()).toEqual([]);
    });

    it('a rule that fails after its copy resumes after it on the retry: one copy, the move runs', async () => {
      const rule = store.create('soc', copyThenMove);
      await engine.pollAccount('soc');
      const m = mail.add('INBOX', { subject: 'spam' });
      mail.failures.push({ method: 'move', uid: m.ref.uid, code: 'mailbox_unavailable' });
      await engine.pollAccount('soc');
      expect(store.getProgress(rule.id, 'soc', 'INBOX', 1, m.ref.uid)).toBe(1);
      await engine.pollAccount('soc');
      expect(mail.writes().filter(w => w.method === 'copy')).toHaveLength(1);
      expect(mail.folder('Archive').messages.size).toBe(1);
      expect(mail.folder('Junk').messages.size).toBe(1);
      expect(mail.folder('INBOX').messages.size).toBe(0);
      const runs = store.listRuns('soc', { limit: 10 }).runs.map(r => [r.outcome, r.actions.map(a => a.type)]);
      expect(runs).toEqual([['applied', ['move']], ['failed', ['copy']]]);
      expect(capturedLogs().some(l => l.msg === 'rule resumed after its last completed action' && l.from_action === 1)).toBe(true);
    });

    it('a copy done on the server whose reply was lost (retryable) is not made again: the Message-ID is found in the destination', async () => {
      store.create('soc', { ...spamRule, actions: [{ type: 'copy', folder: 'Archive' }, { type: 'mark_seen' }] });
      await engine.pollAccount('soc');
      const m = mail.add('INBOX', { subject: 'spam' });
      mail.failuresAfter.push({ method: 'copy', uid: m.ref.uid, code: 'timeout' });
      await engine.pollAccount('soc');
      expect(mail.folder('Archive').messages.size).toBe(1);
      await engine.pollAccount('soc');
      expect(mail.folder('Archive').messages.size).toBe(1);
      expect(mail.writes().filter(w => w.method === 'copy')).toHaveLength(1);
      expect(mail.calls.filter(c => c.method === 'listMessages').map(c => c.args[0])).toEqual([{ folder: 'Archive', limit: 1, message_id: m.message_id }]);
      expect(mail.folder('INBOX').messages.get(m.ref.uid)?.flags).toEqual(['\\Seen']);
    });

    it('crash window, with a Message-ID: the process died after the copy returned, before the marker moved — the restart does not copy again', async () => {
      const rule = store.create('soc', { ...spamRule, actions: [{ type: 'copy', folder: 'Archive' }] });
      await engine.pollAccount('soc');
      const m = mail.add('INBOX', { subject: 'spam' });
      // the state such a crash leaves: marker written before the first action (0 done), the copy in the destination
      store.setProgress(rule.id, 'soc', 'INBOX', 1, m.ref.uid, 0);
      mail.add('Archive', { ...m });
      await make().pollAccount('soc');
      expect(mail.folder('Archive').messages.size).toBe(1);
      expect(mail.writes().filter(w => w.method === 'copy')).toHaveLength(0);
    });

    it('crash window, CURRENT BEHAVIOUR without a Message-ID: the copy is repeated once (at-least-once per action, docs/SCOPE.md §7)', async () => {
      const rule = store.create('soc', { ...spamRule, actions: [{ type: 'copy', folder: 'Archive' }] });
      await engine.pollAccount('soc');
      const m = mail.add('INBOX', { subject: 'spam', message_id: null });
      store.setProgress(rule.id, 'soc', 'INBOX', 1, m.ref.uid, 0);
      mail.add('Archive', { ...m });
      await make().pollAccount('soc');
      expect(mail.folder('Archive').messages.size).toBe(2); // nothing to look the copy up by
    });

    it('a change of the rule\'s actions (or folder) deletes its markers: the message is evaluated from action 0', async () => {
      const rule = store.create('soc', copyThenMove);
      const other = store.create('soc', { ...spamRule, name: 'other', priority: 200, actions: [{ type: 'mark_seen' }] });
      await engine.pollAccount('soc');
      const m = mail.add('INBOX', { subject: 'spam' });
      mail.failures.push({ method: 'move', uid: m.ref.uid, code: 'timeout' });
      await engine.pollAccount('soc');
      store.setProgress(other.id, 'soc', 'INBOX', 1, m.ref.uid, 1);
      store.update('soc', rule.id, { name: 'renamed', priority: 5 });
      expect(store.getProgress(rule.id, 'soc', 'INBOX', 1, m.ref.uid)).toBe(1); // not an action change
      store.update('soc', rule.id, { actions: [{ type: 'add_flags', flags: ['$B'] }, { type: 'move', folder: 'Junk' }] });
      expect(store.getProgress(rule.id, 'soc', 'INBOX', 1, m.ref.uid)).toBeNull();
      expect(store.getProgress(other.id, 'soc', 'INBOX', 1, m.ref.uid)).toBe(1); // another rule's marker stays
      await engine.pollAccount('soc');
      expect(mail.writes().filter(w => w.method === 'setFlags').map(w => w.args[1])).toEqual([['$B']]);
      expect(mail.folder('Junk').messages.size).toBe(1);
    });

    it('markers go with the rule, the account, and a UIDVALIDITY reset', async () => {
      const rule = store.create('soc', copyThenMove);
      store.setCursor('soc', 'INBOX', 1, 10);
      store.setProgress(rule.id, 'soc', 'INBOX', 1, 11, 1);
      store.setProgress(rule.id, 'soc', 'INBOX', 1, 12, 1);
      store.setCursor('soc', 'INBOX', 1, 11);
      expect(applied().map(r => r.uid)).toEqual([12]);
      store.setCursor('soc', 'INBOX', 2, 5); // renumbered folder: all of it goes
      expect(applied()).toEqual([]);
      store.setProgress(rule.id, 'soc', 'INBOX', 2, 6, 1);
      expect(store.remove('soc', rule.id)).toBe(true);
      expect(applied()).toEqual([]);
      const again = store.create('soc', copyThenMove);
      store.setProgress(again.id, 'soc', 'INBOX', 2, 6, 1);
      db.prepare(`DELETE FROM accounts WHERE id = 'soc'`).run();
      expect(applied()).toEqual([]);
    });

    it('the skip never reads rule_runs: pruning the log does not repeat an applied rule', async () => {
      const copy = store.create('soc', { ...spamRule, name: 'copy', priority: 1, actions: [{ type: 'copy', folder: 'Archive' }] });
      store.create('soc', { ...spamRule, name: 'seen', priority: 2, actions: [{ type: 'mark_seen' }] });
      await engine.pollAccount('soc');
      const m = mail.add('INBOX', { subject: 'spam' });
      mail.failures.push({ method: 'setFlags', uid: m.ref.uid, code: 'timeout' });
      await engine.pollAccount('soc');
      db.exec('DELETE FROM rule_runs'); // the cap / retention ran in between
      expect(store.getProgress(copy.id, 'soc', 'INBOX', 1, m.ref.uid)).toBe(1);
      await engine.pollAccount('soc');
      expect(mail.writes().filter(w => w.method === 'copy')).toHaveLength(1);
    });
  });

  it('a non-retryable failure is recorded and the cursor advances', async () => {
    store.create('soc', { ...spamRule, actions: [{ type: 'move', folder: 'Missing' }] });
    await engine.pollAccount('soc');
    const a = mail.add('INBOX', { subject: 'spam a' });
    const b = mail.add('INBOX', { subject: 'spam b' });
    mail.failures.push({ method: 'move', uid: a.ref.uid, code: 'folder_not_found' });
    expect(await engine.pollAccount('soc')).toBe(2);
    expect(store.listRuns('soc', { limit: 10 }).runs.map(r => [r.uid, r.outcome, r.code])).toEqual([[b.ref.uid, 'applied', null], [a.ref.uid, 'failed', 'folder_not_found']]);
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(b.ref.uid);
  });

  it('a retryable folderStatus failure records the code and changes nothing', async () => {
    store.create('soc', spamRule);
    mail.failures.push({ method: 'folderStatus', code: 'timeout' });
    expect(await engine.pollAccount('soc')).toBe(0);
    expect(store.getCursor('soc', 'INBOX')).toBeNull();
    expect(engine.state().accounts.soc.last_code).toBe('timeout');
    expect(engine.state().accounts.soc.last_poll_at).not.toBeNull();
  });

  it('a changed UIDVALIDITY resets the cursor to UIDNEXT - 1 with one warn and acts on nothing old', async () => {
    store.create('soc', spamRule);
    await engine.pollAccount('soc');
    mail.add('INBOX', { subject: 'spam 1' });
    mail.bumpUidValidity('INBOX');
    clearLogs();
    expect(await engine.pollAccount('soc')).toBe(0);
    expect(store.getCursor('soc', 'INBOX')).toEqual({ uidvalidity: 2, last_uid: 1 });
    expect(mail.writes()).toHaveLength(0);
    expect(capturedLogs().filter(l => l.ch === 'rules' && l.level === 'warn')).toHaveLength(1);
    const spam = mail.add('INBOX', { subject: 'spam 2' });
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(store.listRuns('soc', { limit: 1 }).runs[0]).toMatchObject({ uid: spam.ref.uid, outcome: 'applied' });
  });

  it('stop ends further rules for the message', async () => {
    const first = store.create('soc', { ...spamRule, name: 'first', priority: 1, stop: true, actions: [{ type: 'add_flags', flags: ['one'] }] });
    store.create('soc', { ...spamRule, name: 'second', priority: 2, actions: [{ type: 'add_flags', flags: ['two'] }] });
    await engine.pollAccount('soc');
    const m = mail.add('INBOX', { subject: 'spam' });
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(store.listRuns('soc', { limit: 10 }).runs.map(r => r.rule_id)).toEqual([first.id]);
    expect(mail.folder('INBOX').messages.get(m.ref.uid)?.flags).toEqual(['one']);
  });

  it('rules run in (priority, id) order and a move ends later rules', async () => {
    const late = store.create('soc', { ...spamRule, name: 'late', priority: 20, actions: [{ type: 'add_flags', flags: ['late'] }] });
    const early = store.create('soc', { ...spamRule, name: 'early', priority: 10, actions: [{ type: 'add_flags', flags: ['early'] }] });
    const sameLater = store.create('soc', { ...spamRule, name: 'same-priority-later-id', priority: 20, actions: [{ type: 'move', folder: 'Done' }] });
    const never = store.create('soc', { ...spamRule, name: 'after move', priority: 30, actions: [{ type: 'add_flags', flags: ['never'] }] });
    await engine.pollAccount('soc');
    mail.add('INBOX', { subject: 'spam' });
    expect(await engine.pollAccount('soc')).toBe(3);
    const order = store.listRuns('soc', { limit: 10 }).runs.map(r => r.rule_id).reverse();
    expect(order).toEqual([early.id, late.id, sameLater.id]);
    expect(order).not.toContain(never.id);
    expect([...mail.folder('Done').messages.values()][0].flags).toEqual(['early', 'late']);
  });

  it('a dry-run move does not hide the message from later rules', async () => {
    store.create('soc', { ...spamRule, name: 'dry', priority: 1, mode: 'dry_run' });
    const live = store.create('soc', { ...spamRule, name: 'live', priority: 2, actions: [{ type: 'mark_seen' }] });
    await engine.pollAccount('soc');
    mail.add('INBOX', { subject: 'spam' });
    expect(await engine.pollAccount('soc')).toBe(2);
    expect(store.listRuns('soc', { limit: 1 }).runs[0]).toMatchObject({ rule_id: live.id, outcome: 'applied' });
  });

  it('requests exactly the headers the rules use; disabled rules are ignored', async () => {
    store.create('soc', { ...spamRule, match: { mode: 'all', conditions: [{ field: 'header:X-Spam-Flag', op: 'equals', value: 'yes' }] } });
    store.create('soc', { ...spamRule, enabled: false, match: { mode: 'all', conditions: [{ field: 'header:X-Other', op: 'equals', value: 'yes' }] } });
    await engine.pollAccount('soc');
    mail.add('INBOX', { subject: 'no subject match needed', headers: { 'x-spam-flag': ['YES'], 'x-other': ['yes'] } });
    expect(await engine.pollAccount('soc')).toBe(1);
    const ls = mail.calls.find(c => c.method === 'listSince');
    expect(ls?.args).toEqual(['INBOX', 0, 200, ['x-spam-flag']]);
  });

  it('over the header cap (rows written around the store): header rules are skipped with one warn, the cursor moves', async () => {
    const plain = store.create('soc', { ...spamRule, mode: 'dry_run' });
    const conds = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ field: `header:x-h${from + i}`, op: 'equals' as const, value: 'y' }));
    store.create('soc', { ...spamRule, mode: 'dry_run', match: { mode: 'any', conditions: conds(0, 20) } });
    const headerRule = store.create('soc', { ...spamRule, mode: 'dry_run', match: { mode: 'any', conditions: conds(20, 1) } });
    // 20 + 11 = 31 distinct headers: only possible by writing the row directly
    db.prepare('UPDATE rules SET match = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', conditions: conds(20, 11) }), headerRule.id);
    await engine.pollAccount('soc');
    mail.add('INBOX', { subject: 'spam', headers: { 'x-h1': ['y'] } });
    expect(await engine.pollAccount('soc')).toBe(1);
    mail.add('INBOX', { subject: 'spam 2' });
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(2);
    expect(mail.calls.filter(c => c.method === 'listSince').map(c => (c.args as unknown[])[3])).toEqual([[], []]);
    expect(store.listRuns('soc', { limit: 10 }).runs.map(r => r.rule_id)).toEqual([plain.id, plain.id]);
    expect(capturedLogs().filter(l => l.msg.startsWith('rules of a folder read too many headers'))).toHaveLength(1);
  });

  it('reads at most maxPerPoll messages per poll and continues next time', async () => {
    engine = make({ maxPerPoll: 2 });
    store.create('soc', { ...spamRule, mode: 'dry_run' });
    await engine.pollAccount('soc');
    for (let i = 0; i < 5; i++) mail.add('INBOX', { subject: 'spam' });
    expect(await engine.pollAccount('soc')).toBe(2);
    expect(store.getCursor('soc', 'INBOX')?.last_uid).toBe(2);
    expect(await engine.pollAccount('soc')).toBe(2);
    expect(await engine.pollAccount('soc')).toBe(1);
    expect(await engine.pollAccount('soc')).toBe(0);
  });

  it('each source folder has its own cursor', async () => {
    store.create('soc', { ...spamRule, mode: 'dry_run' });
    store.create('soc', { ...spamRule, mode: 'dry_run', folder: 'Shared' });
    mail.add('Shared', { subject: 'old spam' });
    await engine.pollAccount('soc');
    expect(store.getCursor('soc', 'INBOX')).toEqual({ uidvalidity: 1, last_uid: 0 });
    expect(store.getCursor('soc', 'Shared')).toEqual({ uidvalidity: 1, last_uid: 1 });
    mail.add('Shared', { subject: 'new spam' });
    expect(await engine.pollAccount('soc')).toBe(1);
  });

  it('one poll at a time per account', async () => {
    store.create('soc', spamRule);
    mail.delayMs = 20;
    const [a, b] = await Promise.all([engine.pollAccount('soc'), engine.pollAccount('soc')]);
    expect([a, b]).toEqual([0, 0]);
    expect(mail.calls.filter(c => c.method === 'folderStatus')).toHaveLength(1);
  });

  it('a disabled or missing account is not polled', async () => {
    store.create('soc', spamRule);
    accounts.set('soc', account('soc', { enabled: false }));
    expect(await engine.pollAccount('soc')).toBe(0);
    expect(await engine.pollAccount('ghost')).toBe(0);
    expect(mail.calls).toHaveLength(0);
  });

  it('start/stop: idempotent, polls only eligible accounts, re-reads the set every tick, stop awaits the poll', async () => {
    insertAccount(db, 'off');
    insertAccount(db, 'norules');
    accounts.set('off', account('off', { enabled: false }));
    accounts.set('norules', account('norules'));
    store.create('soc', spamRule);
    store.create('off', spamRule);
    engine = make({ tickMs: 10 });
    mail.delayMs = 5;
    engine.start();
    engine.start();
    await new Promise(r => setTimeout(r, 60));
    const polled = () => [...new Set(mail.calls.filter(c => c.method === 'folderStatus').map(c => c.accountId))];
    expect(polled()).toEqual(['soc']);
    // interval = max(60 s, 30 s): no second poll within the test window
    expect(mail.calls.filter(c => c.method === 'folderStatus')).toHaveLength(1);
    expect(engine.state().running).toBe(true);
    // a rule added later is picked up without a restart
    store.create('norules', spamRule);
    await new Promise(r => setTimeout(r, 60));
    expect(polled().sort()).toEqual(['norules', 'soc']);
    await engine.stop();
    await engine.stop();
    expect(engine.state().running).toBe(false);
    const n = mail.calls.length;
    await new Promise(r => setTimeout(r, 40));
    expect(mail.calls.length).toBe(n);
  });
});
