/**
 * move_message (group move, kind manage): moves one message to another folder of the same account. The registry
 * requires role write and confirm: true; MailService checks the write switches (writes_disabled,
 * account_writes_disabled), expect_message_id (message_changed) and writes the audit row.
 */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { accountArg, expectMessageIdArg, messageIdArg } from '../shared.js';

export const moveMessage = defineTool({
  name: 'move_message',
  title: 'Move a message',
  description: 'Moves one message to another folder of the same account (there is no delete). Ask the user first and pass '
    + 'confirm: true. Pass expect_message_id (untrusted.message_id from get_message) so a message that changed under the same '
    + 'id is not moved. Returns new_id (the id in the destination, when the server reports it; else null: search the destination). '
    + 'Refused with writes_disabled / account_writes_disabled when an operator has not allowed writes. '
    + 'Args: account, message_id, destination (folder path from list_folders), expect_message_id?',
  input: z.object({
    account: accountArg,
    message_id: messageIdArg,
    destination: z.string().min(1).max(512).describe('Destination folder path (from list_folders).'),
    expect_message_id: expectMessageIdArg,
  }),
  group: 'move',
  kind: 'manage',
  idempotent: false,
  handler: async (ctx, args) => {
    const r = await ctx.deps.mail.move(ctx.principal, args.account, args.message_id, args.destination, args.expect_message_id, ctx.call);
    ctx.log.info('message moved', { account: args.account, new_id_known: r.new_id !== null });
    return { ok: true, account: args.account, moved: args.message_id, new_id: r.new_id };
  },
});
