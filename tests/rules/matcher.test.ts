import { describe, expect, it } from '@jest/globals';
import { domainOf, evaluateCondition, evaluateRule, headersNeeded } from '../../src/rules/matcher.js';
import type { MatchInput } from '../../src/rules/matcher.js';
import type { Rule, RuleCondition } from '../../src/types.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');

function msg(over: Partial<MatchInput> = {}): MatchInput {
  return {
    id: 'm_x',
    ref: { folder: 'INBOX', uidvalidity: 1, uid: 10 },
    message_id: '<abc@mail.example.test>',
    subject: 'Invoice 42 overdue',
    from: [{ name: 'Billing Team', address: 'Billing@Pay.Example.COM' }],
    to: [{ name: '', address: 'soc@corp.test' }, { name: 'Ann', address: 'ann@other.test' }],
    cc: [],
    date: '2026-12-16T11:00:00Z',
    received_at: '2026-12-16T11:30:00Z',
    size: 5000,
    flags: [],
    seen: false,
    flagged: false,
    has_attachments: true,
    headers: { 'x-spam-flag': ['YES'], 'list-id': ['<news.list.test>'] },
    ...over,
  };
}

const c = (field: string, op: RuleCondition['op'], value: RuleCondition['value']): RuleCondition => ({ field, op, value });

describe('evaluateCondition', () => {
  const table: Array<[string, RuleCondition, MatchInput, boolean]> = [
    ['from contains address, case-insensitive', c('from', 'contains', 'billing@pay'), msg(), true],
    ['from contains display name', c('from', 'contains', 'billing team'), msg(), true],
    ['from equals address', c('from', 'equals', 'billing@pay.example.com'), msg(), true],
    ['from equals display name does NOT match', c('from', 'equals', 'Billing Team'), msg(), false],
    ['from starts_with', c('from', 'starts_with', 'BILL'), msg(), true],
    ['from ends_with', c('from', 'ends_with', '.com'), msg(), true],
    ['from starts_with on display name does not match', c('from', 'starts_with', 'Billing T'), msg(), false],
    ['from domain_is', c('from', 'domain_is', 'pay.example.com'), msg(), true],
    ['from domain_is with leading @', c('from', 'domain_is', '@PAY.example.com'), msg(), true],
    ['from domain_is parent domain is not equal', c('from', 'domain_is', 'example.com'), msg(), false],
    ['domain_is uses the LAST @', c('from', 'domain_is', 'evil.test'), msg({ from: [{ name: '', address: '"a@good.test"@evil.test' }] }), true],
    ['domain_is LAST @ (not the first)', c('from', 'domain_is', 'good.test'), msg({ from: [{ name: '', address: '"a@good.test"@evil.test' }] }), false],
    ['to tests every address', c('to', 'domain_is', 'other.test'), msg(), true],
    ['to contains display name of the second', c('to', 'contains', 'ann'), msg(), true],
    ['cc empty never matches', c('cc', 'contains', 'a'), msg(), false],
    ['subject contains', c('subject', 'contains', 'INVOICE'), msg(), true],
    ['subject equals', c('subject', 'equals', 'invoice 42 overdue'), msg(), true],
    ['subject starts_with miss', c('subject', 'starts_with', 'overdue'), msg(), false],
    ['subject with regex-looking value is literal', c('subject', 'contains', '.*'), msg(), false],
    ['subject literal dot', c('subject', 'contains', '(a+)+$'), msg({ subject: 'x (a+)+$ y' }), true],
    ['message_id equals', c('message_id', 'equals', '<ABC@mail.example.test>'), msg(), true],
    ['message_id null never matches', c('message_id', 'contains', 'a'), msg({ message_id: null }), false],
    ['header equals', c('header:X-Spam-Flag', 'equals', 'yes'), msg(), true],
    ['header lower-case field', c('header:list-id', 'contains', 'news.list'), msg(), true],
    ['header missing', c('header:x-other', 'contains', 'a'), msg(), false],
    ['headers absent', c('header:x-spam-flag', 'contains', 'yes'), msg({ headers: undefined }), false],
    ['size gt', c('size', 'gt', 4999), msg(), true],
    ['size gt equal is false', c('size', 'gt', 5000), msg(), false],
    ['size lt', c('size', 'lt', 6000), msg(), true],
    ['age_minutes gt (received_at)', c('age_minutes', 'gt', 29), msg(), true],
    ['age_minutes lt (received_at)', c('age_minutes', 'lt', 29), msg(), false],
    ['age_minutes falls back to date', c('age_minutes', 'gt', 59), msg({ received_at: null }), true],
    ['age_minutes with no time', c('age_minutes', 'gt', 0), msg({ received_at: null, date: null }), false],
    ['has_attachment true', c('has_attachment', 'is', true), msg(), true],
    ['has_attachment false', c('has_attachment', 'is', false), msg(), false],
    ['has_attachment null structure never matches (true)', c('has_attachment', 'is', true), msg({ has_attachments: null }), false],
    ['has_attachment null structure never matches (false)', c('has_attachment', 'is', false), msg({ has_attachments: null }), false],
    ['unknown field', c('body', 'contains', 'x'), msg(), false],
    ['wrong value type', c('subject', 'contains', 5), msg(), false],
    ['domain_is on subject is false', c('subject', 'domain_is', 'x'), msg(), false],
  ];
  it.each(table)('%s', (_name, cond, m, expected) => {
    expect(evaluateCondition(cond, m, NOW)).toBe(expected);
  });
});

describe('evaluateRule', () => {
  const rule = (mode: 'all' | 'any', conditions: RuleCondition[]): Pick<Rule, 'match' | 'actions'> => ({
    match: { mode, conditions },
    actions: [{ type: 'add_flags', flags: ['seen-by-rule'] }, { type: 'move', folder: 'Junk' }],
  });

  it('all: every condition must hold', () => {
    expect(evaluateRule(rule('all', [c('subject', 'contains', 'invoice'), c('size', 'gt', 1)]), msg(), NOW).matched).toBe(true);
    expect(evaluateRule(rule('all', [c('subject', 'contains', 'invoice'), c('size', 'gt', 99999)]), msg(), NOW)).toEqual({ matched: false, actions: [] });
  });

  it('any: one condition is enough', () => {
    const r = evaluateRule(rule('any', [c('subject', 'contains', 'nope'), c('size', 'gt', 1)]), msg(), NOW);
    expect(r.matched).toBe(true);
    expect(r.actions).toEqual([{ type: 'add_flags', flags: ['seen-by-rule'] }, { type: 'move', folder: 'Junk' }]);
  });

  it('cuts actions after a move (backstop)', () => {
    const r = evaluateRule({ match: { mode: 'all', conditions: [c('size', 'gt', 1)] }, actions: [{ type: 'move', folder: 'A' }, { type: 'mark_seen' }] }, msg(), NOW);
    expect(r.actions).toEqual([{ type: 'move', folder: 'A' }]);
  });

  it('empty condition list never matches', () => {
    expect(evaluateRule(rule('all', []), msg(), NOW).matched).toBe(false);
  });

  it('accepts a Date for now', () => {
    expect(evaluateRule(rule('all', [c('age_minutes', 'gt', 29)]), msg(), new Date(NOW)).matched).toBe(true);
  });
});

describe('helpers', () => {
  it('domainOf takes the part after the last @', () => {
    expect(domainOf('a@b@C.Test.')).toBe('c.test');
    expect(domainOf('nodomain')).toBeNull();
    expect(domainOf('trailing@')).toBeNull();
  });

  it('headersNeeded collects lower-case header names', () => {
    expect(headersNeeded([
      { match: { mode: 'all', conditions: [c('header:X-B', 'contains', 'x'), c('subject', 'contains', 'y')] } },
      { match: { mode: 'any', conditions: [c('header:x-a', 'contains', 'x'), c('header:x-b', 'equals', 'z')] } },
    ])).toEqual(['x-a', 'x-b']);
  });
});
