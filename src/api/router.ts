/**
 * The /api/v1 router (docs/SCOPE.md §6): the gate chain, then the routes.
 *
 *   access line · strip identity headers · configuration check (503) · Host allow list (403) ·
 *   authenticator (401 / 403 / 503) · rate limit (429) · JSON body (parsed only after auth) · routes (requireRole
 *   each) · JSON 404 for an unknown /api path.
 *
 * The authenticator is a parameter: by default the bearer gate (authGate: API key or OAuth access token). The web UI
 * mounts the SAME router a second time at /ui/api/v1 with its forward-auth gate instead (src/ui/gate.ts); no route
 * code is duplicated, and bearer tokens are not accepted there.
 *
 * Rules routes come from src/rules/routes.ts (registerRuleRoutes), webhook routes from src/webhooks/routes.ts
 * (registerWebhookRoutes), diagnose routes from src/diagnose/routes.ts (registerDiagnoseRoutes); all get this router,
 * already behind the auth chain.
 */
import express, { type RequestHandler, type Router } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import { createTokenVerifier } from '../auth/token.js';
import { RateLimiter } from '../auth/rate-limit.js';
import { registerRuleRoutes } from '../rules/routes.js';
import { registerDiagnoseRoutes } from '../diagnose/routes.js';
import { registerWebhookRoutes } from '../webhooks/routes.js';
import { MailError, type Deps } from '../types.js';
import { accessLog, authGate, expressErrorHandler, bodyGate, configGate, hostGate, rateGate, sendError, stripApiIdentityHeaders } from './http.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { registerMailRoutes } from './routes/mail.js';
import { registerStatusRoutes } from './routes/status.js';

export const API_PREFIX = '/api/v1';

export interface ApiRouterOptions {
  /** JWKS key source override (tests). */
  keys?: JWTVerifyGetKey;
  now?: () => number;
  /**
   * Builds res.locals.principal (and authInfo) or refuses. Default: the bearer gate. The UI passes its forward-auth
   * gate (src/ui/gate.ts).
   */
  authenticate?: RequestHandler;
}

export function createApiRouter(deps: Deps, opts: ApiRouterOptions = {}): Router {
  const { config } = deps;
  const router = express.Router({ caseSensitive: true, strict: false });
  const limiter = new RateLimiter(config.api.rateLimitPerMin, opts.now);

  router.use(accessLog());
  router.use(stripApiIdentityHeaders);
  router.use(configGate(config));
  router.use(hostGate(config.api.allowedHosts));
  router.use(opts.authenticate ?? authGate(config.auth, createTokenVerifier(config.auth, { keys: opts.keys, now: opts.now })));
  router.use(rateGate(limiter, config.api.rateLimitPerMin));
  router.use(bodyGate(config.api.bodyLimitBytes));

  registerStatusRoutes(router, deps);
  registerAccountRoutes(router, deps);
  registerMailRoutes(router, deps);
  registerRuleRoutes(router, deps);
  registerWebhookRoutes(router, deps);
  registerDiagnoseRoutes(router, deps);

  router.use((_req, res) => {
    sendError(res, new MailError('not_found', 'No such API path.'));
  });
  router.use(expressErrorHandler);
  return router;
}
