/**
 * Tool GROUPS of the MCP endpoint (docs/SCOPE.md §8): THE table of every group, its default and its kind. Each
 * tool declares `group`; whether it is registered is decided by its group's switch, never by a hand-kept list.
 *
 *   MAILMANAGER_MCP_ENABLE_<GROUP>      true/false; default from this table
 *   MAILMANAGER_MCP_SCOPE_<GROUP>       optional: OAuth scope the caller's token must also carry for this group
 *   MAILMANAGER_MCP_USER_GROUP_<GROUP>  optional: identity-provider group the caller must also be in
 *
 * A tool of a disabled group is not registered (absent from tools/list). A tool naming a group that is not in
 * this table fails validateTools() (startup, and the contract test). The env tables of the docs and .env.example
 * are generated from this table (groupsMarkdown / groupsEnvExample).
 *
 * Kinds: `read` changes no mailbox state; `manage` changes mailbox state (needs role write, the global and the
 * account write switches, and `confirm: true` per call). `audit: true`: MailService writes an audit row for every
 * call of the group (writes and byte downloads); the registry writes an audit LOG line for every call anyway.
 */
import type { ToolKind } from './types.js';

export type { ToolKind } from './types.js';

export interface GroupSpec {
  default: boolean;
  kind: ToolKind;
  /** Every call of the group leaves an audit row (written by MailService). */
  audit: boolean;
  description: string;
}

export const TOOL_GROUPS = {
  mail: { default: true, kind: 'read', audit: false, description: 'accounts, folders, message search and reading' },
  rules: { default: true, kind: 'read', audit: false, description: 'rules of an account and what they did (rule runs)' },
  local: { default: true, kind: 'read', audit: false, description: 'service status and the audit log (admins)' },
  briefing: { default: true, kind: 'read', audit: false, description: 'documentation topics' },
  move: { default: false, kind: 'manage', audit: true, description: 'move messages and set flags (changes the mailbox)' },
  downloads: { default: false, kind: 'read', audit: true, description: 'attachment and raw-message bytes' },
  decrypt: { default: false, kind: 'read', audit: true, description: 'decrypted PGP mail (needs MAILMANAGER_PGP_ENABLED; signatures not verified)' },
} as const satisfies Record<string, GroupSpec>;

export type ToolGroup = keyof typeof TOOL_GROUPS;
export const GROUP_NAMES = Object.keys(TOOL_GROUPS) as ToolGroup[];

export function isToolGroup(name: string): name is ToolGroup {
  return Object.hasOwn(TOOL_GROUPS, name);
}

export const enableVar = (g: string): string => `MAILMANAGER_MCP_ENABLE_${g.toUpperCase()}`;
export const scopeVar = (g: string): string => `MAILMANAGER_MCP_SCOPE_${g.toUpperCase()}`;
export const userGroupVar = (g: string): string => `MAILMANAGER_MCP_USER_GROUP_${g.toUpperCase()}`;

/** Every generated block lives between these markers in the docs that carry it. */
export const GEN_BEGIN = '<!-- BEGIN GENERATED: tool groups -->';
export const GEN_END = '<!-- END GENERATED: tool groups -->';
export const ENV_GEN_BEGIN = '# BEGIN GENERATED: tool groups';
export const ENV_GEN_END = '# END GENERATED: tool groups';

/** The markdown table of the docs. */
export function groupsMarkdown(): string {
  const rows = GROUP_NAMES.map(g => {
    const s: GroupSpec = TOOL_GROUPS[g];
    return `| \`${g}\` | \`${enableVar(g)}\` | ${s.default ? 'on' : 'off'} | ${s.kind}${s.audit ? ', audited' : ''} | ${s.description} |`;
  });
  return [
    '| Group | Switch | Default | Kind | Tools |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    'Each group also takes `MAILMANAGER_MCP_SCOPE_<GROUP>` (an OAuth scope the token must carry) and '
      + '`MAILMANAGER_MCP_USER_GROUP_<GROUP>` (an identity-provider group the caller must be in), both optional. '
      + 'Tools of a `manage` group need role `write` and `confirm: true` per call.',
  ].join('\n');
}

/** The block of .env.example. */
export function groupsEnvExample(): string {
  return GROUP_NAMES.map(g => {
    const s: GroupSpec = TOOL_GROUPS[g];
    return [`# ${g}: ${s.description} (${s.kind}${s.audit ? ', audited' : ''}; default ${s.default ? 'on' : 'off'})`,
      `#${enableVar(g)}=${s.default}`, `#${scopeVar(g)}=`, `#${userGroupVar(g)}=`].join('\n');
  }).join('\n');
}
