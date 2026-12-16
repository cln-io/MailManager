/**
 * Correlation ids (docs/LOGGING.md "Request and run ids"): every HTTP request gets a `request_id`, every background
 * run (a rule poll of one account, a webhook poll, a sender pass, the daily prune) a `run_id`. They live in an
 * AsyncLocalStorage, so every log line written while handling it carries them (src/log.ts setLogContext), and so do
 * the audit row, the error log, the persisted log history and the IMAP trace events.
 *
 * An inbound `X-Request-Id` is kept when it is sane (8-64 of [A-Za-z0-9._:-]) — so a proxy's id can be followed
 * through — else a fresh `req-<16 hex>` is used. Either way it is echoed in the `X-Request-Id` response header and in
 * every error body (`request_id`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { setLogContext } from '../log.js';

export interface DiagContext {
  request_id?: string;
  run_id?: string;
  /** For a run: what kind of run (rules, webhook_poll, webhook_send, prune). */
  run?: string;
}

const als = new AsyncLocalStorage<DiagContext>();

export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;
export const REQUEST_ID_HEADER = 'X-Request-Id';

export const newRequestId = (): string => `req-${crypto.randomBytes(8).toString('hex')}`;
export const newRunId = (): string => `run-${crypto.randomBytes(6).toString('hex')}`;

export function currentContext(): DiagContext {
  return als.getStore() ?? {};
}

export function currentRequestId(): string | null {
  return als.getStore()?.request_id ?? null;
}

export function currentRunId(): string | null {
  return als.getStore()?.run_id ?? null;
}

/** Runs `fn` as one background run (a new run_id, unless already inside one). */
export function withRun<T>(run: string, fn: () => T): T {
  const cur = als.getStore();
  if (cur?.run_id) return fn();
  return als.run({ ...(cur ?? {}), run_id: newRunId(), run }, fn);
}

/** Express middleware: the request id for everything that follows (mounted first, src/app.ts). */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.get(REQUEST_ID_HEADER);
  const id = inbound && REQUEST_ID_RE.test(inbound) ? inbound : newRequestId();
  res.setHeader(REQUEST_ID_HEADER, id);
  res.locals.requestId = id;
  als.run({ request_id: id }, () => next());
}

let installed = false;
/** Adds request_id / run_id to every log line (idempotent). */
export function installLogContext(): void {
  if (installed) return;
  installed = true;
  setLogContext(() => {
    const c = als.getStore();
    if (!c) return undefined;
    const out: Record<string, unknown> = {};
    if (c.request_id) out.request_id = c.request_id;
    if (c.run_id) out.run_id = c.run_id;
    return out;
  });
}
installLogContext();
