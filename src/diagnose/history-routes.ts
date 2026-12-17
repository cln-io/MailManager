/**
 * Routes over diag.db history (docs/DIAGNOSE.md, docs/API.md): the persisted log lines and the error log.
 *
 *   GET    /diagnose/logs/history        admin, unrestricted   log_lines: filters + keyset; format=ndjson
 *   GET    /diagnose/errors              admin (scoped)        error groups, newest first; keyset before_id
 *   GET    /diagnose/errors/export       admin (scoped)        every visible group with its samples, NDJSON (audited errors.export)
 *   GET    /diagnose/errors/:id          admin (scoped)        one group + its samples
 *   PATCH  /diagnose/errors/:id          admin (scoped)        {state: open|acknowledged|resolved} (audited errors.state)
 *   DELETE /diagnose/errors?state=resolved|all   admin (scoped)        purge (audited errors.purge)
 *
 * Scoped like the audit log: a group belongs to exactly one account (or to none: instance level). An admin limited to
 * some accounts sees, changes, exports and purges only groups (and samples) of those accounts, and only from each
 * account's creation on; instance-level groups are for unrestricted admins only.
 */
import { secretScrubberFor } from './bundle-server.js';
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { asyncRoute, parseBody, principalOf, requireRole, sendError } from '../api/http.js';
import { ACCOUNT_ID_RE, MailError, type Deps, type Principal } from '../types.js';
import { MAX_TRACE_MINUTES } from './trace.js';
import { errorCounts, ERROR_STATES, getErrorGroup, listErrorGroups, parseErrorListQuery, purgeErrorGroups, setErrorState, type ErrorScope } from './error-log.js';
import { parseLogHistoryQuery, queryLogHistory } from './log-store.js';
import { callerLogId, log } from '../log.js';

/** The accounts' creation times (the read-side filter of every per-account diag.db reader). */
export function accountCreatedAt(deps: Deps): (id: string) => string | null {
  return id => deps.accounts.get(id)?.created_at ?? null;
}

export function errorScopeOf(deps: Deps, p: Principal): ErrorScope {
  if (p.accounts === null) return null;
  const out: Array<{ id: string; created_at: string }> = [];
  for (const id of p.accounts) {
    const a = deps.accounts.get(id);
    if (a) out.push({ id, created_at: a.created_at });
  }
  return { accounts: out };
}

function diagDb(deps: Deps): NonNullable<Deps['diag']>['db'] {
  const db = deps.diag?.db ?? deps.dbs?.diag;
  if (!db) throw new MailError('not_configured', 'The diagnostics database is not open.');
  deps.diag?.flush();
  return db;
}

const parseId = (raw: unknown): number => {
  const s = String(raw ?? '');
  if (!/^\d{1,15}$/.test(s)) throw new MailError('invalid_argument', 'The error id is not valid.');
  return Number(s);
};

const NOT_FOUND = (): MailError => new MailError('not_found', 'No such error group.');

export function registerHistoryRoutes(router: Router, deps: Deps, requireUnrestricted: (req: Request, res: Response, next: () => void) => void): void {
  router.get('/diagnose/logs/history', requireRole('admin'), requireUnrestricted, (req: Request, res: Response) => {
    try {
      const q = parseLogHistoryQuery(req.query as Record<string, unknown>);
      const page = queryLogHistory(diagDb(deps), q, accountCreatedAt(deps));
      res.set('Cache-Control', 'no-store');
      if (q.format === 'ndjson') {
        const scrub = secretScrubberFor(deps);
        res.type('application/x-ndjson').send(page.lines.map(l => JSON.stringify(scrub(l))).join('\n') + (page.lines.length ? '\n' : ''));
        return;
      }
      res.json({ enabled: deps.config.logHistory.maxLines > 0, stats: deps.diag?.logStore.stats() ?? null, ...page });
    } catch (e) { sendError(res, e); }
  });

  router.get('/diagnose/errors', requireRole('admin'), (req: Request, res: Response) => {
    try {
      const scope = errorScopeOf(deps, principalOf(res));
      const db = diagDb(deps);
      res.set('Cache-Control', 'no-store');
      res.json({ counts: errorCounts(db, scope), ...listErrorGroups(db, parseErrorListQuery(req.query as Record<string, unknown>), scope) });
    } catch (e) { sendError(res, e); }
  });

  router.get('/diagnose/errors/export', requireRole('admin'), (req: Request, res: Response) => {
    const p = principalOf(res);
    const a = deps.audit.begin({ principal: p, via: 'rest', action: 'errors.export', accountId: null, args: {} });
    try {
      const scope = errorScopeOf(deps, p);
      const db = diagDb(deps);
      const scrub = secretScrubberFor(deps);
      const lines: string[] = [];
      let before: number | undefined;
      for (;;) {
        const page = listErrorGroups(db, { limit: 500, ...(before !== undefined ? { before_id: before } : {}) }, scope);
        for (const g of page.groups) lines.push(JSON.stringify(scrub(getErrorGroup(db, g.id, scope))));
        if (page.next_before_id === null) break;
        before = page.next_before_id;
      }
      a.done('ok');
      res.set('Cache-Control', 'no-store');
      res.set('Content-Disposition', 'attachment; filename="mailmanager-errors.ndjson"');
      res.type('application/x-ndjson').send(lines.join('\n') + (lines.length ? '\n' : ''));
    } catch (e) {
      a.done('error', e instanceof MailError ? e.code : 'internal');
      sendError(res, e);
    }
  });

  router.get('/diagnose/errors/:id', requireRole('admin'), (req: Request, res: Response) => {
    try {
      const g = getErrorGroup(diagDb(deps), parseId(req.params.id), errorScopeOf(deps, principalOf(res)));
      if (!g) throw NOT_FOUND();
      res.set('Cache-Control', 'no-store');
      res.json({ error_group: g });
    } catch (e) { sendError(res, e); }
  });

  const StateBody = z.object({ state: z.enum(ERROR_STATES) }).strict();
  router.patch('/diagnose/errors/:id', requireRole('admin'), asyncRoute((req: Request, res: Response) => {
    const p = principalOf(res);
    const id = parseId(req.params.id);
    const body = parseBody(StateBody, req);
    const scope = errorScopeOf(deps, p);
    const db = diagDb(deps);
    const before = getErrorGroup(db, id, scope);
    if (!before) throw NOT_FOUND();
    const a = deps.audit.begin({ principal: p, via: 'rest', action: 'errors.state', accountId: before.account_id, args: { id, state: body.state } });
    try {
      const g = setErrorState(db, id, body.state, callerLogId(p), scope);
      if (!g) throw NOT_FOUND();
      a.done('ok');
      res.json({ error_group: g });
    } catch (e) {
      a.done('error', e instanceof MailError ? e.code : 'internal');
      throw e;
    }
  }));

  router.delete('/diagnose/errors', requireRole('admin'), (req: Request, res: Response) => {
    const p = principalOf(res);
    try {
      const which = req.query.state === 'all' ? 'all' : req.query.state === 'resolved' ? 'resolved' : null;
      if (!which) throw new MailError('invalid_argument', 'state must be resolved or all.');
      const a = deps.audit.begin({ principal: p, via: 'rest', action: 'errors.purge', accountId: null, args: { state: which } });
      try {
        const removed = purgeErrorGroups(diagDb(deps), which, errorScopeOf(deps, p));
        a.done('ok');
        res.json({ removed });
      } catch (e) {
        a.done('error', e instanceof MailError ? e.code : 'internal');
        throw e;
      }
    } catch (e) { sendError(res, e); }
  });

  // ---- time-boxed mailbox trace (src/diagnose/trace.ts): unrestricted admin only, start / stop audited
  const TraceBody = z.strictObject({ minutes: z.number().int().min(1).max(MAX_TRACE_MINUTES) });
  const traceAccount = (req: Request): { id: string; created_at: string } => {
    const id = String(req.params.id ?? '');
    if (!ACCOUNT_ID_RE.test(id)) throw new MailError('invalid_argument', 'The account id is not valid.');
    const a = deps.accounts.get(id);
    if (!a) throw new MailError('account_not_found', 'The account does not exist.');
    return { id, created_at: a.created_at };
  };
  const traceStore = (): NonNullable<Deps['diag']>['trace'] => {
    if (!deps.diag) throw new MailError('not_configured', 'The diagnostics database is not open.');
    return deps.diag.trace;
  };

  router.post('/diagnose/accounts/:id/trace', requireRole('admin'), requireUnrestricted, asyncRoute((req: Request, res: Response) => {
    const p = principalOf(res);
    const acct = traceAccount(req);
    const body = parseBody(TraceBody, req);
    const a = deps.audit.begin({ principal: p, via: 'rest', action: 'trace.start', accountId: acct.id, args: { minutes: body.minutes } });
    try {
      const t = traceStore().start(acct.id, body.minutes, callerLogId(p));
      a.done('ok');
      log.mail.info('mailbox trace started', { account: acct.id, trace: t.id, minutes: body.minutes, caller: callerLogId(p) });
      res.status(201).json({ trace: t });
    } catch (e) {
      const conflict = (e as { code?: unknown }).code === 'conflict';
      a.done('error', conflict ? 'conflict' : e instanceof MailError ? e.code : 'internal');
      if (conflict) throw new MailError('conflict', 'A trace is already running for this account; stop it first or wait until it ends.');
      throw e;
    }
  }));

  router.delete('/diagnose/accounts/:id/trace', requireRole('admin'), requireUnrestricted, asyncRoute((req: Request, res: Response) => {
    const p = principalOf(res);
    const acct = traceAccount(req);
    const a = deps.audit.begin({ principal: p, via: 'rest', action: 'trace.stop', accountId: acct.id, args: {} });
    const t = traceStore().stop(acct.id);
    if (!t) { a.done('error', 'not_found'); throw new MailError('not_found', 'No trace is running for this account.'); }
    a.done('ok');
    log.mail.info('mailbox trace stopped', { account: acct.id, trace: t.id, events: t.events, caller: callerLogId(p) });
    res.json({ trace: t });
  }));

  router.get('/diagnose/accounts/:id/trace', requireRole('admin'), requireUnrestricted, asyncRoute((req: Request, res: Response) => {
    const acct = traceAccount(req);
    const after = req.query.after_id === undefined ? 0 : Number(req.query.after_id);
    const limit = req.query.limit === undefined ? 500 : Number(req.query.limit);
    if (!Number.isSafeInteger(after) || after < 0) throw new MailError('invalid_argument', 'after_id must be a non-negative integer.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new MailError('invalid_argument', 'limit must be 1-1000.');
    const store = traceStore();
    const t = store.latest(acct.id, acct.created_at);
    const events = t ? store.events(t.id, after, limit) : [];
    res.json({ trace: t, events, next_after_id: events.length === limit ? events[events.length - 1].id : null });
  }));

}
