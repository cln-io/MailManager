/** list_folders: the folders of one account (counts on request). */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { accountArg } from '../shared.js';

export const listFolders = defineTool({
  name: 'list_folders',
  title: 'List folders',
  description: 'Folders of one account: path (pass as `folder` / `destination`), name, special_use (\\Inbox, \\Sent, \\Trash, '
    + '\\Junk, \\Archive, …), selectable. counts: true adds messages / unseen per folder (slower). Args: account, counts?',
  input: z.object({
    account: accountArg,
    counts: z.boolean().optional().describe('Add message and unseen counts (one STATUS per folder).'),
  }),
  group: 'mail',
  kind: 'read',
  handler: async (ctx, args) => {
    const folders = await ctx.deps.mail.listFolders(ctx.principal, args.account, { counts: args.counts === true }, ctx.call);
    ctx.log.debug('folders listed', { account: args.account, returned: folders.length });
    return { account: args.account, returned: folders.length, folders };
  },
});
