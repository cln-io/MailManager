/**
 * Pure rule evaluation (docs/SCOPE.md §7): envelope + headers + size + structure, never a body.
 *
 * Text comparisons are case-insensitive plain string operations (no regular expression is ever built from a
 * rule value, so a sender cannot trigger ReDoS). Address fields test every address; `contains` also tests the
 * display name; `domain_is` compares the part after the LAST `@` of each address.
 */
import type { Address, MessageSummary, Rule, RuleAction, RuleCondition } from '../types.js';
import { fieldKind, headerNameOf } from './schema.js';

/** What the matcher reads: an envelope, plus the requested headers (lower-case name → values) when known. */
export type MatchInput = MessageSummary & { headers?: Record<string, string[]> };

export interface MatchResult {
  matched: boolean;
  /** The rule's actions when matched (cut after a `move`), else []. */
  actions: RuleAction[];
}

function fold(s: string): string {
  return s.normalize('NFC').toLowerCase();
}

function textTest(op: RuleCondition['op'], haystack: string, needle: string): boolean {
  const h = fold(haystack);
  const n = fold(needle);
  switch (op) {
    case 'contains': return h.includes(n);
    case 'equals': return h === n;
    case 'starts_with': return h.startsWith(n);
    case 'ends_with': return h.endsWith(n);
    default: return false;
  }
}

/** The part after the LAST `@` (lower-case, a trailing dot dropped), or null when there is none. */
export function domainOf(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at === -1 || at === address.length - 1) return null;
  let d = fold(address.slice(at + 1).trim());
  while (d.endsWith('.')) d = d.slice(0, -1);
  return d.length ? d : null;
}

function normaliseDomainValue(value: string): string {
  let v = fold(value.trim());
  if (v.startsWith('@')) v = v.slice(1);
  while (v.endsWith('.')) v = v.slice(0, -1);
  return v;
}

function addressesOf(msg: MatchInput, field: string): Address[] {
  if (field === 'from') return msg.from ?? [];
  if (field === 'to') return msg.to ?? [];
  if (field === 'cc') return msg.cc ?? [];
  return [];
}

function ageMinutes(msg: MatchInput, nowMs: number): number | null {
  const iso = msg.received_at ?? msg.date;
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (nowMs - t) / 60_000;
}

function numberTest(op: RuleCondition['op'], actual: number | null, expected: unknown): boolean {
  if (actual === null || typeof expected !== 'number' || !Number.isFinite(actual)) return false;
  if (op === 'gt') return actual > expected;
  if (op === 'lt') return actual < expected;
  return false;
}

/** One condition against one message. An unknown field, a missing value or a value of the wrong type = false. */
export function evaluateCondition(c: RuleCondition, msg: MatchInput, nowMs: number): boolean {
  const kind = fieldKind(c.field);
  switch (kind) {
    case 'address': {
      if (typeof c.value !== 'string') return false;
      const list = addressesOf(msg, c.field);
      if (c.op === 'domain_is') {
        const want = normaliseDomainValue(c.value);
        return want.length > 0 && list.some(a => domainOf(a.address ?? '') === want);
      }
      const needle = c.value;
      return list.some(a => textTest(c.op, a.address ?? '', needle) || (c.op === 'contains' && textTest('contains', a.name ?? '', needle)));
    }
    case 'text': {
      if (typeof c.value !== 'string' || c.op === 'domain_is') return false;
      const actual = c.field === 'subject' ? msg.subject : msg.message_id;
      if (actual === null || actual === undefined) return false;
      return textTest(c.op, actual, c.value);
    }
    case 'header': {
      if (typeof c.value !== 'string' || c.op === 'domain_is') return false;
      const name = headerNameOf(c.field);
      const values = name && msg.headers ? msg.headers[name] ?? findHeader(msg.headers, name) : undefined;
      if (!values || values.length === 0) return false;
      const needle = c.value;
      return values.some(v => typeof v === 'string' && textTest(c.op, v, needle));
    }
    case 'number': {
      const actual = c.field === 'size' ? (typeof msg.size === 'number' ? msg.size : null) : ageMinutes(msg, nowMs);
      return numberTest(c.op, actual, c.value);
    }
    case 'boolean': {
      if (c.op !== 'is' || typeof c.value !== 'boolean') return false;
      if (msg.has_attachments === null || msg.has_attachments === undefined) return false;
      return msg.has_attachments === c.value;
    }
    default:
      return false;
  }
}

/** Header maps are expected lower-case; tolerate a backend that kept the original case. */
function findHeader(headers: Record<string, string[]>, lowerName: string): string[] | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lowerName) return v;
  return undefined;
}

/** Actions up to and including the first `move` (the schema already puts a move last; this is the backstop). */
export function effectiveActions(actions: RuleAction[]): RuleAction[] {
  const i = actions.findIndex(a => a.type === 'move');
  return i === -1 ? [...actions] : actions.slice(0, i + 1);
}

/**
 * Evaluates `rule` against `message`. `now` is epoch ms or a Date (for age_minutes). Pure: no I/O, no clock read.
 * The rule's `enabled` / `mode` are not looked at here (the engine and the test route decide what to do).
 */
export function evaluateRule(rule: Pick<Rule, 'match' | 'actions'>, message: MatchInput, now: number | Date): MatchResult {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const conds = rule.match.conditions;
  if (conds.length === 0) return { matched: false, actions: [] };
  const matched = rule.match.mode === 'any'
    ? conds.some(c => evaluateCondition(c, message, nowMs))
    : conds.every(c => evaluateCondition(c, message, nowMs));
  return matched ? { matched, actions: effectiveActions(rule.actions) } : { matched: false, actions: [] };
}

/** Lower-case header names the given rules read (for listSince). */
export function headersNeeded(rules: Array<Pick<Rule, 'match'>>): string[] {
  const set = new Set<string>();
  for (const r of rules) for (const c of r.match.conditions) {
    const h = headerNameOf(c.field);
    if (h) set.add(h);
  }
  return [...set].sort();
}
