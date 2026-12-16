/** get_message_raw (group downloads, audited by MailService): the whole message (RFC 822 source), base64. */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { UNTRUSTED_NOTE } from '../../mcp/untrusted.js';
import { accountArg, messageIdArg } from '../shared.js';
import { bytesReply } from './shared.js';

export const getMessageRaw = defineTool({
  name: 'get_message_raw',
  title: 'Get the raw message',
  description: 'The whole message source (message/rfc822) as base64 (untrusted.data_base64), with size and sha256. Every '
    + 'download is audited. A message bigger than the reply budget is refused with too_large (use the REST API). '
    + UNTRUSTED_NOTE + ' Args: account, message_id.',
  input: z.object({ account: accountArg, message_id: messageIdArg }),
  group: 'downloads',
  kind: 'read',
  handler: async (ctx, args) => {
    const r = await ctx.deps.mail.getRaw(ctx.principal, args.account, args.message_id, ctx.call);
    ctx.log.info('raw message downloaded', { account: args.account, size: r.bytes.length });
    return bytesReply(r, ctx.budgetBytes, { account: args.account, id: args.message_id });
  },
});
