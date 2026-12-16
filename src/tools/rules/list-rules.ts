/** list_rules: the rules of one account (stored configuration; no mailbox call). */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { accountArg, requireAccount } from '../shared.js';

export const listRules = defineTool({
  name: 'list_rules',
  title: 'List rules',
  description: 'The rules of one account, in run order (priority, low first): id, name, enabled, folder, match (all | any of '
    + 'conditions), actions, stop, mode (dry_run records what it would do; live acts). Also says whether the rule engine runs '
    + '(engine_running). Rules are changed over the REST API by an admin, not here. Arg: account.',
  input: z.object({ account: accountArg }),
  group: 'rules',
  kind: 'read',
  handler: async (ctx, args) => {
    requireAccount(ctx, args.account);
    const rules = ctx.deps.rules.list(args.account);
    ctx.log.debug('rules listed', { account: args.account, returned: rules.length });
    return {
      account: args.account,
      engine_running: ctx.deps.engine?.state().running ?? false,
      returned: rules.length,
      rules,
    };
  },
});
