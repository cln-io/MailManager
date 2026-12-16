/**
 * The ONE validator of rules (docs/SCOPE.md §7): REST bodies (src/rules/routes.ts) and the store's JSON
 * read-back (src/rules/store.ts) both go through these schemas, so a row that would be refused on the way in is
 * also refused on the way out.
 *
 * Every refusal message here is FIXED text (it may be returned to callers and logged); `ruleIssueMessage` turns
 * a zod error into one of those texts without ever echoing caller input (unknown keys, values).
 */
import { z } from 'zod';
import { MAX_HEADER_NAMES } from '../mail/validate.js';
import { MailError, RULE_NUMBER_OPS, RULE_TEXT_OPS, type RuleAction, type RuleCondition, type RuleCreate, type RuleMatch, type RulePatch } from '../types.js';

export const MAX_CONDITIONS = 20;
export const MAX_ACTIONS = 10;
export const MAX_VALUE_CHARS = 500;
export const MAX_NAME_CHARS = 200;
export const MAX_FOLDER_CHARS = 500;
export const MAX_FLAGS_PER_ACTION = 20;
export const MIN_PRIORITY = 0;
export const MAX_PRIORITY = 1_000_000;
/**
 * The enabled rules of one account + folder may read at most this many distinct `header:<name>` fields: the
 * engine fetches them in ONE listSince call, which refuses more (MailService, src/mail/validate.ts).
 */
export const MAX_HEADER_FIELDS_PER_FOLDER = MAX_HEADER_NAMES;
export const HEADER_CAP_MESSAGE = `The enabled rules of one folder may read at most ${MAX_HEADER_FIELDS_PER_FOLDER} distinct header:<name> fields.`;

export const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
export const KEYWORD_RE = /^[A-Za-z0-9$_.-]{1,64}$/;
/** System flags a rule may set or clear (canonical spelling). \Deleted is refused: there is no delete in v1. */
export const SYSTEM_FLAGS = ['\\Seen', '\\Flagged', '\\Answered', '\\Draft'] as const;

export const ADDRESS_FIELDS = ['from', 'to', 'cc'] as const;
export const PLAIN_TEXT_FIELDS = ['subject', 'message_id'] as const;
export const NUMBER_FIELDS = ['size', 'age_minutes'] as const;
export const HEADER_PREFIX = 'header:';

export type FieldKind = 'address' | 'text' | 'header' | 'number' | 'boolean';

/** The kind of a condition field, or null when the field is not one of SCOPE §7. */
export function fieldKind(field: string): FieldKind | null {
  if ((ADDRESS_FIELDS as readonly string[]).includes(field)) return 'address';
  if ((PLAIN_TEXT_FIELDS as readonly string[]).includes(field)) return 'text';
  if ((NUMBER_FIELDS as readonly string[]).includes(field)) return 'number';
  if (field === 'has_attachment') return 'boolean';
  if (field.startsWith(HEADER_PREFIX) && HEADER_NAME_RE.test(field.slice(HEADER_PREFIX.length))) return 'header';
  return null;
}

/** Lower-case header name of a `header:<name>` field, or null. */
export function headerNameOf(field: string): string | null {
  return fieldKind(field) === 'header' ? field.slice(HEADER_PREFIX.length).toLowerCase() : null;
}

const ALL_OPS = [...RULE_TEXT_OPS, ...RULE_NUMBER_OPS, 'is'] as const;
const TEXT_OPS_NO_DOMAIN = RULE_TEXT_OPS.filter(op => op !== 'domain_is');

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const conditionSchema = z.strictObject({
  field: z.string({ error: 'condition field must be text' }).max(80, { error: 'condition field is not known' }),
  op: z.enum(ALL_OPS, { error: 'condition op is not known' }),
  value: z.union([z.string(), z.number(), z.boolean()], { error: 'condition value must be text, a number or a boolean' }),
}).superRefine((c, ctx) => {
  const kind = fieldKind(c.field);
  if (kind === null) {
    ctx.addIssue({ code: 'custom', path: ['field'], message: c.field.startsWith(HEADER_PREFIX) ? 'header name must match ^[A-Za-z0-9-]{1,64}$' : 'condition field is not known' });
    return;
  }
  const opFits = kind === 'address' ? (RULE_TEXT_OPS as readonly string[]).includes(c.op)
    : kind === 'text' || kind === 'header' ? (TEXT_OPS_NO_DOMAIN as readonly string[]).includes(c.op)
      : kind === 'number' ? (RULE_NUMBER_OPS as readonly string[]).includes(c.op)
        : c.op === 'is';
  if (!opFits) {
    ctx.addIssue({ code: 'custom', path: ['op'], message: 'condition op does not fit its field' });
    return;
  }
  if (kind === 'number') {
    if (typeof c.value !== 'number' || !Number.isFinite(c.value) || c.value < 0) ctx.addIssue({ code: 'custom', path: ['value'], message: 'condition value must be a number >= 0 for this field' });
  } else if (kind === 'boolean') {
    if (typeof c.value !== 'boolean') ctx.addIssue({ code: 'custom', path: ['value'], message: 'condition value must be a boolean for has_attachment' });
  } else if (typeof c.value !== 'string') {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'condition value must be text for this field' });
  } else if (c.value.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'condition value must not be empty' });
  } else if (c.value.length > MAX_VALUE_CHARS) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'condition value is longer than 500 characters' });
  }
}).transform((c): RuleCondition => {
  const kind = fieldKind(c.field);
  // header names are case-insensitive: store them lower-case so read-back is stable.
  const field = kind === 'header' ? `${HEADER_PREFIX}${c.field.slice(HEADER_PREFIX.length).toLowerCase()}` : c.field;
  return { field, op: c.op, value: c.value };
});

export const matchSchema = z.strictObject({
  mode: z.enum(['all', 'any'], { error: 'match mode must be all or any' }),
  conditions: z.array(conditionSchema, { error: 'match conditions must be a list' })
    .min(1, { error: 'a rule needs at least one condition' })
    .max(MAX_CONDITIONS, { error: 'a rule has at most 20 conditions' }),
}).transform((m): RuleMatch => m);

/** One flag: a system flag (case-insensitive, stored canonical) or a keyword. \Deleted and others are refused. */
export const flagSchema = z.string({ error: 'flag must be text' }).transform((f, ctx) => {
  if (f.startsWith('\\')) {
    const canon = SYSTEM_FLAGS.find(s => s.toLowerCase() === f.toLowerCase());
    if (!canon) {
      ctx.addIssue({ code: 'custom', message: 'flag is not allowed (system flags: \\Seen \\Flagged \\Answered \\Draft)' });
      return z.NEVER;
    }
    return canon;
  }
  if (!KEYWORD_RE.test(f)) {
    ctx.addIssue({ code: 'custom', message: 'flag keyword must match ^[A-Za-z0-9$_.-]{1,64}$' });
    return z.NEVER;
  }
  return f;
});

const flagsSchema = z.array(flagSchema, { error: 'flags must be a list' })
  .min(1, { error: 'a flag action needs at least one flag' })
  .max(MAX_FLAGS_PER_ACTION, { error: 'a flag action has at most 20 flags' })
  .transform(list => [...new Set(list)]);

const folderSchema = z.string({ error: 'folder must be text' })
  .min(1, { error: 'folder must not be empty' })
  .max(MAX_FOLDER_CHARS, { error: 'folder is longer than 500 characters' })
  .refine(f => !CONTROL_RE.test(f), { error: 'folder must not contain control characters' });

export const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('move'), folder: folderSchema }),
  z.strictObject({ type: z.literal('copy'), folder: folderSchema }),
  z.strictObject({ type: z.literal('add_flags'), flags: flagsSchema }),
  z.strictObject({ type: z.literal('remove_flags'), flags: flagsSchema }),
  z.strictObject({ type: z.literal('mark_seen') }),
], { error: 'action type must be move, copy, add_flags, remove_flags or mark_seen' });

export const actionsSchema = z.array(actionSchema, { error: 'actions must be a list' })
  .min(1, { error: 'a rule needs at least one action' })
  .max(MAX_ACTIONS, { error: 'a rule has at most 10 actions' })
  .superRefine((list, ctx) => {
    const i = list.findIndex(a => a.type === 'move');
    if (i !== -1 && i !== list.length - 1) ctx.addIssue({ code: 'custom', path: [i], message: 'a move must be the last action' });
  })
  .transform((list): RuleAction[] => list as RuleAction[]);

/** Actions as stored in rule_runs (may be empty: a failed run before its first action). */
export const runActionsSchema = z.array(actionSchema).max(MAX_ACTIONS).transform((list): RuleAction[] => list as RuleAction[]);

const nameSchema = z.string({ error: 'name must be text' }).trim()
  .min(1, { error: 'name must not be empty' })
  .max(MAX_NAME_CHARS, { error: 'name is longer than 200 characters' })
  .refine(n => !CONTROL_RE.test(n), { error: 'name must not contain control characters' });

const prioritySchema = z.number({ error: 'priority must be a number' }).int({ error: 'priority must be an integer' })
  .min(MIN_PRIORITY, { error: 'priority must be between 0 and 1000000' })
  .max(MAX_PRIORITY, { error: 'priority must be between 0 and 1000000' });

const ruleFields = {
  name: nameSchema,
  match: matchSchema,
  actions: actionsSchema,
  enabled: z.boolean({ error: 'enabled must be a boolean' }),
  priority: prioritySchema,
  folder: folderSchema,
  stop: z.boolean({ error: 'stop must be a boolean' }),
  mode: z.enum(['dry_run', 'live'], { error: 'mode must be dry_run or live' }),
};

export const ruleCreateSchema = z.strictObject({
  name: ruleFields.name,
  match: ruleFields.match,
  actions: ruleFields.actions,
  enabled: ruleFields.enabled.optional(),
  priority: ruleFields.priority.optional(),
  folder: ruleFields.folder.optional(),
  stop: ruleFields.stop.optional(),
  mode: ruleFields.mode.optional(),
}, { error: 'rule must be a JSON object' }).transform((r): RuleCreate => stripUndefined(r) as RuleCreate);

export const rulePatchSchema = z.strictObject({
  name: ruleFields.name.optional(),
  match: ruleFields.match.optional(),
  actions: ruleFields.actions.optional(),
  enabled: ruleFields.enabled.optional(),
  priority: ruleFields.priority.optional(),
  folder: ruleFields.folder.optional(),
  stop: ruleFields.stop.optional(),
  mode: ruleFields.mode.optional(),
}, { error: 'rule change must be a JSON object' })
  .refine(p => Object.values(p).some(v => v !== undefined), { error: 'rule change names no field' })
  .transform((r): RulePatch => stripUndefined(r) as RulePatch);

function stripUndefined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Fixed messages a zod issue may carry (ours). Anything else is replaced by a generic text. */
const KNOWN_KEYS = new Set(['name', 'match', 'actions', 'enabled', 'priority', 'folder', 'stop', 'mode', 'conditions', 'field', 'op', 'value', 'type', 'flags']);

function pathText(path: ReadonlyArray<PropertyKey>): string {
  const parts: string[] = [];
  for (const seg of path) {
    if (typeof seg === 'number') parts.push(`[${seg}]`);
    else if (typeof seg === 'string' && KNOWN_KEYS.has(seg)) parts.push(parts.length ? `.${seg}` : seg);
    else return parts.join('');
  }
  return parts.join('');
}

/** One fixed-text sentence for the first issue of a zod error: safe to return and to log. */
export function ruleIssueMessage(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return 'rule is invalid';
  if (issue.code === 'unrecognized_keys') {
    const where = pathText(issue.path);
    return where ? `unknown field in ${where}` : 'unknown field in rule';
  }
  const where = pathText(issue.path);
  // Our own messages are written with `error:` / addIssue above and never contain caller input. Zod's built-in
  // messages for the remaining codes (invalid_type, invalid_union, …) also never quote the value, but we do not
  // depend on that: those get a generic sentence.
  const ours = issue.code === 'custom' || (issue.message.length < 120 && OUR_MESSAGES.has(issue.message));
  const text = ours ? issue.message : 'value is invalid';
  return where ? `${where}: ${text}` : text;
}

/** Messages written in this file (collected so ruleIssueMessage can tell ours from zod's). */
const OUR_MESSAGES = new Set([
  'condition field must be text', 'condition field is not known', 'condition op is not known',
  'condition value must be text, a number or a boolean', 'match mode must be all or any', 'match conditions must be a list',
  'a rule needs at least one condition', 'a rule has at most 20 conditions', 'flag must be text', 'flags must be a list',
  'a flag action needs at least one flag', 'a flag action has at most 20 flags', 'folder must be text', 'folder must not be empty',
  'folder is longer than 500 characters', 'folder must not contain control characters',
  'action type must be move, copy, add_flags, remove_flags or mark_seen', 'actions must be a list',
  'a rule needs at least one action', 'a rule has at most 10 actions', 'name must be text', 'name must not be empty',
  'name is longer than 200 characters', 'name must not contain control characters', 'priority must be a number',
  'priority must be an integer', 'priority must be between 0 and 1000000', 'enabled must be a boolean', 'stop must be a boolean',
  'mode must be dry_run or live', 'rule must be a JSON object', 'rule change must be a JSON object', 'rule change names no field',
]);

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new MailError('invalid_argument', ruleIssueMessage(r.error));
  return r.data;
}

/** Validates a create body; throws MailError('invalid_argument') with a fixed message. */
export function parseRuleCreate(input: unknown): RuleCreate {
  return parseOrThrow(ruleCreateSchema, input);
}

/** Validates a patch body; throws MailError('invalid_argument') with a fixed message. */
export function parseRulePatch(input: unknown): RulePatch {
  return parseOrThrow(rulePatchSchema, input);
}
