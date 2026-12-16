/**
 * Rule and rule-run routes of docs/SCOPE.md §6, mounted on the /api/v1 router (paths here are relative to it).
 *
 *   GET    /accounts/:id/rules              read   { rules: Rule[] }
 *   POST   /accounts/:id/rules              admin  201 Rule
 *   GET    /accounts/:id/rules/:rid         read   Rule
 *   PATCH  /accounts/:id/rules/:rid         admin  Rule
 *   DELETE /accounts/:id/rules/:rid         admin  { ok: true, id }
 *   POST   /accounts/:id/rules/:rid/test    admin  { rule_id, folder, uidvalidity, messages: [{ id, uid, subject, matched, actions }] } — never acts
 *   GET    /accounts/:id/rule-runs          read   { runs: RuleRun[], next_before_id }
 *
 * An account the caller may not see answers exactly like a missing one (404 account_not_found). Rule changes
 * are audited (rule.create / rule.update / rule.delete; the audit log stores a digest of the arguments only).
 */
import type { Request, Router } from 'express';
import { asyncRoute, principalOf, requireRole } from '../api/http.js';
import { MailError, type Account, type Deps, type MessageSummary, type Principal, type Rule } from '../types.js';
import { evaluateRule, headersNeeded } from './matcher.js';
import { parseRuleCreate, parseRulePatch } from './schema.js';
import { RUNS_MAX_LIMIT } from './store.js';

export const TEST_LIMIT_DEFAULT = 25;
export const TEST_LIMIT_MAX = 100;
export const RUNS_LIMIT_DEFAULT = 50;

type RuleRouteDeps = Pick<Deps, 'accounts' | 'rules' | 'audit' | 'mail'>;

/** A positive integer from a path / query value; undefined when absent; throws invalid_argument when malformed. */
function positiveInt(raw: unknown, what: string, opts: { min?: number; max?: number } = {}): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new MailError('invalid_argument', `${what} must be an integer`);
  const s = String(raw).trim();
  if (!/^\d{1,15}$/.test(s)) throw new MailError('invalid_argument', `${what} must be an integer`);
  const n = Number(s);
  const min = opts.min ?? 1;
  if (n < min || (opts.max !== undefined && n > opts.max)) throw new MailError('invalid_argument', `${what} is out of range`);
  return n;
}

function paramOf(req: Request, name: string): string {
  const v = (req.params as Record<string, unknown>)[name];
  return typeof v === 'string' ? v : '';
}

/** The account, when it exists AND the principal may see it; otherwise 404 account_not_found. */
function accountFor(deps: RuleRouteDeps, p: Principal, id: string): Account {
  const account = id ? deps.accounts.get(id) : null;
  if (!account || (p.accounts !== null && !p.accounts.includes(account.id))) throw new MailError('account_not_found', 'account not found');
  return account;
}

function ruleIdOf(req: Request): number {
  const raw = paramOf(req, 'rid');
  if (!/^\d{1,15}$/.test(raw) || Number(raw) < 1) throw new MailError('rule_not_found', 'rule not found');
  return Number(raw);
}

function ruleFor(deps: RuleRouteDeps, accountId: string, rid: number): Rule {
  const rule = deps.rules.get(accountId, rid);
  if (!rule) throw new MailError('rule_not_found', 'rule not found');
  return rule;
}

/** Runs a rule change inside an audit row (outcome ok / error with the code). */
function audited<T>(deps: RuleRouteDeps, p: Principal, action: string, accountId: string, args: unknown, fn: () => T): T {
  const entry = deps.audit.begin({ principal: p, via: 'rest', action, accountId, args });
  try {
    const out = fn();
    entry.done('ok');
    return out;
  } catch (e) {
    entry.done('error', e instanceof MailError ? e.code : 'internal');
    throw e;
  }
}

export function registerRuleRoutes(router: Router, deps: RuleRouteDeps): void {
  router.get('/accounts/:id/rules', requireRole('read'), asyncRoute((req, res) => {
    const account = accountFor(deps, principalOf(res), paramOf(req, 'id'));
    res.json({ rules: deps.rules.list(account.id) });
  }));

  router.post('/accounts/:id/rules', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    const input = parseRuleCreate(req.body);
    const rule = audited(deps, p, 'rule.create', account.id, input, () => deps.rules.create(account.id, input));
    res.status(201).json(rule);
  }));

  router.get('/accounts/:id/rules/:rid', requireRole('read'), asyncRoute((req, res) => {
    const account = accountFor(deps, principalOf(res), paramOf(req, 'id'));
    res.json(ruleFor(deps, account.id, ruleIdOf(req)));
  }));

  router.patch('/accounts/:id/rules/:rid', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    const rid = ruleIdOf(req);
    const patch = parseRulePatch(req.body);
    const rule = audited(deps, p, 'rule.update', account.id, { id: rid, patch }, () => deps.rules.update(account.id, rid, patch));
    res.json(rule);
  }));

  router.delete('/accounts/:id/rules/:rid', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    const rid = ruleIdOf(req);
    audited(deps, p, 'rule.delete', account.id, { id: rid }, () => {
      if (!deps.rules.remove(account.id, rid)) throw new MailError('rule_not_found', 'rule not found');
    });
    res.json({ ok: true, id: rid });
  }));

  router.post('/accounts/:id/rules/:rid/test', requireRole('admin'), asyncRoute(async (req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    const rule = ruleFor(deps, account.id, ruleIdOf(req));
    const body: unknown = req.body ?? {};
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new MailError('invalid_argument', 'body must be a JSON object');
    const extra = Object.keys(body).filter(k => k !== 'limit');
    if (extra.length) throw new MailError('invalid_argument', 'unknown field in body');
    const rawLimit = (body as { limit?: unknown }).limit;
    if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit))) throw new MailError('invalid_argument', 'limit must be an integer');
    const limit = positiveInt(rawLimit, 'limit', { max: TEST_LIMIT_MAX }) ?? TEST_LIMIT_DEFAULT;

    // The newest `limit` messages of the rule's folder (read only; the caller's own principal and gates apply).
    const page = await deps.mail.listMessages(p, account.id, { folder: rule.folder, limit }, { via: 'rest' });
    let messages: Array<MessageSummary & { headers?: Record<string, string[]> }> = page.messages;
    const headers = headersNeeded([rule]);
    if (headers.length && page.messages.length) {
      // Same UIDs again, with the headers the rule reads: listSince from just below the oldest one.
      const minUid = Math.min(...page.messages.map(m => m.ref.uid));
      const withHeaders = await deps.mail.listSince(p, account.id, rule.folder, minUid - 1, limit, headers, { via: 'rest' });
      const byUid = new Map(withHeaders.map(m => [m.ref.uid, m]));
      messages = page.messages.map(m => {
        const h = byUid.get(m.ref.uid);
        return h && h.ref.uidvalidity === m.ref.uidvalidity ? { ...m, headers: h.headers } : { ...m, headers: {} };
      });
    }
    const nowMs = Date.now();
    res.json({
      rule_id: rule.id,
      folder: rule.folder,
      uidvalidity: page.uidvalidity,
      messages: messages.map(m => {
        const r = evaluateRule(rule, m, nowMs);
        return { id: m.id, uid: m.ref.uid, subject: m.subject, matched: r.matched, actions: r.actions };
      }),
    });
  }));

  router.get('/accounts/:id/rule-runs', requireRole('read'), asyncRoute((req, res) => {
    const account = accountFor(deps, principalOf(res), paramOf(req, 'id'));
    const q = req.query as Record<string, unknown>;
    const limit = positiveInt(q.limit, 'limit', { max: RUNS_MAX_LIMIT }) ?? RUNS_LIMIT_DEFAULT;
    const beforeId = positiveInt(q.before_id, 'before_id');
    const ruleId = positiveInt(q.rule_id, 'rule_id');
    // next_before_id comes from the last row the store READ, so a skipped corrupt row never ends the walk early
    res.json(deps.rules.listRuns(account.id, { limit, before_id: beforeId, rule_id: ruleId }));
  }));
}
