import { describe, expect, it } from '@jest/globals';
import { parseRuleCreate, parseRulePatch } from '../../src/rules/schema.js';
import { MailError } from '../../src/types.js';

const base = {
  name: 'Junk the spam',
  match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'viagra' }] },
  actions: [{ type: 'move', folder: 'Junk' }],
};

function refused(input: unknown): string {
  try {
    parseRuleCreate(input);
  } catch (e) {
    expect(e).toBeInstanceOf(MailError);
    expect((e as MailError).code).toBe('invalid_argument');
    return (e as MailError).message;
  }
  throw new Error('expected a refusal');
}

const withCond = (cond: unknown) => ({ ...base, match: { mode: 'all', conditions: [cond] } });

describe('rule schema', () => {
  it('accepts a minimal rule and leaves defaults to the store', () => {
    expect(parseRuleCreate(base)).toEqual(base);
  });

  it('lower-cases header names and canonicalises system flags', () => {
    const r = parseRuleCreate({
      ...base,
      match: { mode: 'any', conditions: [{ field: 'header:X-Spam-Flag', op: 'equals', value: 'YES' }] },
      actions: [{ type: 'add_flags', flags: ['\\seen', '$Junk', '\\SEEN'] }, { type: 'mark_seen' }],
    });
    expect(r.match.conditions[0].field).toBe('header:x-spam-flag');
    expect(r.actions[0]).toEqual({ type: 'add_flags', flags: ['\\Seen', '$Junk'] });
  });

  const bad: Array<[string, unknown]> = [
    ['empty condition list', { ...base, match: { mode: 'all', conditions: [] } }],
    ['21 conditions', { ...base, match: { mode: 'all', conditions: Array.from({ length: 21 }, () => base.match.conditions[0]) } }],
    ['11 actions', { ...base, actions: Array.from({ length: 11 }, () => ({ type: 'mark_seen' })) }],
    ['no actions', { ...base, actions: [] }],
    ['move not last', { ...base, actions: [{ type: 'move', folder: 'A' }, { type: 'mark_seen' }] }],
    ['unknown field', withCond({ field: 'body', op: 'contains', value: 'x' })],
    ['bad header name', withCond({ field: 'header:X Spam', op: 'contains', value: 'x' })],
    ['header name too long', withCond({ field: `header:${'a'.repeat(65)}`, op: 'contains', value: 'x' })],
    ['number op on text field', withCond({ field: 'subject', op: 'gt', value: 3 })],
    ['text op on number field', withCond({ field: 'size', op: 'contains', value: '3' })],
    ['domain_is on subject', withCond({ field: 'subject', op: 'domain_is', value: 'x.test' })],
    ['domain_is on header', withCond({ field: 'header:x-a', op: 'domain_is', value: 'x.test' })],
    ['is on text field', withCond({ field: 'subject', op: 'is', value: true })],
    ['has_attachment with text value', withCond({ field: 'has_attachment', op: 'is', value: 'yes' })],
    ['has_attachment with contains', withCond({ field: 'has_attachment', op: 'contains', value: 'x' })],
    ['number field with text value', withCond({ field: 'size', op: 'gt', value: '10' })],
    ['negative number', withCond({ field: 'size', op: 'gt', value: -1 })],
    ['value over 500 chars', withCond({ field: 'subject', op: 'contains', value: 'x'.repeat(501) })],
    ['empty text value', withCond({ field: 'subject', op: 'contains', value: '' })],
    ['regex op', withCond({ field: 'subject', op: 'matches', value: '.*' })],
    ['\\Deleted flag', { ...base, actions: [{ type: 'add_flags', flags: ['\\Deleted'] }] }],
    ['unknown system flag', { ...base, actions: [{ type: 'add_flags', flags: ['\\Recent'] }] }],
    ['bad keyword', { ...base, actions: [{ type: 'add_flags', flags: ['has space'] }] }],
    ['empty flag list', { ...base, actions: [{ type: 'remove_flags', flags: [] }] }],
    ['unknown action', { ...base, actions: [{ type: 'delete' }] }],
    ['extra key in action', { ...base, actions: [{ type: 'mark_seen', folder: 'x' }] }],
    ['unknown top-level key', { ...base, secret: 1 }],
    ['empty name', { ...base, name: '  ' }],
    ['priority not integer', { ...base, priority: 1.5 }],
    ['bad mode', { ...base, mode: 'yolo' }],
    ['not an object', 'rule'],
  ];
  it.each(bad)('refuses %s', (_name, input) => {
    const message = refused(input);
    expect(typeof message).toBe('string');
  });

  it('never echoes caller input in the message', () => {
    expect(refused({ ...base, 'evil<script>': 1 })).not.toContain('evil');
    expect(refused(withCond({ field: 'leak-me', op: 'contains', value: 'x' }))).not.toContain('leak-me');
    expect(refused(withCond({ field: 'subject', op: 'contains', value: 'z'.repeat(501) }))).not.toContain('zzz');
  });

  it('accepts 20 conditions, 10 actions and a 500-char value', () => {
    expect(() => parseRuleCreate({
      ...base,
      match: { mode: 'any', conditions: Array.from({ length: 20 }, () => ({ field: 'subject', op: 'contains', value: 'x'.repeat(500) })) },
      actions: [...Array.from({ length: 9 }, () => ({ type: 'mark_seen' })), { type: 'move', folder: 'A' }],
    })).not.toThrow();
  });

  it('patch: partial, but not empty', () => {
    expect(parseRulePatch({ enabled: false })).toEqual({ enabled: false });
    expect(() => parseRulePatch({})).toThrow(MailError);
    expect(() => parseRulePatch({ actions: [{ type: 'move', folder: 'A' }, { type: 'mark_seen' }] })).toThrow(MailError);
  });
});
