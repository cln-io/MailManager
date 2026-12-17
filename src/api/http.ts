/**
 * HTTP helpers of the REST API (docs/SCOPE.md §6): the gate chain pieces, the one error mapping, zod parsing,
 * role checks, the access line. Other modules' routes (src/rules/routes.ts, src/diagnose/routes.ts) use
 * requireRole / principalOf / sendError / asyncRoute / parseBody / parseQuery from here.
 *
 * Request chain on /api/v1 (built in src/api/router.ts):
 *   strip identity headers → configuration check (503) → Host allow list (403) → bearer (401 / 403 / 503) →
 *   rate limit (429) → JSON body (parsed only now) → route: requireRole → handler.
 * Every refusal logs ONE `api` line with the reason, never the token. Every request logs ONE access line:
 * method, route template, status, ms, caller (callerLogId: `sub` / `key:<name>`) — never query values or path parameters.
 */
import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { hostnameOf } from '../config.js';
import { callerLogId, isSlow, log, safe } from '../log.js';
import { currentRequestId } from '../diagnose/context.js';
import { isApiKeyBearer, matchApiKey, principalFromClaims, principalMayAccess, roleFromGroups, type RoleRule } from '../auth/principal.js';
import { TokenError, type TokenVerifier } from '../auth/token.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { isMailError, MailError, ROLE_RANK, type AuthConfig, type Config, type ErrorCode, type Principal, type Role } from '../types.js';

// ---------------------------------------------------------------- errors

/** `request_id`: the X-Request-Id of this request (also a response header), to find its log lines. */
export interface ErrorBody { error: ErrorCode; message: string; retryable: boolean; request_id?: string }

const INTERNAL_MESSAGE = 'Internal error; see the service log.';

/** The ONE error reply: MailError → its code, status and fixed message; anything else → 500 internal (logged by name only). */
export function sendError(res: Response, e: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  let err: MailError;
  if (isMailError(e)) err = e;
  else if (e instanceof z.ZodError) err = zodToMailError(e);
  else {
    log.api.error('request failed', { error: e instanceof Error ? safe(e.name, 60) : typeof e });
    err = new MailError('internal', INTERNAL_MESSAGE);
  }
  res.status(err.status);
  res.setHeader('Cache-Control', 'no-store');
  if (err.code === 'unauthorized') res.setHeader('WWW-Authenticate', 'Bearer');
  const body: ErrorBody = { error: err.code, message: err.message, retryable: err.retryable };
  const rid = (res.locals.requestId as string | undefined) ?? currentRequestId();
  if (rid) body.request_id = rid;
  res.json(body);
}

/** Express's own errors (bad URI encoding, …): a 4xx stays invalid_argument, anything else goes to sendError. */
export const expressErrorHandler: express.ErrorRequestHandler = (err, _req, res, _next) => {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) sendError(res, new MailError('invalid_argument', 'invalid request'));
  else sendError(res, err);
};

/**
 * A refusal before a handler ran: one log line with the reason, then the error reply. `who` is a VERIFIED `sub`
 * (callerLogId of a principal, or TokenError.who); an unverified claim is never logged.
 */
export function refuse(res: Response, code: ErrorCode, message: string, reason: string, who: string | null = null, whoVerified = true, retryable?: boolean): void {
  const err = new MailError(code, message, retryable === undefined ? undefined : { retryable });
  const fields: Record<string, unknown> = { status: err.status, code, reason: safe(reason, 400) };
  if (who && whoVerified) fields.caller = safe(who, 100);
  if (err.status >= 500) log.api.error('request refused', fields); else log.api.warn('request refused', fields);
  sendError(res, err);
}

/** Express 5 forwards a rejected promise to `next`; this also catches a sync throw and answers through sendError. */
export function asyncRoute(fn: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler {
  return async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (e) {
      sendError(res, e);
    }
  };
}

// ---------------------------------------------------------------- zod parsing

/** Fixed text: field paths come from our schema; unknown keys (caller text) are never named. */
export function zodToMailError(e: z.ZodError): MailError {
  const issue = e.issues[0];
  if (!issue) return new MailError('invalid_argument', 'invalid request');
  if (issue.code === 'unrecognized_keys') {
    const where = issue.path.length ? `${issue.path.map(String).join('.')}: ` : '';
    return new MailError('invalid_argument', `invalid request: ${where}unknown field`);
  }
  const path = issue.path.map(String).join('.') || 'body';
  return new MailError('invalid_argument', `invalid request: ${path.slice(0, 80)}`);
}

export function parseWith<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw zodToMailError(r.error);
  return r.data;
}

export function parseBody<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  return parseWith(schema, req.body ?? {});
}

/** Query values arrive as strings (or arrays of strings, for a repeated key: refused). */
export function parseQuery<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const q = req.query as Record<string, unknown>;
  for (const v of Object.values(q)) {
    if (typeof v !== 'string') throw new MailError('invalid_argument', 'invalid request: repeated or nested query parameter');
  }
  return parseWith(schema, q);
}

/** zod helpers for query strings. */
export const q = {
  bool: () => z.enum(['true', 'false', '1', '0']).transform(v => v === 'true' || v === '1'),
  int: (min: number, max: number) => z.string().regex(/^\d{1,15}$/).transform(Number).pipe(z.number().int().min(min).max(max)),
  text: (max: number) => z.string().min(1).max(max),
};

// ---------------------------------------------------------------- principal / roles

export interface AuthInfo {
  kind: Principal['kind'];
  rule: RoleRule;
}

export function principalOf(res: Response): Principal {
  const p = res.locals.principal as Principal | undefined;
  if (!p) throw new MailError('unauthorized', 'A bearer token is required.');
  return p;
}

/** How the caller was authenticated (diagnose whoami). */
export function authInfoOf(res: Response): AuthInfo | null {
  return (res.locals.authInfo as AuthInfo | undefined) ?? null;
}

export function requireRole(role: Role): RequestHandler {
  return (_req, res, next) => {
    const p = res.locals.principal as Principal | undefined;
    if (!p) return refuse(res, 'unauthorized', 'A bearer token is required.', 'no principal (route outside the auth chain?)');
    if (ROLE_RANK[p.role] >= ROLE_RANK[role]) return next();
    refuse(res, 'forbidden', `This needs role ${role}.`, `role ${p.role} below ${role}`, callerLogId(p));
  };
}

export const UNRESTRICTED_ADMIN_MESSAGE = 'creating an account or changing where it connects needs an admin without an account restriction';

/**
 * Throws forbidden unless the principal is an admin WITHOUT an account allow list (accounts === null). Guards
 * everything that could point an account at another mailbox's credential (create, delete, host / port / username /
 * tls changes) or read across accounts. `message` defaults to the account-change wording.
 */
export function requireUnrestrictedAdmin(p: Principal, message: string = UNRESTRICTED_ADMIN_MESSAGE): void {
  if (p.role !== 'admin' || p.accounts !== null) throw new MailError('forbidden', message);
}

/** Throws forbidden when the principal's account allow list excludes the account. */
export function assertAccountAccess(p: Principal, accountId: string): void {
  if (!principalMayAccess(p, accountId)) throw new MailError('forbidden', 'This caller may not use this account.');
}

// ---------------------------------------------------------------- the gates

const IDENTITY_HEADER = (n: string): boolean => n.startsWith('x-authentik-') || n === 'x-litellm-api-key' || n === 'x-mailmanager-proxy-secret';

/** Identity headers of a gateway never reach anything (also done app-wide by src/mcp/endpoint.ts). */
export const stripApiIdentityHeaders: RequestHandler = (req, _res, next) => {
  for (const name of Object.keys(req.headers)) if (IDENTITY_HEADER(name)) delete req.headers[name];
  const raw = req.rawHeaders;
  for (let i = raw.length - 2; i >= 0; i -= 2) if (IDENTITY_HEADER(raw[i].toLowerCase())) raw.splice(i, 2);
  next();
};

export function configGate(config: Config): RequestHandler {
  return (_req, res, next) => {
    if (!config.errors.length) return next();
    refuse(res, 'not_configured', 'The service is not configured correctly; see the service log.', 'configuration has errors (see the startup line)');
  };
}

export function hostGate(allowedHosts: readonly string[]): RequestHandler {
  return (req, res, next) => {
    if (!allowedHosts.length) return next();
    const host = hostnameOf(String(req.headers.host ?? ''));
    if (host && allowedHosts.includes(host)) return next();
    refuse(res, 'forbidden', 'Host not allowed.', `host "${safe(req.headers.host ?? '', 100)}" not allowed (MAILMANAGER_PUBLIC_URL / MAILMANAGER_ALLOWED_HOSTS)`);
  };
}

/** The bearer check: `mm_…` → API key only; anything else → JWT only. Sets res.locals.principal / authInfo. */
export function authGate(auth: AuthConfig, verifier: TokenVerifier): RequestHandler {
  return async (req, res, next) => {
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer[ ]+([^\s]+)\s*$/i.exec(header) : null;
    if (!m) {
      refuse(res, 'unauthorized', 'A bearer token is required.', header ? 'Authorization header is not a Bearer token' : 'no bearer token');
      return;
    }
    const bearer = m[1];
    if (isApiKeyBearer(bearer)) {
      const p = matchApiKey(bearer, auth);
      if (!p) {
        refuse(res, 'unauthorized', 'The API key is not valid.', 'unknown API key');
        return;
      }
      res.locals.principal = p;
      res.locals.authInfo = { kind: 'api_key', rule: 'api_key' } satisfies AuthInfo;
      return next();
    }
    if (!auth.oidcConfigured) {
      refuse(res, 'unauthorized', 'The access token is not valid for this resource.', 'access token sent but OIDC is not configured (API keys only)');
      return;
    }
    let groupsRole: ReturnType<typeof roleFromGroups>;
    let principal: Principal | null;
    try {
      const t = await verifier.verify(bearer);
      principal = principalFromClaims(t.claims, auth);
      groupsRole = roleFromGroups(t.groups, auth);
      if (!principal || !groupsRole) {
        refuse(res, 'forbidden', 'Your account is not in a group that may use this service.', 'token in none of the configured groups', t.sub);
        return;
      }
    } catch (e) {
      const err = e instanceof TokenError ? e : new TokenError(401, 'invalid_token', 'token check failed');
      if (err.status === 503) {
        res.setHeader('Retry-After', '30');
        refuse(res, 'not_configured', 'The token keys cannot be read right now; try again shortly.', err.reason, err.who, err.whoVerified, true);
      } else if (err.status === 403) {
        refuse(res, 'forbidden', 'The access token lacks a required scope.', err.reason, err.who, err.whoVerified);
      } else {
        refuse(res, 'unauthorized', 'The access token is not valid for this resource.', err.reason, err.who, err.whoVerified);
      }
      return;
    }
    res.locals.principal = principal;
    res.locals.authInfo = { kind: 'user', rule: groupsRole.rule } satisfies AuthInfo;
    next();
  };
}

export function rateGate(limiter: RateLimiter, perMin: number): RequestHandler {
  return (_req, res, next) => {
    const p = principalOf(res);
    const wait = limiter.hit(p.sub);
    if (!wait) return next();
    res.setHeader('Retry-After', String(wait));
    refuse(res, 'rate_limited', `Rate limit exceeded; retry in ${wait} s.`, `rate limit ${perMin}/min exceeded`, callerLogId(p));
  };
}

/** JSON body, parsed only after auth. A non-JSON body on a POST / PATCH is refused; GET / DELETE ignore bodies. */
export function bodyGate(limitBytes: number): RequestHandler {
  const parser = express.json({ limit: limitBytes });
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE' || req.method === 'OPTIONS') return next();
    const len = Number(req.headers['content-length'] ?? 0);
    const chunked = !!req.headers['transfer-encoding'];
    if (!len && !chunked) { req.body = {}; return next(); }
    if (!req.is('application/json')) {
      refuse(res, 'invalid_argument', 'Content-Type must be application/json.', `Content-Type "${safe(req.headers['content-type'] ?? '(none)', 80)}" is not application/json`, callerLogId(principalOf(res)));
      return;
    }
    parser(req, res, err => {
      if (!err) { req.body ??= {}; return next(); }
      const e = err as { status?: number; type?: string };
      // The parser's message can quote the body: the log gets its type only
      if (e.status === 413) refuse(res, 'too_large', 'Request body too large.', `body over MAILMANAGER_BODY_LIMIT (${limitBytes} bytes)`, callerLogId(principalOf(res)));
      else refuse(res, 'invalid_argument', 'The request body is not valid JSON.', `invalid JSON body (${safe(e.type ?? 'parse error', 40)})`, callerLogId(principalOf(res)));
    });
  };
}

/** One access line per request: method, route template, status, ms, caller (callerLogId). Never query values. */
export function accessLog(): RequestHandler {
  return (req, res, next) => {
    const started = Date.now();
    let logged = false;
    const line = (): void => {
      if (logged) return;
      logged = true;
      const route = req.route?.path ? `${req.baseUrl}${String(req.route.path)}` : '(unmatched)';
      const p = res.locals.principal as Principal | undefined;
      const ms = Date.now() - started;
      const slow = isSlow(ms);
      // a 5xx or a slow request is a warn line (same fields), so LOG_LEVEL=warn still shows it
      log.api[res.statusCode >= 500 || slow ? 'warn' : 'info']('request', {
        method: safe(req.method, 10), route, status: res.statusCode, ms,
        ...(p ? { caller: callerLogId(p), kind: p.kind } : {}),
        ...(slow ? { slow: true } : {}),
      });
    };
    res.on('finish', line);
    res.on('close', line);
    next();
  };
}

// ---------------------------------------------------------------- downloads

/** An ASCII-only, path-free, quote-free file name for Content-Disposition (sender-controlled input). */
export function safeFilename(name: string | null | undefined, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const base = String(name ?? '').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"';\\]/g, '').trim();
  const ascii = base.replace(/[^A-Za-z0-9._ ()+-]/g, '_').replace(/^\.+/, '').slice(0, 150);
  return ascii || fallback;
}

/** Sends bytes as a download: never rendered inline, never sniffed. */
export function sendDownload(res: Response, bytes: Buffer, contentType: string, filename: string, sha256?: string): void {
  res.status(200);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'no-store');
  if (sha256 && /^[0-9a-f]{64}$/.test(sha256)) res.setHeader('X-Content-SHA256', sha256);
  res.setHeader('Content-Length', String(bytes.length));
  res.end(bytes);
}
