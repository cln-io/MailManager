/**
 * Local check of an OAuth access token (JWT, verified against the provider's JWKS; never forwarded anywhere).
 * Generic: REST (src/api/) and MCP (src/mcp/) build one verifier each, with their own audience and scope.
 *
 * Checks, in this order, each refusal with its own reason (logged by the caller, never the token):
 *   compact JWS (3 parts) · alg in the allow list (never HS* / none) · exact `iss` (before the signature, so a
 *   token of another provider says "issuer mismatch") · signature with the key of `kid` (cached JWKS;
 *   unreachable = 503) · `aud` contains the audience · `exp` / `nbf` with the clock skew · non-empty `sub` ·
 *   access-token shape (`scope` and `azp` present: an ID token has neither) · required scope (403).
 * Role mapping is NOT done here: src/auth/principal.ts turns the verified claims into a Principal.
 */
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export { matchApiKey, principalFromClaims, roleFromGroups } from './principal.js';

/** What one verifier checks. AuthConfig (REST) and McpConfig (MCP) both carry these fields. */
export interface OidcCheck {
  issuer: string;
  jwksUrl: string;
  audience: string;
  /** More accepted audiences: `aud` must contain `audience` or one of these. */
  alsoAudiences?: string[];
  allowedAlgs: string[];
  clockSkewSec: number;
  /** Empty = no scope required. */
  requiredScope: string;
}

export interface VerifiedToken {
  /** The verified payload. */
  claims: JWTPayload;
  sub: string;
  /** preferred_username, else sub. */
  username: string;
  groups: string[];
  scopes: string[];
  clientId: string;
  /** `exp` in seconds since the epoch. */
  expiresAt: number;
}

export type TokenErrorKind = 'invalid_token' | 'insufficient_scope' | 'temporarily_unavailable';

export class TokenError extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    readonly oauthError: TokenErrorKind,
    /** Why, for the refusal log line (fixed text plus claim values of the token; never the token). */
    readonly reason: string,
    /**
     * The `sub` of a token whose signature WAS verified (expired / wrong audience / missing scope), else null.
     * Never preferred_username (may be an email address), never a claim of an unverified token (src/log.ts
     * callerLogId is the rule).
     */
    readonly who: string | null = null,
    /** false: `who` must not be logged (kept for callers; the verifier sets who = null in that case). */
    readonly whoVerified = true,
  ) {
    super(reason);
    this.name = 'TokenError';
  }
}

export interface TokenVerifierOptions {
  /** Key source override (tests); default jose's remote JWKS of cfg.jwksUrl. */
  keys?: JWTVerifyGetKey;
  now?: () => number;
}

export interface TokenVerifier {
  verify(token: string): Promise<VerifiedToken>;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// eslint-disable-next-line no-control-regex
const short = (raw: string, n = 120): string => { const v = raw.replace(/[\u0000-\u001f\u007f]+/g, ' '); return v.length > n ? `${v.slice(0, n - 1)}…` : v; };

function audList(aud: unknown): string[] {
  if (typeof aud === 'string') return [aud];
  return Array.isArray(aud) ? aud.filter((a): a is string => typeof a === 'string') : [];
}

export function claimsToToken(p: JWTPayload): VerifiedToken {
  const sub = str(p.sub);
  const groups = Array.isArray(p.groups) ? (p.groups as unknown[]).filter((g): g is string => typeof g === 'string' && g.length > 0) : [];
  return {
    claims: p,
    sub,
    username: str(p.preferred_username) || sub,
    groups,
    scopes: typeof p.scope === 'string' ? p.scope.split(' ').filter(Boolean) : [],
    clientId: str(p.azp),
    expiresAt: Number(p.exp),
  };
}

/** Remote JWKS caches shared by verifiers of the same URL (REST and MCP use one issuer). */
const remoteSets = new Map<string, JWTVerifyGetKey>();
function remoteJwks(url: string): JWTVerifyGetKey {
  let set = remoteSets.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url), { timeoutDuration: 5_000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
    remoteSets.set(url, set);
  }
  return set;
}

export function createTokenVerifier(cfg: OidcCheck, opts: TokenVerifierOptions = {}): TokenVerifier {
  const now = opts.now ?? Date.now;
  let remote: JWTVerifyGetKey | null = opts.keys ?? null;
  const keys: JWTVerifyGetKey = async (header, input) => {
    try {
      remote ??= remoteJwks(cfg.jwksUrl);
      return await remote(header, input);
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (code === 'ERR_JWKS_NO_MATCHING_KEY') throw new TokenError(401, 'invalid_token', `kid ${header.kid ? `"${short(String(header.kid), 80)}"` : '(none)'} not in JWKS (${short(String(header.alg), 10)})`);
      if (code === 'ERR_JWKS_MULTIPLE_MATCHING_KEYS') throw new TokenError(401, 'invalid_token', 'token has no kid and several JWKS keys match');
      throw new TokenError(503, 'temporarily_unavailable', `JWKS unreachable (${short(e instanceof Error ? e.name : 'error', 60)})`);
    }
  };
  const algs = new Set(cfg.allowedAlgs);

  return {
    async verify(token: string): Promise<VerifiedToken> {
      if (!cfg.issuer || !cfg.jwksUrl) throw new TokenError(401, 'invalid_token', 'OAuth access tokens are not configured (no issuer / JWKS URL)');
      const parts = token.split('.');
      if (parts.length === 5) throw new TokenError(401, 'invalid_token', 'encrypted token (JWE) not supported');
      if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]*$/.test(p))) {
        throw new TokenError(401, 'invalid_token', `not a compact JWS (${parts.length} part${parts.length === 1 ? '' : 's'}; an opaque token? the provider must issue JWT access tokens)`);
      }
      let alg: string;
      let unverified: JWTPayload;
      try {
        alg = str(decodeProtectedHeader(token).alg);
        unverified = decodeJwt(token);
      } catch {
        throw new TokenError(401, 'invalid_token', 'malformed JWT header or payload');
      }
      // Logged only once the signature checked out: before that, `sub` is a claim, not an identity
      const signedSub = str(unverified.sub) || null;
      if (!algs.has(alg)) {
        const hint = /^HS/.test(alg) ? ': select a signing key in the provider (HS256 = signed with the client secret)' : '';
        throw new TokenError(401, 'invalid_token', `alg ${short(alg, 20) || '(none)'} not allowed (allowed: ${[...algs].join(', ')})${hint}`);
      }
      const iss = str(unverified.iss);
      if (iss !== cfg.issuer) {
        throw new TokenError(401, 'invalid_token', `issuer mismatch: got "${short(iss)}" expected "${short(cfg.issuer)}"${iss.replace(/\/$/, '') === cfg.issuer.replace(/\/$/, '') ? ' (trailing slash differs)' : ''}`);
      }
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          algorithms: [...algs],
          issuer: cfg.issuer,
          audience: cfg.alsoAudiences?.length ? [cfg.audience, ...cfg.alsoAudiences] : cfg.audience,
          clockTolerance: cfg.clockSkewSec,
          requiredClaims: ['exp', 'sub'],
          currentDate: new Date(now()),
        }));
      } catch (e) {
        if (e instanceof TokenError) throw new TokenError(e.status, e.oauthError, e.reason);
        const signed = e instanceof joseErrors.JWTExpired || e instanceof joseErrors.JWTClaimValidationFailed;
        throw new TokenError(401, 'invalid_token', joseReason(e, unverified, cfg, now()), signed ? signedSub : null, signed);
      }
      const verified = claimsToToken(payload);
      const who = verified.sub || null;
      if (!verified.sub) throw new TokenError(401, 'invalid_token', 'empty sub');
      if (typeof payload.scope !== 'string' || !verified.clientId) {
        throw new TokenError(401, 'invalid_token', 'not an access token (no scope / azp claim): an ID token was sent?', who);
      }
      if (cfg.requiredScope && !verified.scopes.includes(cfg.requiredScope)) {
        throw new TokenError(403, 'insufficient_scope', `missing scope ${cfg.requiredScope} (token has: ${short(verified.scopes.join(' ') || 'none', 200)})`, who);
      }
      return verified;
    },
  };
}

function joseReason(e: unknown, p: JWTPayload, cfg: OidcCheck, nowMs: number): string {
  const nowSec = Math.floor(nowMs / 1000);
  if (e instanceof joseErrors.JWTExpired) {
    const exp = Number(p.exp);
    return Number.isFinite(exp) ? `expired ${nowSec - exp}s ago (clock skew allowed ${cfg.clockSkewSec}s)` : 'expired';
  }
  if (e instanceof joseErrors.JWTClaimValidationFailed) {
    if (e.claim === 'aud') return `aud mismatch: got ${short(JSON.stringify(audList(p.aud)), 200)} expected ${cfg.alsoAudiences?.length ? `one of ${short(JSON.stringify([cfg.audience, ...cfg.alsoAudiences]), 300)}` : `"${short(cfg.audience)}"`}`;
    if (e.claim === 'nbf') return `not yet valid: nbf is ${Number(p.nbf) - nowSec}s in the future`;
    if (e.claim === 'iss') return `issuer mismatch: got "${short(str(p.iss))}" expected "${short(cfg.issuer)}"`;
    return `claim ${short(String(e.claim), 40)} invalid`;
  }
  if (e instanceof joseErrors.JWSSignatureVerificationFailed) return 'signature verification failed';
  if (e instanceof joseErrors.JOSEAlgNotAllowed) return 'alg not allowed';
  if (e instanceof joseErrors.JWTInvalid || e instanceof joseErrors.JWSInvalid) return 'malformed token';
  return 'token rejected';
}
