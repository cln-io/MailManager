/**
 * MCP-specific pieces of the bearer check. The token itself is verified by PLATFORM's shared verifier
 * (src/auth/token.ts, createTokenVerifier) with the MCP audience / scope; the identity
 * is then mapped to a Principal exactly as for REST (src/auth/principal.ts, principalFromClaims). Here:
 *   McpTrace        per-request facts the registry fills in for the access line
 *   McpAuthExtra    what rides on AuthInfo.extra into the per-request server
 *   callerMay       may this principal use tools of this group? (enable switch + group scope + group user group)
 *   groupRefusal    the MAILMANAGER_MCP_USER_GROUP gate
 *   wwwAuthenticate the WWW-Authenticate value of a 401 / 403 (resource_metadata from the configured URL only)
 */
import type { ToolGroup } from '../groups.js';
import type { McpConfig, Principal } from '../types.js';

/** Per-request facts the tool registry fills in for the access line. */
export interface McpTrace {
  tool?: string;
  outcome?: 'ok' | 'error' | 'refused';
  code?: string;
}

export interface McpAuthExtra {
  principal: Principal;
  trace: McpTrace;
  [key: string]: unknown;
}

/** MAILMANAGER_MCP_USER_GROUP gate: the refusal reason, or null. */
export function groupRefusal(principal: Principal, group: string): string | null {
  if (group && !principal.groups.includes(group)) return `user not in group ${group} (MAILMANAGER_MCP_USER_GROUP)`;
  return null;
}

/**
 * May this principal use tools of this group? Only when the group is enabled AND (when configured) the token
 * carries the group's scope and the principal is in the group's identity-provider group. The role check of
 * `manage` groups (write or admin) happens per call in the registry.
 */
export function callerMay(group: ToolGroup, principal: Principal, cfg: McpConfig): boolean {
  const gate = cfg.groups[group];
  if (!gate || !gate.enabled) return false;
  if (gate.scope && !principal.scopes.includes(gate.scope)) return false;
  if (gate.userGroup && !principal.groups.includes(gate.userGroup)) return false;
  return true;
}

/** `WWW-Authenticate` of a 401 / 403 (resource_metadata always from the configured resource URL). */
export function wwwAuthenticate(cfg: McpConfig, error: 'invalid_token' | 'insufficient_scope' | null): string {
  let v = `Bearer resource_metadata="${cfg.resourceMetadataUrl}"`;
  if (cfg.requiredScope) v += `, scope="${cfg.requiredScope}"`;
  if (error) v += `, error="${error}"`;
  return v;
}
