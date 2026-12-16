/**
 * POST /ui/api/v1/client-errors (docs/UI.md, docs/DIAGNOSE.md "Errors"): the web UI reports a script error of its
 * own pages into the error log. Any signed-in UI user (the UI router's gates and the cross-site check run first).
 *
 * Only closed values are accepted — the error class name, the UI file (one of UI_ASSETS), the line / column, the
 * page (route name) and the request id of a failed API call — never the error MESSAGE or a stack text (both can
 * carry what the page showed: a subject, an address). Tiny quota: CLIENT_ERROR_BURST reports, refilled at
 * CLIENT_ERROR_PER_MIN a minute, for the whole process; over it the report is counted and answered 204 all the same.
 */
import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { parseBody, principalOf, sendError } from '../api/http.js';
import { callerLogId, log } from '../log.js';
import type { Deps } from '../types.js';

export const CLIENT_ERROR_BURST = 20;
export const CLIENT_ERROR_PER_MIN = 10;

const Body = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,39}$/),
  file: z.string().regex(/^[a-z][a-z0-9-]{0,40}\.js$/).nullable().optional(),
  line: z.number().int().min(0).max(1_000_000).nullable().optional(),
  column: z.number().int().min(0).max(1_000_000).nullable().optional(),
  page: z.string().regex(/^[a-z][a-z-]{0,30}$/).nullable().optional(),
  kind: z.enum(['error', 'unhandledrejection', 'api']),
  request_id: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/).nullable().optional(),
}).strict();

export function registerClientErrors(router: Router, deps: Deps, assets: Readonly<Record<string, string>>, gate: express.RequestHandler, now: () => number = Date.now): void {
  let tokens = CLIENT_ERROR_BURST;
  let refilledAt = now();
  let overQuota = 0;

  router.post('/api/v1/client-errors', gate, express.json({ limit: '2kb' }), (req: Request, res: Response) => {
    try {
      const p = principalOf(res);
      const b = parseBody(Body, req);
      const t = now();
      tokens = Math.min(CLIENT_ERROR_BURST, tokens + ((t - refilledAt) / 60_000) * CLIENT_ERROR_PER_MIN);
      refilledAt = t;
      if (tokens < 1) {
        overQuota++;
        if (overQuota === 1 || overQuota % 100 === 0) log.api.warn('UI client error reports over the quota (not recorded)', { dropped: overQuota });
        res.status(204).end();
        return;
      }
      tokens -= 1;
      const file = b.file && Object.hasOwn(assets, b.file) ? b.file : null;
      const fields = { name: b.name, kind: b.kind, file, line: b.line ?? null, column: b.column ?? null, page: b.page ?? null, caller: callerLogId(p), ...(b.request_id ? { api_request_id: b.request_id } : {}) };
      log.api.warn('UI client error', { ...fields, code: 'client_error', error_logged: true });
      deps.diag?.errorLog.record({
        level: 'error', ch: 'ui', code: 'client_error', template: `UI ${b.kind}`, frame: `ui/${file ?? 'unknown'}:${b.name}`,
        account_id: null, request_id: b.request_id ?? null, run_id: null, fields, at: new Date(t).toISOString(),
      });
      res.status(204).end();
    } catch (e) { sendError(res, e); }
  });
}
