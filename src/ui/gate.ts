/**
 * The web UI's forward-auth identity (docs/UI.md, SCOPE §16).
 *
 * The UI is reached through Traefik WITH the Authentik forward-auth middleware, which adds X-Authentik-Username,
 * X-Authentik-Groups (pipe-separated) and X-Authentik-Uid. A forged header would be an identity, so the headers are
 * believed ONLY when the request also carries X-MailManager-Proxy-Secret equal to MAILMANAGER_UI_PROXY_SECRET
 * (SHA-256 digests compared in constant time). Traefik adds that header on the UI router only and blanks it on
 * every other router.
 *
 * captureForwardAuth reads the headers once, records the outcome in res.locals, then REMOVES the proxy secret, every
 * identity header and any Authorization header from the request (headers and rawHeaders), so nothing downstream
 * sees them. uiAuthGate is the authenticator of the /ui/api/v1 mirror of the API router: it turns the captured
 * identity into a Principal (kind user, sub `ui:<uid>`, role from MAILMANAGER_GROUP_* via roleFromGroups, no
 * account allow list) or refuses 401 / 403.
 *
 * Logged: the reason and, for a verified identity, its sub only (callerLogId). Never the secret, a user name or a
 * group list.
 */
import crypto from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { roleFromGroups } from '../auth/principal.js';
import { isIdentityHeader } from '../mcp/endpoint.js';
import { refuse, type AuthInfo } from '../api/http.js';
import type { AuthConfig, Principal, UiConfig } from '../types.js';

export const PROXY_SECRET_HEADER = 'x-mailmanager-proxy-secret';
export const UI_SUB_PREFIX = 'ui:';

export interface UiIdentity {
  username: string;
  uid: string;
  groups: string[];
}

interface UiLocals {
  uiProxyOk?: boolean;
  uiIdentity?: UiIdentity | null;
}

const MAX_GROUPS = 200;
const MAX_LABEL = 256;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const UID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;

function headerValue(req: Request, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim();
}

/** Authentik's group header: the pipe is the ONLY separator (group names may contain commas). */
export function parseGroupsHeader(raw: string): string[] {
  if (!raw) return [];
  return [...new Set(raw.split('|').map(g => g.trim()).filter(g => g.length > 0 && g.length <= MAX_LABEL && !CONTROL.test(g)))].slice(0, MAX_GROUPS);
}

/** Constant-time check of the presented proxy secret against the configured digest ('' = never matches). */
export function proxySecretMatches(presented: string, digestHex: string): boolean {
  if (!presented || !/^[0-9a-f]{64}$/.test(digestHex)) return false;
  const want = Buffer.from(digestHex, 'hex');
  const got = crypto.createHash('sha256').update(presented, 'utf8').digest();
  return crypto.timingSafeEqual(want, got);
}

/** The UI principal's sub: `ui:<uid>`; without a usable uid, a digest of the user name (never the name itself). */
export function uiSub(identity: Pick<UiIdentity, 'username' | 'uid'>): string {
  if (UID_RE.test(identity.uid)) return `${UI_SUB_PREFIX}${identity.uid}`;
  return `${UI_SUB_PREFIX}user-${crypto.createHash('sha256').update(identity.username, 'utf8').digest('hex').slice(0, 16)}`;
}

function stripForwardedIdentity(req: Request): void {
  const drop = (n: string): boolean => isIdentityHeader(n) || n.toLowerCase() === 'authorization';
  for (const name of Object.keys(req.headers)) if (drop(name)) delete req.headers[name];
  const raw = req.rawHeaders;
  for (let i = raw.length - 2; i >= 0; i -= 2) if (drop(raw[i])) raw.splice(i, 2);
}

/** First layer of the UI router: records { uiProxyOk, uiIdentity } and removes the headers it read. */
export function captureForwardAuth(cfg: UiConfig): RequestHandler {
  return (req, res, next) => {
    const locals = res.locals as UiLocals;
    const ok = proxySecretMatches(headerValue(req, PROXY_SECRET_HEADER), cfg.proxySecretSha256);
    locals.uiProxyOk = ok;
    locals.uiIdentity = null;
    if (ok) {
      const username = headerValue(req, 'x-authentik-username');
      if (username && username.length <= MAX_LABEL && !CONTROL.test(username)) {
        locals.uiIdentity = {
          username,
          uid: headerValue(req, 'x-authentik-uid'),
          groups: parseGroupsHeader(headerValue(req, 'x-authentik-groups')),
        };
      }
    }
    stripForwardedIdentity(req);
    next();
  };
}

/** Every /ui path needs the proxy secret (a request that bypassed Traefik gets nothing, not even the page). */
export const requireProxySecret: RequestHandler = (_req, res, next) => {
  if ((res.locals as UiLocals).uiProxyOk === true) return next();
  refuse(res, 'unauthorized', 'This request did not come through the sign-in proxy; reload the page.', 'UI request without a valid proxy secret');
};

/** The Principal of a captured UI identity, or null when its groups give no role. */
export function principalFromUiIdentity(identity: UiIdentity, auth: AuthConfig): { principal: Principal; authInfo: AuthInfo } | null {
  const r = roleFromGroups(identity.groups, auth);
  if (!r) return null;
  return {
    principal: {
      kind: 'user',
      name: identity.username,
      sub: uiSub(identity),
      role: r.role,
      groups: [...identity.groups],
      scopes: [],
      clientId: 'ui',
      accounts: null,
    },
    authInfo: { kind: 'user', rule: r.rule },
  };
}

/** The authenticator of the /ui/api/v1 mirror (createApiRouter's `authenticate`) and of GET /ui/me. */
export function uiAuthGate(auth: AuthConfig): RequestHandler {
  return (_req, res, next) => {
    const locals = res.locals as UiLocals;
    if (locals.uiProxyOk !== true) {
      refuse(res, 'unauthorized', 'This request did not come through the sign-in proxy; reload the page.', 'UI request without a valid proxy secret');
      return;
    }
    const identity = locals.uiIdentity;
    if (!identity) {
      refuse(res, 'unauthorized', 'No signed-in user on this request; reload the page.', 'UI request without a forward-auth user');
      return;
    }
    const built = principalFromUiIdentity(identity, auth);
    if (!built) {
      refuse(res, 'forbidden', 'Your account is not in a group that may use this service.', 'UI user in none of the configured groups', uiSub(identity));
      return;
    }
    res.locals.principal = built.principal;
    res.locals.authInfo = built.authInfo;
    next();
  };
}
