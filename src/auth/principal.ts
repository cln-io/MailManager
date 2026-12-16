/**
 * Who is calling, as a Principal (src/types.ts), from a verified token's claims or a matched API key.
 * docs/SCOPE.md §2.
 *
 * Token role from groups: MAILMANAGER_GROUP_ADMIN > MAILMANAGER_GROUP_WRITE > MAILMANAGER_GROUP_READ. An unset
 * write / admin group means that role is not reachable by token (fail closed); an unset read group means every
 * valid token may read. A token in none of the configured groups gets no Principal (the caller answers 403).
 *
 * API keys: a bearer value starting with `mm_` is ONLY ever checked as an API key (SHA-256, constant-time
 * compare against every configured digest, no early exit).
 */
import crypto from 'node:crypto';
import type { JWTPayload } from 'jose';
import type { AuthConfig, Principal, Role } from '../types.js';

/** Which configuration gave the role (diagnose whoami). */
export type RoleRule = 'group_admin' | 'group_write' | 'group_read' | 'read_open' | 'api_key';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function roleFromGroups(groups: readonly string[], auth: AuthConfig): { role: Role; rule: RoleRule } | null {
  if (auth.groupAdmin && groups.includes(auth.groupAdmin)) return { role: 'admin', rule: 'group_admin' };
  if (auth.groupWrite && groups.includes(auth.groupWrite)) return { role: 'write', rule: 'group_write' };
  if (auth.groupRead) return groups.includes(auth.groupRead) ? { role: 'read', rule: 'group_read' } : null;
  return { role: 'read', rule: 'read_open' };
}

/** The Principal of a verified token's claims, or null when no role applies (→ 403). */
export function principalFromClaims(claims: JWTPayload, auth: AuthConfig): Principal | null {
  const sub = str(claims.sub);
  if (!sub) return null;
  const groups = Array.isArray(claims.groups) ? (claims.groups as unknown[]).filter((g): g is string => typeof g === 'string' && g.length > 0) : [];
  const r = roleFromGroups(groups, auth);
  if (!r) return null;
  return {
    kind: 'user',
    name: str(claims.preferred_username) || sub,
    sub,
    role: r.role,
    groups,
    scopes: typeof claims.scope === 'string' ? claims.scope.split(' ').filter(Boolean) : [],
    clientId: str(claims.azp),
    accounts: null,
  };
}

/** True when the bearer value has the API-key shape (and must never be tried as a JWT). */
export function isApiKeyBearer(bearer: string): boolean {
  return bearer.startsWith('mm_');
}

/** The Principal of a configured API key, or null. Compares SHA-256 digests in constant time against every entry. */
export function matchApiKey(bearer: string, auth: AuthConfig): Principal | null {
  if (!isApiKeyBearer(bearer)) return null;
  const digest = crypto.createHash('sha256').update(bearer, 'utf8').digest();
  let found: AuthConfig['apiKeys'][number] | null = null;
  for (const entry of auth.apiKeys) {
    const want = Buffer.from(entry.keySha256, 'hex');
    if (want.length === digest.length && crypto.timingSafeEqual(want, digest) && !found) found = entry;
  }
  if (!found) return null;
  return {
    kind: 'api_key',
    name: found.name,
    sub: `key:${found.name}`,
    role: found.role,
    groups: [],
    scopes: [],
    clientId: '',
    accounts: found.accounts ? [...found.accounts] : null,
  };
}

/** May this principal touch this account? (MailService enforces it for mailbox calls; the API for account views.) */
export function principalMayAccess(p: Principal, accountId: string): boolean {
  return p.accounts === null || p.accounts.includes(accountId);
}
