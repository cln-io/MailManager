/**
 * The diagnose routes on the /api/v1 router (SCOPE §15, docs/DIAGNOSE.md). Read-only and paste-safe.
 *
 *   GET  /diagnose                    admin, unrestricted   the report (report.ts)
 *   POST /diagnose/accounts/:id/test  admin                 staged connection test, nothing private added
 *   GET  /diagnose/logs               admin, unrestricted   the in-memory log ring (ring.ts); request_id / run_id filters
 *   GET  /diagnose/logs/history       admin, unrestricted   the persisted log lines in diag.db (history-routes.ts)
 *   GET|PATCH|DELETE /diagnose/errors…  admin (scoped like audit)  the error log (history-routes.ts)
 *   GET  /diagnose/whoami             any authenticated caller (only the caller's own facts)
 *   GET  /diagnose/storage            admin, unrestricted   per-file facts + PRAGMA quick_check (src/storage/ops.ts)
 *   POST /diagnose/storage/:db/vacuum|checkpoint|backup     admin, unrestricted, audited (storage.*)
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
import { registerHistoryRoutes } from './history-routes.js';
import { buildState, scopeState } from './state.js';
import { networkTargets, runNetworkCheck, type NetworkReport } from './network.js';
import { buildServerBundle, buildServerLegend, secretScrubberFor } from './bundle-server.js';

import { backupDb, checkpointDb, parseDbName, storageReport, vacuumDb } from '../storage/ops.js';
import { callerLogId, log } from '../log.js';

export { installLogRing } from './ring.js';

export const NETWORK_MIN_GAP_MS = 10_000;
/** The last unrestricted network check per app (the bundle includes it without a fresh run). */
export const lastNetwork = new WeakMap<object, NetworkReport | null>();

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

  // every diagnose answer passes the resolved-secret scrub (secret-scrub.ts): the configured secrets — read the way
  // the server reads them, files included — and secret-shaped text never leave, whatever a log line or an error
  // message picked up. The list is resolved per answer and dropped after it.
  router.use('/diagnose', (_req: Request, res: Response, next: NextFunction) => {
    const json = res.json.bind(res);
    res.json = (body?: unknown) => {
      let out: unknown;
      try { out = secretScrubberFor(deps)(body); } catch { out = { error: { code: 'internal', message: 'The answer could not be made paste-safe.' } }; res.status(500); }
      return json(out);
    };
    next();
  });

  router.get('/diagnose/whoami', requireRole('read'), (_req: Request, res: Response) => {
    try { res.json(whoami(principalOf(res), deps, authInfoOf(res)?.rule)); } catch (e) { sendError(res, e); }
  });

  router.get('/diagnose/logs', requireRole('admin'), requireUnrestricted, (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(logs(parseLogsQuery(req.query as Record<string, unknown>)));
    } catch (e) { sendError(res, e); }
  });

  registerHistoryRoutes(router, deps, requireUnrestricted);

  router.post('/diagnose/accounts/:id/test', requireRole('admin'), asyncRoute(async (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    res.json(await accountTest(deps, principalOf(res), id));
  }));

  router.get('/diagnose/state', requireRole('admin'), (_req: Request, res: Response) => {
    const p = principalOf(res);
    const full = buildState(deps);
    res.json(p.accounts === null ? full : scopeState(full, p.accounts));
  });

  // one check at a time, at most one start per NETWORK_MIN_GAP_MS (each check opens up to 50 connections)
  let netBusy = false;
  let netLast = 0;
  router.get('/diagnose/network', requireRole('admin'), asyncRoute(async (_req: Request, res: Response) => {
    const p = principalOf(res);
    if (netBusy) { sendError(res, new MailError('conflict', 'A network check is already running.')); return; }
    if (Date.now() - netLast < NETWORK_MIN_GAP_MS) { sendError(res, new MailError('rate_limited', 'A network check ran less than 10 seconds ago.')); return; }
    netBusy = true;
    netLast = Date.now();
    try {
      let targets = networkTargets(deps);
      // a caller limited to accounts: only the mail servers of its accounts, nothing instance-level
      if (p.accounts !== null) {
        const allowed = new Set(p.accounts);
        targets = targets.filter(t => t.kind === 'imap').map(t => ({ ...t, accounts: (t.accounts ?? []).filter(a => allowed.has(a)) })).filter(t => t.accounts.length > 0);
      }
      const report = await runNetworkCheck(targets, { net: deps.diagNet });
      log.app.info('network check', { caller: callerLogId(p), targets: report.targets.length, ms: report.ms, ...report.counts });
      lastNetwork.set(deps, p.accounts === null ? report : null);
      res.json(report);
    } finally {
      netBusy = false;
    }
  }));

  // ---- the paste-safe bundle and its legend (src/diagnose/bundle.ts): unrestricted admin, audited as exports
  router.get('/diagnose/bundle', requireRole('admin'), requireUnrestricted, asyncRoute(async (req: Request, res: Response) => {
    const p = principalOf(res);
    const logsQ = req.query.logs === undefined ? 'warn' : String(req.query.logs);
    if (logsQ !== 'warn' && logsQ !== 'all') throw new MailError('invalid_argument', 'logs must be warn or all.');
    const since = req.query.since === undefined ? undefined : String(req.query.since);
    if (since !== undefined && !Number.isFinite(Date.parse(since))) throw new MailError('invalid_argument', 'since must be an ISO time.');
    const fresh = req.query.network === '1' || req.query.network === 'true';
    const a = deps.audit.begin({ principal: p, via: 'rest', action: 'diagnose.bundle', accountId: null, args: { logs: logsQ, network: fresh } });
    try {
      let network = lastNetwork.get(deps) ?? null;
      if (fresh && !netBusy && Date.now() - netLast >= NETWORK_MIN_GAP_MS) {
        netBusy = true; netLast = Date.now();
        try { network = await runNetworkCheck(networkTargets(deps), { net: deps.diagNet }); lastNetwork.set(deps, network); } finally { netBusy = false; }
      }
      const bundle = buildServerBundle(deps, { logs: logsQ, since: since ? new Date(since).toISOString() : undefined, logLimit: logsQ === 'all' ? 2000 : 500, network });
      a.done('ok');
      log.app.info('diagnostic bundle exported', { caller: callerLogId(p), logs: logsQ, network: fresh });
      res.setHeader('Content-Disposition', `attachment; filename="mailmanager-bundle-${new Date().toISOString().replace(/[:.]/g, '-')}.json"`);
      res.json(bundle);
    } catch (e) {
      a.done('error', e instanceof MailError ? e.code : 'internal');
      throw e;
    }
  }));

  router.get('/diagnose/bundle/legend', requireRole('admin'), requireUnrestricted, (_req: Request, res: Response) => {
    const p = principalOf(res);
    const a = deps.audit.begin({ principal: p, via: 'rest', action: 'diagnose.legend', accountId: null, args: {} });
    const legend = buildServerLegend(deps);
    a.done('ok');
    log.app.info('bundle legend read', { caller: callerLogId(p), entries: legend.entries.length });
    res.setHeader('Cache-Control', 'no-store');
    res.json(legend);
  });

  router.get('/diagnose/storage', requireRole('admin'), requireUnrestricted, (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(storageReport(deps, { quickCheck: req.query.quick_check !== 'false' }));
    } catch (e) { sendError(res, e); }
  });

  const STORAGE_OPS = {
    vacuum: { run: vacuumDb, action: 'storage.vacuum' },
    checkpoint: { run: checkpointDb, action: 'storage.checkpoint' },
    backup: { run: backupDb, action: 'storage.backup' },
  } as const;
  for (const op of Object.keys(STORAGE_OPS) as Array<keyof typeof STORAGE_OPS>) {
    router.post(`/diagnose/storage/:db/${op}`, requireRole('admin'), requireUnrestricted, (req: Request, res: Response) => {
      const p = principalOf(res);
      let a: ReturnType<Deps['audit']['begin']> | null = null;
      try {
        const name = parseDbName(req.params.db);
        a = deps.audit.begin({ principal: p, via: 'rest', action: STORAGE_OPS[op].action, accountId: null, args: { db: name } });
        const out = STORAGE_OPS[op].run(deps, name);
        a.done('ok');
        log.db.info(`storage ${op} done`, { db: name, ms: out.ms });
        res.json(out);
      } catch (e) {
        a?.done('error', e instanceof MailError ? e.code : 'internal');
        sendError(res, e);
      }
    });
  }

  router.get('/diagnose', requireRole('admin'), requireUnrestricted, asyncRoute(async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.json(await diagnoseReport(deps, principalOf(res)));
  }));
}
