import { beforeEach, describe, expect, it } from '@jest/globals';
import { openDb } from '../../src/db.js';
import { createRuleStore } from '../../src/rules/store.js';
import { MailError, type Db, type RuleCreate, type RuleStore } from '../../src/types.js';
import { capturedLogs, clearLogs } from '../helpers/logs.js';
import { insertAccount } from './helpers.js';

const input: RuleCreate = {
  name: 'spam',
  match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'spam' }] },
  actions: [{ type: 'add_flags', flags: ['$Junk'] }, { type: 'move', folder: 'Junk' }],
};

describe('rule store', () => {
  let db: Db;
  let store: RuleStore;
  beforeEach(() => {
    db = openDb(':memory:');
    insertAccount(db, 'soc');
    insertAccount(db, 'other');
    store = createRuleStore(db);
    clearLogs();
  });

  it('create applies defaults and round-trips', () => {
    const r = store.create('soc', input);
    expect(r).toMatchObject({ account_id: 'soc', name: 'spam', enabled: true, priority: 100, folder: 'INBOX', stop: false, mode: 'dry_run' });
    expect(r.match).toEqual(input.match);
    expect(r.actions).toEqual(input.actions);
    expect(store.get('soc', r.id)).toEqual(r);
    expect(store.get('other', r.id)).toBeNull();
  });

  it('create validates and refuses an unknown account', () => {
    expect(() => store.create('soc', { ...input, actions: [] })).toThrow(MailError);
    try { store.create('nope', input); throw new Error('no'); } catch (e) { expect((e as MailError).code).toBe('account_not_found'); }
  });

  it('refuses a save that pushes one folder\'s enabled rules over 30 distinct header fields', () => {
    const headerRule = (from: number, n: number, over: Partial<RuleCreate> = {}): RuleCreate => ({
      ...input, ...over,
      match: { mode: 'any', conditions: Array.from({ length: n }, (_, i) => ({ field: `header:X-H${from + i}`, op: 'equals' as const, value: 'y' })) },
    });
    store.create('soc', headerRule(0, 20));
    const second = store.create('soc', headerRule(10, 20)); // H10..H29: 30 distinct in total: allowed
    expect(second.id).toBeGreaterThan(0);
    const code = (f: () => unknown): string => { try { f(); return 'ok'; } catch (e) { return `${(e as MailError).code}: ${(e as MailError).message}`; } };
    expect(code(() => store.create('soc', headerRule(30, 1)))).toBe('invalid_argument: The enabled rules of one folder may read at most 30 distinct header:<name> fields.');
    // another folder, a disabled rule, or another account: not counted together
    expect(code(() => store.create('soc', headerRule(30, 1, { folder: 'Other' })))).toBe('ok');
    const disabled = store.create('soc', headerRule(40, 5, { enabled: false }));
    expect(code(() => store.create('other', headerRule(50, 20)))).toBe('ok');
    // enabling / re-pointing / re-matching that would cross the cap is refused, and nothing changed
    expect(code(() => store.update('soc', disabled.id, { enabled: true }))).toMatch(/^invalid_argument/);
    expect(store.get('soc', disabled.id)?.enabled).toBe(false);
    expect(code(() => store.update('soc', second.id, { match: headerRule(60, 20).match }))).toMatch(/^invalid_argument/);
    expect(code(() => store.update('soc', second.id, { name: 'renamed' }))).toBe('ok');
  });

  it('list orders by priority, then id', () => {
    const a = store.create('soc', { ...input, name: 'a', priority: 50 });
    const b = store.create('soc', { ...input, name: 'b', priority: 10 });
    const c = store.create('soc', { ...input, name: 'c', priority: 50 });
    expect(store.list('soc').map(r => r.id)).toEqual([b.id, a.id, c.id]);
  });

  it('update merges and validates; missing rule = rule_not_found', () => {
    const r = store.create('soc', input);
    const u = store.update('soc', r.id, { mode: 'live', priority: 5 });
    expect(u).toMatchObject({ mode: 'live', priority: 5, name: 'spam' });
    expect(() => store.update('soc', r.id, { name: '' })).toThrow(MailError);
    try { store.update('soc', 999, { mode: 'live' }); throw new Error('no'); } catch (e) { expect((e as MailError).code).toBe('rule_not_found'); }
    try { store.update('other', r.id, { mode: 'live' }); throw new Error('no'); } catch (e) { expect((e as MailError).code).toBe('rule_not_found'); }
  });

  it('remove returns a boolean', () => {
    const r = store.create('soc', input);
    expect(store.remove('other', r.id)).toBe(false);
    expect(store.remove('soc', r.id)).toBe(true);
    expect(store.remove('soc', r.id)).toBe(false);
  });

  it('accountsWithEnabledRules', () => {
    store.create('soc', input);
    store.create('other', { ...input, enabled: false });
    expect(store.accountsWithEnabledRules()).toEqual(['soc']);
  });

  it('a corrupt row is skipped with one log line, never thrown', () => {
    const good = store.create('soc', input);
    const bad = store.create('soc', { ...input, name: 'bad' });
    db.prepare('UPDATE rules SET actions = ? WHERE id = ?').run('{"zz-marker":"a list"', bad.id);
    expect(store.list('soc').map(r => r.id)).toEqual([good.id]);
    expect(store.get('soc', bad.id)).toBeNull();
    const lines = capturedLogs().filter(l => l.ch === 'rules' && l.rule === bad.id);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(lines)).not.toContain('zz-marker');
    // repaired by a patch that supplies both JSON fields
    expect(store.update('soc', bad.id, { match: input.match, actions: input.actions }).id).toBe(bad.id);
  });

  it('a stored value that breaks a rule is refused on read', () => {
    const r = store.create('soc', input);
    db.prepare('UPDATE rules SET actions = ? WHERE id = ?').run(JSON.stringify([{ type: 'add_flags', flags: ['\\Deleted'] }]), r.id);
    expect(store.get('soc', r.id)).toBeNull();
  });

  it('cursors upsert per (account, folder)', () => {
    expect(store.getCursor('soc', 'INBOX')).toBeNull();
    store.setCursor('soc', 'INBOX', 7, 100);
    store.setCursor('soc', 'INBOX', 8, 5);
    store.setCursor('soc', 'Other', 1, 1);
    expect(store.getCursor('soc', 'INBOX')).toEqual({ uidvalidity: 8, last_uid: 5 });
    expect(store.getCursor('other', 'INBOX')).toBeNull();
  });

  it('runs: subject clipped, keyset by id descending, rule filter, corrupt row skipped', () => {
    const r1 = store.create('soc', input);
    const r2 = store.create('soc', input);
    for (let i = 1; i <= 5; i++) {
      store.recordRun({ rule_id: i % 2 ? r1.id : r2.id, account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: i, message_id: null, subject: 'x'.repeat(300), outcome: 'dry_run', actions: input.actions, code: null });
    }
    const all = store.listRuns('soc', { limit: 10 }).runs;
    expect(all.map(r => r.uid)).toEqual([5, 4, 3, 2, 1]);
    expect(all[0].subject).toHaveLength(200);
    const page1 = store.listRuns('soc', { limit: 2 }).runs;
    const page2 = store.listRuns('soc', { limit: 2, before_id: page1[1].id }).runs;
    expect(page2.map(r => r.uid)).toEqual([3, 2]);
    expect(store.listRuns('soc', { limit: 10, rule_id: r2.id }).runs.map(r => r.uid)).toEqual([4, 2]);
    expect(store.listRuns('other', { limit: 10 }).runs).toEqual([]);
    db.prepare("UPDATE rule_runs SET outcome = 'exploded' WHERE uid = 3").run();
    expect(store.listRuns('soc', { limit: 10 }).runs.map(r => r.uid)).toEqual([5, 4, 2, 1]);
    // paging past the corrupt row: the cursor is the last row READ, so the walk does not end early
    const walk: number[] = [];
    let before: number | undefined;
    for (let i = 0; i < 10; i++) {
      const page = store.listRuns('soc', { limit: 3, ...(before !== undefined ? { before_id: before } : {}) });
      walk.push(...page.runs.map(r => r.uid));
      if (page.next_before_id === null) break;
      before = page.next_before_id;
    }
    expect(walk).toEqual([5, 4, 2, 1]);
    const first = store.listRuns('soc', { limit: 3 });
    expect(first.runs).toHaveLength(2);
    expect(first.next_before_id).not.toBeNull();
    expect(store.listRuns('soc', { limit: 10 }).next_before_id).toBeNull();
  });

  it('records a failed run with its code', () => {
    const r = store.create('soc', input);
    store.recordRun({ rule_id: r.id, account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: 1, message_id: '<a@b>', subject: 's', outcome: 'failed', actions: [], code: 'folder_not_found' });
    expect(store.listRuns('soc', { limit: 1 }).runs[0]).toMatchObject({ outcome: 'failed', code: 'folder_not_found', actions: [], message_id: '<a@b>' });
  });
});
