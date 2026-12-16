/** list_accounts: the accounts this caller may use, with their state (no host or user name: not needed to work). */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { visibleAccounts } from '../shared.js';

export const listAccounts = defineTool({
  name: 'list_accounts',
  title: 'List mail accounts',
  description: 'The mailboxes you may use: id (pass as `account` to every other tool), name, enabled, whether writes are '
    + 'allowed (writes_effective = the service switch AND the account switch), connection state, last error code. No args.',
  input: z.object({}),
  group: 'mail',
  kind: 'read',
  handler: async ctx => {
    const states = ctx.deps.mail.connectionStates();
    const accounts = visibleAccounts(ctx).map(a => ({
      id: a.id,
      name: a.name,
      enabled: a.enabled,
      allow_writes: a.allow_writes,
      writes_effective: ctx.config.mail.writesEnabled && a.allow_writes,
      connected: states[a.id]?.connected ?? false,
      last_ok_at: a.last_ok_at,
      last_error: a.last_error,
      last_error_at: a.last_error_at,
    }));
    ctx.log.debug('accounts listed', { returned: accounts.length });
    return { returned: accounts.length, writes_enabled: ctx.config.mail.writesEnabled, accounts };
  },
});
