/**
 * The HTTP app (docs/SCOPE.md §14), mounted in this order:
 *   stripIdentityHeaders (every path except /ui/*) → requestIdMiddleware (X-Request-Id in, out and on every log
 *   line, src/diagnose/context.ts) → GET /healthz (public, says nothing private) → registerUi
 *   (only when MAILMANAGER_UI_ENABLED; its own first layer reads the forward-auth headers behind the proxy secret,
 *   then removes them) → registerMcp (only when MAILMANAGER_MCP_ENABLED) → the /api/v1 router → JSON 404.
 */
import express from 'express';
import type { JWTVerifyGetKey } from 'jose';
import { buildInfo } from './build-info.js';
import { registerMcp, stripIdentityHeaders } from './mcp/endpoint.js';
import { API_PREFIX, createApiRouter } from './api/router.js';
import { expressErrorHandler, sendError } from './api/http.js';
import { switches } from './api/routes/status.js';
import { registerUi } from './ui/routes.js';
import { requestIdMiddleware } from './diagnose/context.js';
import { MailError, type Deps } from './types.js';

export interface AppOptions {
  /** JWKS key source override (tests); used by the REST and the MCP token checks. */
  keys?: JWTVerifyGetKey;
  now?: () => number;
  /** Passed through to registerMcp as its options (merged with keys / now). */
  mcp?: Record<string, unknown>;
}

export interface AppHandle {
  app: express.Application;
  /** Closes what the app opened (the MCP handler); not the deps. */
  close: () => Promise<void>;
}

export function createApp(deps: Deps, opts: AppOptions = {}): AppHandle {
  const { config } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.set('query parser', 'simple');
  app.use(stripIdentityHeaders);
  app.use(requestIdMiddleware);

  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok', ...buildInfo(), source: config.sourceUrl, configured: config.errors.length === 0, switches: switches(config) });
  });

  registerUi(app, deps, { now: opts.now });

  let mcpClose: () => Promise<void> = async () => undefined;
  if (config.mcp.enabled) {
    const mcpOpts = { ...(opts.mcp ?? {}), ...(opts.keys ? { keys: opts.keys } : {}), ...(opts.now ? { now: opts.now } : {}) };
    const handle = registerMcp(app, deps, mcpOpts);
    mcpClose = handle.close;
  }

  app.use(API_PREFIX, createApiRouter(deps, { keys: opts.keys, now: opts.now }));

  app.use((_req, res) => {
    sendError(res, new MailError('not_found', 'No such path.'));
  });
  app.use(expressErrorHandler);

  return { app, close: () => mcpClose() };
}
