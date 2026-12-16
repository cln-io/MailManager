/**
 * The diagnose routes on the /api/v1 router (SCOPE §15, docs/DIAGNOSE.md). Read-only and paste-safe.
 *
 *   GET  /diagnose                    admin, unrestricted   the report (report.ts)
 *   POST /diagnose/accounts/:id/test  admin                 staged connection test, nothing private added
 *   GET  /diagnose/logs               admin, unrestricted   the in-memory log ring (ring.ts)
 *   GET  /diagnose/whoami             any authenticated caller (only the caller's own facts)
 *
 * "Unrestricted" = Principal.accounts === null. The report and the log ring are process-wide (log lines without an
 * account field would leak another account's activity if we tried to filter), so an admin limited to some accounts
 * gets 403 forbidden there. The account test passes the caller's principal unchanged: MailService.testAccount
 * enforces the account allow list itself.
 *
 * The router's own chain (identity-header strip, Host allow list, bearer check, rate limit) runs before these.
 */
import type { NextFunction, Request, Response, Router } from 'express';
import { asyncRoute, authInfoOf, principalOf, requireRole, sendError } from '../api/http.js';
import { MailError, type Deps } from '../types.js';
import { accountTest, diagnoseReport, logs, parseLogsQuery, whoami } from './handlers.js';
import { installLogRing } from './ring.js';

export { installLogRing } from './ring.js';

export const RESTRICTED_ADMIN_MESSAGE = 'The diagnose report and log ring need an admin without an account restriction.';

/** After requireRole('admin'): refuses a principal limited to an account allow list. */
function requireUnrestricted(_req: Request, res: Response, next: NextFunction): void {
  try {
    if (principalOf(res).accounts !== null) throw new MailError('forbidden', RESTRICTED_ADMIN_MESSAGE);
    next();
  } catch (e) { sendError(res, e); }
}

export function registerDiagnoseRoutes(router: Router, deps: Deps): void {
  // the ring is normally installed at startup (src/index.ts); installing here is a no-op then, and a fallback otherwise
  installLogRing(deps.config.logRingSize);

  router.get('/diagnose/whoami', requireRole('read'), (_req: Request, res: Response) => {
    try { res.json(whoami(principalOf(res), deps, authInfoOf(res)?.rule)); } catch (e) { sendError(res, e); }
  });

  router.get('/diagnose/logs', requireRole('admin'), requireUnrestricted, (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(logs(parseLogsQuery(req.query as Record<string, unknown>)));
    } catch (e) { sendError(res, e); }
  });

  router.post('/diagnose/accounts/:id/test', requireRole('admin'), asyncRoute(async (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    res.json(await accountTest(deps, principalOf(res), id));
  }));

  router.get('/diagnose', requireRole('admin'), requireUnrestricted, asyncRoute(async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.json(await diagnoseReport(deps, principalOf(res)));
  }));
}
