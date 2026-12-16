/**
 * The MCP endpoint (POST /mcp) and its OAuth protected-resource metadata (RFC 9728). Off by default
 * (MAILMANAGER_MCP_ENABLED): disabled, registerMcp registers nothing and the paths fall through to the app's 404.
 *
 * POST /mcp, in this order: method (POST only, else 405) · Host (host of MAILMANAGER_MCP_RESOURCE_URL or the MCP
 * allowed hosts, else 403: DNS-rebinding defence) · Origin (absent = server-to-server, fine; present and not in
 * MAILMANAGER_MCP_ALLOWED_ORIGINS = 403) · bearer token (an API key `mm_…` is refused 401: MCP takes OAuth access
 * tokens only; else PLATFORM's shared verifier with the MCP audience / scope: 401 / 403 insufficient_scope / 503
 * JWKS unreachable) · role (principalFromClaims: a token that maps to no role is refused 403) · user group
 * (MAILMANAGER_MCP_USER_GROUP, 403) · per-caller rate limit (429) · JSON body (MAILMANAGER_MCP_BODY_LIMIT, parsed
 * only AFTER auth) · the SDK's createMcpHandler (stateless, one server per request; the 2025 `initialize`
 * handshake served statelessly by its legacy fallback). Every refusal: one `mcp` log line with the reason (never
 * the token); every call that gets through: one access line (rpc, tool, status, outcome, ms, user).
 *
 * stripIdentityHeaders (mounted first by src/app.ts, on every path except the UI's /ui/*): X-Authentik-*,
 * x-litellm-api-key and X-MailManager-Proxy-Secret headers are removed before anything reads them; on /mcp the
 * bearer token is the only identity.
 *
 * The metadata document and the WWW-Authenticate URL are built from the configured resource URL only, never from
 * the Host header.
 */
import express from 'express';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { JWTVerifyGetKey } from 'jose';
import { createTokenVerifier, TokenError } from '../auth/token.js';
import { isApiKeyBearer, principalFromClaims } from '../auth/principal.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { callerLogId, log, safe } from '../log.js';
import type { Deps, McpConfig, Principal } from '../types.js';
import { ALL_TOOLS } from '../tools/index.js';
import { groupRefusal, wwwAuthenticate, type McpAuthExtra } from './auth.js';
import { validateTools, type AnyTool } from './registry.js';
import { createMcpServer, SERVER_TITLE } from './server.js';

export const MCP_PATH = '/mcp';
export const METADATA_PATH = '/.well-known/oauth-protected-resource';
export const STANDARD_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;

/**
 * Headers a gateway or forward-auth proxy may add; never trusted, removed on every path. Includes the UI's proxy
 * secret header (docs/UI.md): outside /ui nothing may see it either.
 */
export function isIdentityHeader(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith('x-authentik-') || n === 'x-litellm-api-key' || n === 'x-mailmanager-proxy-secret';
}

/**
 * The web UI's paths (/ui, /ui/…; case-insensitive like Express's own mount matching). Only there are the identity
 * headers left in place by stripIdentityHeaders: the UI router (src/ui/routes.ts) reads them behind the proxy-secret
 * check and then removes them itself. With the UI off nothing is mounted there and nothing reads them.
 */
export function isUiPath(path: string): boolean {
  return /^\/ui(?:\/|$)/i.test(path);
}

/** Mounted first on the whole app: identity headers of a gateway never reach anything (the UI paths strip their own). */
export const stripIdentityHeaders: RequestHandler = (req, _res, next) => {
  if (isUiPath(req.path)) return next();
  for (const name of Object.keys(req.headers)) {
    if (isIdentityHeader(name)) delete req.headers[name];
  }
  const raw = req.rawHeaders;
  for (let i = raw.length - 2; i >= 0; i -= 2) {
    if (isIdentityHeader(raw[i])) raw.splice(i, 2);
  }
  next();
};

export function protectedResourceMetadata(cfg: McpConfig): Record<string, unknown> {
  const scopes = [...new Set([...STANDARD_SCOPES, ...(cfg.requiredScope ? [cfg.requiredScope] : [])])];
  return {
    resource: cfg.resourceUrl,
    authorization_servers: [cfg.issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ['header'],
    resource_name: SERVER_TITLE,
  };
}

export function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const i = h.lastIndexOf(':');
  return i >= 0 && h.indexOf(':') === i ? h.slice(0, i) : h;
}

function originAllowed(origin: string, allowed: string[]): boolean {
  let o: URL;
  try { o = new URL(origin); } catch { return false; }
  return allowed.some(a => {
    if (a.includes('://')) {
      try { return new URL(a).origin === o.origin; } catch { return false; }
    }
    return a.toLowerCase() === o.hostname.toLowerCase();
  });
}

export function jsonError(res: Response, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  res.status(status);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Cache-Control', 'no-store');
  res.json(body);
}

/** One refusal line: status + reason (+ the caller's VERIFIED `sub`, src/log.ts callerLogId; an unverified claim is never logged). */
export function noteRefusal(status: number, rawReason: string, who: string | null, whoVerified = true): void {
  const reason = safe(rawReason, 400);
  const fields: Record<string, unknown> = { status, reason };
  if (who && whoVerified) fields.caller = safe(who, 100);
  if (status >= 500) log.mcp.error('request refused', fields); else log.mcp.warn('request refused', fields);
}

export interface McpOptions {
  /** JWKS key source override (tests). */
  keys?: JWTVerifyGetKey;
  /** Tool set override (tests). */
  tools?: readonly AnyTool[];
  now?: () => number;
}

export interface McpHandle {
  /** false: MCP is off (nothing registered) or the configuration has errors (the paths answer 503). */
  active: boolean;
  close: () => Promise<void>;
}

type AuthedRequest = Request & { auth?: AuthInfo };

/** Registers the endpoint; nothing when MCP is off; a 503 answer on its paths when the configuration has errors. */
export function registerMcp(app: express.Application, deps: Deps, opts: McpOptions = {}): McpHandle {
  const config = deps.config;
  const cfg = config.mcp;
  if (!cfg.enabled) return { active: false, close: async () => undefined };
  // Fail closed at startup: a tool naming an unknown group (or a wrong kind) never serves
  validateTools(opts.tools ?? ALL_TOOLS);
  const problems = [...config.errors, ...config.mcpErrors];
  if (problems.length) {
    log.app.error('MCP endpoint NOT available, /mcp answers 503', { problems });
    const unavailable = (_req: Request, res: Response): void => {
      noteRefusal(503, 'configuration incomplete (see the startup line)', null);
      jsonError(res, 503, { error: 'temporarily_unavailable', error_description: 'The MCP endpoint is not configured correctly; see the service log.' });
    };
    app.all([MCP_PATH, METADATA_PATH, `${METADATA_PATH}/{*rest}`], unavailable);
    return { active: false, close: async () => undefined };
  }

  const verifier = createTokenVerifier({
    issuer: cfg.issuer, jwksUrl: cfg.jwksUrl, audience: cfg.audience, alsoAudiences: cfg.alsoAudiences, allowedAlgs: cfg.allowedAlgs,
    clockSkewSec: cfg.clockSkewSec, requiredScope: cfg.requiredScope,
  }, { keys: opts.keys, now: opts.now });
  const limiter = new RateLimiter(cfg.rateLimitPerMin, opts.now);
  const allowedHosts = [new URL(cfg.resourceUrl).hostname.toLowerCase(), ...cfg.allowedHosts.map(hostnameOf)];

  // ---- metadata (public, GET / HEAD)
  let resourcePath = '';
  try { resourcePath = new URL(cfg.resourceUrl).pathname.replace(/\/+$/, ''); } catch { /* checked by config */ }
  const metadataPaths = [...new Set([METADATA_PATH, `${METADATA_PATH}${cfg.resourcePath || resourcePath}`, `${METADATA_PATH}${MCP_PATH}`])];
  const metadata = protectedResourceMetadata(cfg);
  app.options(metadataPaths, (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.status(204).end();
  });
  app.get(metadataPaths, (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(metadata);
  });
  app.all(metadataPaths, (req, res) => {
    noteRefusal(405, `method ${safe(req.method, 10)} not allowed on the metadata document`, null);
    jsonError(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
  });

  // ---- the MCP handler (one fresh server per request; legacy 2025 traffic served statelessly)
  const handler = createMcpHandler(ctx => {
    const extra = ctx.authInfo?.extra as McpAuthExtra | undefined;
    if (!extra?.principal) throw new Error('MCP request without a verified caller');
    return createMcpServer({ principal: extra.principal, deps, trace: extra.trace, tools: opts.tools });
  }, {
    legacy: 'stateless',
    onerror: e => log.mcp.warn('request rejected by the MCP layer', { error: e.name }),
  });
  const node = toNodeHandler(handler, { maxRequestBodySize: cfg.bodyLimitBytes, onerror: e => log.mcp.error('MCP handler failed', { error: e.name }) });

  const methodGate: RequestHandler = (req, res, next) => {
    if (req.method === 'POST') return next();
    noteRefusal(405, `method ${safe(req.method, 10)} not allowed (POST only; this endpoint is stateless)`, null);
    jsonError(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { Allow: 'POST' });
  };

  const hostGate: RequestHandler = (req, res, next) => {
    const host = hostnameOf(String(req.headers.host ?? ''));
    if (host && allowedHosts.includes(host)) return next();
    noteRefusal(403, `host "${safe(req.headers.host ?? '', 100)}" not allowed (allowed: ${allowedHosts.join(', ')})`, null);
    jsonError(res, 403, { error: 'forbidden', error_description: 'Host not allowed' });
  };

  const originGate: RequestHandler = (req, res, next) => {
    const origin = req.headers.origin;
    if (origin === undefined || originAllowed(String(origin), cfg.allowedOrigins)) return next();
    noteRefusal(403, `origin "${safe(origin, 100)}" not allowed (MAILMANAGER_MCP_ALLOWED_ORIGINS)`, null);
    jsonError(res, 403, { error: 'forbidden', error_description: 'Origin not allowed' });
  };

  const authGate: RequestHandler = async (req, res, next) => {
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer[ ]+([^\s]+)\s*$/i.exec(header) : null;
    if (!m) {
      noteRefusal(401, header ? 'Authorization header is not a Bearer token' : 'no bearer token', null);
      jsonError(res, 401, { error: 'unauthorized', error_description: 'A bearer access token is required.' }, { 'WWW-Authenticate': wwwAuthenticate(cfg, null) });
      return;
    }
    const bearer = m[1];
    if (isApiKeyBearer(bearer)) {
      noteRefusal(401, 'API keys are not accepted on /mcp (OAuth access tokens only)', null);
      jsonError(res, 401, { error: 'invalid_token', error_description: 'API keys are not accepted here; sign in with OAuth.' }, { 'WWW-Authenticate': wwwAuthenticate(cfg, 'invalid_token') });
      return;
    }
    let principal: Principal | null;
    try {
      const verified = await verifier.verify(bearer);
      principal = principalFromClaims(verified.claims, config.auth);
    } catch (e) {
      const err = e instanceof TokenError ? e : new TokenError(401, 'invalid_token', 'token check failed');
      noteRefusal(err.status, err.reason, err.who, err.whoVerified);
      if (err.status === 503) {
        jsonError(res, 503, { error: 'temporarily_unavailable', error_description: 'The token keys cannot be read right now; try again shortly.' }, { 'Retry-After': '30' });
      } else {
        const code = err.oauthError === 'insufficient_scope' ? 'insufficient_scope' : 'invalid_token';
        jsonError(res, err.status, {
          error: code,
          error_description: code === 'insufficient_scope' ? `The token lacks the scope ${cfg.requiredScope || 'this resource needs'}.` : 'The access token is not valid for this resource.',
        }, { 'WWW-Authenticate': wwwAuthenticate(cfg, code) });
      }
      return;
    }
    if (!principal) {
      noteRefusal(403, 'token maps to no role (not in a configured MAILMANAGER_GROUP_* group)', null);
      jsonError(res, 403, { error: 'forbidden', error_description: 'Your account is not allowed to use this service.' });
      return;
    }
    const refusal = groupRefusal(principal, cfg.userGroup);
    if (refusal) {
      noteRefusal(403, refusal, callerLogId(principal));
      jsonError(res, 403, { error: 'forbidden', error_description: 'Your account is not allowed to use this endpoint.' });
      return;
    }
    const extra: McpAuthExtra = { principal, trace: {} };
    let resource: URL | undefined;
    try { resource = new URL(cfg.resourceUrl); } catch { resource = undefined; }
    (req as AuthedRequest).auth = {
      token: bearer,
      clientId: principal.clientId,
      scopes: principal.scopes,
      ...(resource ? { resource } : {}),
      extra,
    } as AuthInfo;
    res.locals.mcpUser = callerLogId(principal);
    next();
  };

  const rateGate: RequestHandler = (req, res, next) => {
    const extra = (req as AuthedRequest).auth?.extra as McpAuthExtra;
    const wait = limiter.hit(extra.principal.sub);
    if (!wait) return next();
    noteRefusal(429, `rate limit ${cfg.rateLimitPerMin}/min exceeded`, callerLogId(extra.principal));
    jsonError(res, 429, { jsonrpc: '2.0', error: { code: -32000, message: `Rate limit exceeded; retry in ${wait} s.` }, id: null }, { 'Retry-After': String(wait) });
  };

  const jsonParser = express.json({ limit: cfg.bodyLimitBytes });
  const bodyGate: RequestHandler = (req, res, next) => {
    jsonParser(req, res, err => {
      const user = (res.locals.mcpUser as string | undefined) ?? null;
      if (!err) {
        if (req.body !== undefined) return next();
        const json = req.is('application/json');
        noteRefusal(json ? 400 : 415, json ? 'empty body' : `Content-Type "${safe(req.headers['content-type'] ?? '(none)', 80)}" is not application/json`, user);
        jsonError(res, json ? 400 : 415, { jsonrpc: '2.0', error: { code: json ? -32700 : -32600, message: json ? 'Parse error.' : 'Content-Type must be application/json.' }, id: null });
        return;
      }
      const e = err as { status?: number; type?: string };
      const status = e.status === 413 ? 413 : e.status === 415 ? 415 : 400;
      // The parser's message can quote the body: the log gets its type only
      const reason = status === 413 ? `body over MAILMANAGER_MCP_BODY_LIMIT (${cfg.bodyLimit})` : status === 415 ? `unsupported body encoding or charset (${safe(e.type ?? 'unknown', 40)})` : `invalid JSON body (${safe(e.type ?? 'parse error', 40)})`;
      noteRefusal(status, reason, user);
      jsonError(res, status, { jsonrpc: '2.0', error: { code: status === 400 ? -32700 : -32600, message: status === 413 ? 'Request body too large.' : status === 415 ? 'Unsupported body encoding or charset.' : 'Parse error.' }, id: null });
    });
  };

  const serve = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const started = Date.now();
    const extra = (req as AuthedRequest).auth?.extra as McpAuthExtra;
    const body = req.body as { method?: unknown; params?: { name?: unknown } } | unknown[] | undefined;
    const rpc = Array.isArray(body) ? 'batch' : typeof body?.method === 'string' ? safe(body.method, 60) : '?';
    const askedTool = !Array.isArray(body) && rpc === 'tools/call' && typeof body?.params?.name === 'string' ? safe(body.params.name, 60) : null;
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    let logged = false;
    const access = (): void => {
      if (logged) return;
      logged = true;
      const t = extra.trace;
      const tool = t.tool ?? askedTool;
      log.mcp.info('request', {
        rpc, ...(tool ? { tool } : {}), status: res.statusCode,
        outcome: t.outcome ?? (askedTool ? 'not run (unknown tool or invalid arguments)' : null),
        ...(t.code ? { code: t.code } : {}), ms: Date.now() - started, caller: callerLogId(extra.principal), role: extra.principal.role,
      });
    };
    res.on('finish', access);
    res.on('close', access);
    try {
      await node(req as never, res as never, body);
    } catch (e) {
      next(e);
    }
  };

  app.all(MCP_PATH, methodGate, hostGate, originGate, authGate, rateGate, bodyGate, serve);
  log.app.info('MCP endpoint on POST /mcp', {
    resource: cfg.resourceUrl, issuer: cfg.issuer, audience: [cfg.audience, ...cfg.alsoAudiences], scope: cfg.requiredScope || null, algs: cfg.allowedAlgs,
    hosts: allowedHosts, group: cfg.userGroup || null, rate_per_min: cfg.rateLimitPerMin,
  });
  return { active: true, close: () => handler.close() };
}
