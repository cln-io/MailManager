/** get_status: this service's switches, the caller's identity and role, and the state of the accounts it may use. */
import { z } from 'zod';
import { buildInfo } from '../../build-info.js';
import { GROUP_NAMES } from '../../groups.js';
import { callerMay } from '../../mcp/auth.js';
import { defineTool } from '../../mcp/registry.js';
import { visibleAccounts } from '../shared.js';

export const getStatus = defineTool({
  name: 'get_status',
  title: 'Service status',
  description: 'The state of this service: version, the safety switches (writes_enabled, rules_enabled), which tool groups you '
    + 'have, who you are (name, role: read | write | admin), and per account you may use: enabled, writes allowed, connected, '
    + 'last ok / error, last rule poll. No mailbox is contacted. No args.',
  input: z.object({}),
  group: 'local',
  kind: 'read',
  handler: async ctx => {
    const states = ctx.deps.mail.connectionStates();
    const engine = ctx.deps.engine?.state() ?? null;
    const accounts = visibleAccounts(ctx).map(a => ({
      id: a.id,
      enabled: a.enabled,
      allow_writes: a.allow_writes,
      connected: states[a.id]?.connected ?? false,
      last_used_at: states[a.id]?.last_used_at ?? null,
      last_ok_at: a.last_ok_at,
      last_error: a.last_error,
      last_error_at: a.last_error_at,
      rules_last_poll_at: engine?.accounts[a.id]?.last_poll_at ?? null,
      rules_last_code: engine?.accounts[a.id]?.last_code ?? null,
    }));
    return {
      version: buildInfo().version,
      switches: {
        writes_enabled: ctx.config.mail.writesEnabled,
        rules_enabled: ctx.config.rules.enabled,
        rules_running: engine?.running ?? false,
      },
      caller: { name: ctx.principal.name, kind: ctx.principal.kind, role: ctx.principal.role, accounts: ctx.principal.accounts ?? 'all' },
      tool_groups: GROUP_NAMES.filter(g => callerMay(g, ctx.principal, ctx.config.mcp)),
      accounts,
    };
  },
});
