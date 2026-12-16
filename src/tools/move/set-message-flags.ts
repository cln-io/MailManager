/**
 * set_message_flags (group move, kind manage): adds / removes flags of one message. Same gates as move_message.
 * \Deleted is not accepted (there is no delete in this service).
 */
import { z } from 'zod';
import { ToolError } from '../../mcp/errors.js';
import { defineTool } from '../../mcp/registry.js';
import { accountArg, expectMessageIdArg, messageIdArg } from '../shared.js';

const flag = z.union([
  z.enum(['\\Seen', '\\Flagged', '\\Answered', '\\Draft']),
  z.string().regex(/^[A-Za-z0-9_$.-]{1,64}$/, 'a system flag (\\Seen, \\Flagged, \\Answered, \\Draft) or a keyword of letters, digits, _ $ . -'),
]);
const flags = z.array(flag).max(20);

export const setMessageFlags = defineTool({
  name: 'set_message_flags',
  title: 'Set message flags',
  description: 'Adds and / or removes flags of one message: \\Seen (read), \\Flagged, \\Answered, \\Draft, or a keyword '
    + '(letters, digits, _ $ . -). Ask the user first and pass confirm: true; pass expect_message_id to be sure it is the same '
    + 'message. Refused with writes_disabled / account_writes_disabled when an operator has not allowed writes. '
    + 'Args: account, message_id, add?, remove?, expect_message_id?',
  input: z.object({
    account: accountArg,
    message_id: messageIdArg,
    add: flags.optional().describe('Flags to add.'),
    remove: flags.optional().describe('Flags to remove.'),
    expect_message_id: expectMessageIdArg,
  }),
  group: 'move',
  kind: 'manage',
  handler: async (ctx, args) => {
    const add = args.add ?? [];
    const remove = args.remove ?? [];
    // Checked here, not with .refine(): a refined object cannot be extended with `confirm` by the registry
    if (add.length + remove.length === 0) throw new ToolError('invalid_argument', 'add / remove: give at least one flag');
    await ctx.deps.mail.setFlags(ctx.principal, args.account, args.message_id, add, remove, args.expect_message_id, ctx.call);
    ctx.log.info('message flags set', { account: args.account, added: add.length, removed: remove.length });
    return { ok: true, account: args.account, id: args.message_id, added: add, removed: remove };
  },
});
