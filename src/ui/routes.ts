/**
 * The web UI (docs/UI.md, SCOPE §16): registerUi(app, deps). Off by default (MAILMANAGER_UI_ENABLED): disabled,
 * nothing is mounted and every /ui path falls through to the app's JSON 404.
 *
 * Enabled, /ui is one router, in this order:
 *   browser headers (CSP, nosniff, no-referrer; on EVERY /ui response) · captureForwardAuth (reads the proxy secret +
 *   X-Authentik-* headers, then removes them and any Authorization header) · UI configuration check (503 with
 *   uiErrors) · Host allow list (403) · proxy secret required (401) ·
 *     GET /ui/ (the HTML shell) · GET /ui/assets/<file> (fixed allow list, held in memory) · GET /ui/me ·
 *     ALL /ui/api/v1/* = cross-site check on every non-GET (403) → POST /ui/api/v1/client-errors (any signed-in
 *     user, src/diagnose/client-errors.ts) → THE /api/v1 router (createApiRouter) with the
 *     forward-auth authenticator (uiAuthGate) in place of the bearer gate ·
 *   JSON 404.
 *
 * The files are read once at registration from ./public (src/ui/public; the build copies it to dist/ui/public); a
 * request only picks a name from the allow list, so there is no path to traverse and no directory listing.
 */
import { readFileSync } from 'node:fs';
import express, { type Application, type RequestHandler } from 'express';
import { createApiRouter } from '../api/router.js';
import { accessLog, asyncRoute, expressErrorHandler, hostGate, principalOf, refuse, sendError } from '../api/http.js';
import { log } from '../log.js';
import { MailError, type Deps } from '../types.js';
import { captureForwardAuth, requireProxySecret, uiAuthGate } from './gate.js';
import { registerClientErrors } from '../diagnose/client-errors.js';

export const UI_PREFIX = '/ui';
export const UI_CSRF_HEADER = 'x-requested-with';
export const UI_CSRF_VALUE = 'mailmanager-ui';

export const UI_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Every file the UI serves: name under /ui/assets/ → content type. index.html is served at /ui/ only. */
export const UI_ASSETS: Readonly<Record<string, string>> = {
  'app.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'api.js': 'text/javascript; charset=utf-8',
  'dom.js': 'text/javascript; charset=utf-8',
  'route.js': 'text/javascript; charset=utf-8',
  'page-accounts.js': 'text/javascript; charset=utf-8',
  'page-mail.js': 'text/javascript; charset=utf-8',
  'page-rules.js': 'text/javascript; charset=utf-8',
  'page-admin.js': 'text/javascript; charset=utf-8',
  'page-webhooks.js': 'text/javascript; charset=utf-8',
  // Icons and the header mark (docs/logo, built by scripts/build-logo.ts)
  'favicon.svg': 'image/svg+xml',
  'favicon-32.png': 'image/png',
  'apple-touch-icon.png': 'image/png',
  'mark-small.svg': 'image/svg+xml',
  'mark-small-dark.svg': 'image/svg+xml',
};
export const UI_HTML = 'index.html';

const PUBLIC_DIR = new URL('./public/', import.meta.url);

export interface UiOptions {
  now?: () => number;
}

function loadFiles(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const name of [UI_HTML, ...Object.keys(UI_ASSETS)]) {
    try {
      files.set(name, readFileSync(new URL(name, PUBLIC_DIR)));
    } catch (e) {
      log.app.error('UI file missing from the build', { file: name, error: e instanceof Error ? e.name : 'error' });
    }
  }
  return files;
}

/** CSP, nosniff and no-referrer on every /ui response (pages, assets, API replies, refusals). */
const browserHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader('Content-Security-Policy', UI_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
};

function originOf(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

/**
 * Cross-site request check of /ui/api: every request other than GET / HEAD must carry
 * `X-Requested-With: mailmanager-ui` AND an Origin (or, without one, a Referer) whose origin equals
 * MAILMANAGER_PUBLIC_URL. Without a public URL every such request is refused (fail closed).
 */
export function csrfGate(publicUrl: string): RequestHandler {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (req.headers[UI_CSRF_HEADER] !== UI_CSRF_VALUE) {
      refuse(res, 'forbidden', 'Cross-site request refused.', 'UI change without X-Requested-With: mailmanager-ui');
      return;
    }
    const origin = typeof req.headers.origin === 'string' ? originOf(req.headers.origin)
      : typeof req.headers.referer === 'string' ? originOf(req.headers.referer) : null;
    if (!publicUrl || !origin || origin !== publicUrl) {
      refuse(res, 'forbidden', 'Cross-site request refused.', publicUrl ? 'UI change from a foreign or missing Origin' : 'UI change refused: MAILMANAGER_PUBLIC_URL is not set');
      return;
    }
    next();
  };
}

export function registerUi(app: Application, deps: Deps, opts: UiOptions = {}): void {
  const { config } = deps;
  if (!config.ui.enabled) return;
  const files = loadFiles();
  const router = express.Router({ caseSensitive: true, strict: false });

  router.use(browserHeaders);
  router.use(captureForwardAuth(config.ui));
  router.use((_req, res, next) => {
    if (!config.uiErrors.length) return next();
    refuse(res, 'not_configured', 'The web UI is not configured correctly; see the service log.', 'UI configuration has errors (see the startup line)');
  });
  router.use(hostGate(config.api.allowedHosts));
  router.use(requireProxySecret);

  const send = (name: string, type: string, cache: string): RequestHandler => (_req, res) => {
    const body = files.get(name);
    if (!body) return sendError(res, new MailError('not_configured', 'The web UI files are missing from this build; see the service log.'));
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', cache);
    res.end(body);
  };

  router.get('/', accessLog(), send(UI_HTML, 'text/html; charset=utf-8', 'no-store'));
  router.get('/assets/:file', accessLog(), (req, res, next) => {
    const name = String(req.params.file ?? '');
    const type = Object.hasOwn(UI_ASSETS, name) ? UI_ASSETS[name] : undefined;
    if (!type) return sendError(res, new MailError('not_found', 'No such file.'));
    send(name, type, 'no-cache')(req, res, next);
  });

  // Who am I (the header line): the signed-in user's own name and role
  router.get('/me', accessLog(), uiAuthGate(config.auth), asyncRoute((_req, res) => {
    const p = principalOf(res);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ name: p.name, role: p.role, sub: p.sub, accounts: p.accounts });
  }));

  router.use('/api/v1', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.use('/api/v1', csrfGate(config.api.publicUrl));
  // the UI's own script errors into the error log (closed fields only, tiny quota; src/diagnose/client-errors.ts)
  registerClientErrors(router, deps, UI_ASSETS, uiAuthGate(config.auth), opts.now);
  router.use('/api/v1', createApiRouter(deps, { now: opts.now, authenticate: uiAuthGate(config.auth) }));

  router.use((_req, res) => {
    sendError(res, new MailError('not_found', 'No such path.'));
  });
  router.use(expressErrorHandler);

  app.use(UI_PREFIX, router);
}
