/** list_rule_runs: what the rule engine did, or (dry run) would have done, newest first, keyset on before_id. */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { nextCall } from '../../mcp/reply.js';
import { accountArg, requireAccount } from '../shared.js';

const LIMIT = { min: 1, max: 200, default: 50 };

export const listRuleRuns = defineTool({
  name: 'list_rule_runs',
  title: 'List rule runs',
  description: 'What the rules of one account did or would have done, newest first: id, at, rule_id, folder, uidvalidity, uid, outcome '
    + '(applied | dry_run | skipped_writes_off | failed), actions, error code; under `untrusted` the message\'s subject (clipped '
    + 'to 200 chars) and Message-ID. Filters: rule_id. limit 1-200 (default 50); older rows: before_id = next_before_id.',
  input: z.object({
    account: accountArg,
    limit: z.number().int().optional().describe('Rows per page, 1-200 (default 50).'),
    before_id: z.number().int().positive().max(2 ** 53 - 1).optional().describe('Paging: only rows older than this row id.'),
    rule_id: z.number().int().positive().max(2 ** 53 - 1).optional().describe('Only runs of this rule.'),
  }),
  limit: LIMIT,
  group: 'rules',
  kind: 'read',
  handler: async (ctx, args) => {
    requireAccount(ctx, args.account);
    const limit = args.limit ?? LIMIT.default;
    const { runs, next_before_id: nextId } = ctx.deps.rules.listRuns(args.account, {
      limit,
      ...(args.before_id !== undefined ? { before_id: args.before_id } : {}),
      ...(args.rule_id !== undefined ? { rule_id: args.rule_id } : {}),
    });
    const items = runs.map(r => ({
      id: r.id, at: r.at, rule_id: r.rule_id, folder: r.folder, uidvalidity: r.uidvalidity, uid: r.uid, outcome: r.outcome, actions: r.actions, code: r.code,
      untrusted: { subject: r.subject, message_id: r.message_id },
    }));
    ctx.log.debug('rule runs listed', { account: args.account, returned: items.length });
    return {
      account: args.account,
      limit,
      returned: items.length,
      next_before_id: nextId,
      next: nextId === null ? null : nextCall('list_rule_runs', { account: args.account, rule_id: args.rule_id, limit, before_id: nextId }),
      runs: items,
    };
  },
});
