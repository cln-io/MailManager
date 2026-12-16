/**
 * search_messages: list / search one folder, newest first, keyset paging on `before_uid`. Envelopes only (no
 * bodies). Trims its own page to the reply budget, keeping `next_before_uid` correct.
 */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { bytesOf, nextCall } from '../../mcp/reply.js';
import type { MessageQuery } from '../../types.js';
import { accountArg, messageRow } from '../shared.js';

const LIMIT = { min: 1, max: 200, default: 50 };
const isoDay = (what: string): z.ZodOptional<z.ZodString> => z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/, 'not an ISO date').optional().describe(what);
const text = (what: string): z.ZodOptional<z.ZodString> => z.string().min(1).max(500).optional().describe(what);

export const searchMessages = defineTool({
  name: 'search_messages',
  title: 'Search messages',
  description: 'List or search one folder (default INBOX), newest first: id (pass to get_message), received_at, date, size, '
    + 'flags, seen, flagged, has_attachments, and under `untrusted` the sender-written subject / from / to / cc / message_id. '
    + 'Filters (all optional, combined with AND; text matches are server-side substring searches): unseen, flagged, from, to, '
    + 'subject, text (body), since / before (ISO date, day precision), message_id. limit 1-200 (default 50); older messages: '
    + 'call again with before_uid = next_before_uid (the literal call is in `next`).',
  input: z.object({
    account: accountArg,
    folder: z.string().min(1).max(512).optional().describe('Folder path from list_folders (default INBOX).'),
    limit: z.number().int().optional().describe('Messages per page, 1-200 (default 50).'),
    before_uid: z.number().int().positive().max(2 ** 32).optional().describe('Paging: only messages older than this (from next_before_uid).'),
    unseen: z.boolean().optional().describe('true: only unread; false: only read.'),
    flagged: z.boolean().optional().describe('true: only flagged; false: only unflagged.'),
    from: text('Substring of the From header.'),
    to: text('Substring of the To header.'),
    subject: text('Substring of the subject.'),
    text: text('Substring of the body.'),
    since: isoDay('Received on or after this date.'),
    before: isoDay('Received before this date.'),
    message_id: z.string().min(3).max(998).optional().describe('Exact RFC 5322 Message-ID header.'),
  }),
  limit: LIMIT,
  group: 'mail',
  kind: 'read',
  handler: async (ctx, args) => {
    const limit = args.limit ?? LIMIT.default;
    const query: MessageQuery = {
      folder: args.folder ?? 'INBOX', limit,
      ...(args.before_uid !== undefined ? { before_uid: args.before_uid } : {}),
      ...(args.unseen !== undefined ? { unseen: args.unseen } : {}),
      ...(args.flagged !== undefined ? { flagged: args.flagged } : {}),
      ...(args.from !== undefined ? { from: args.from } : {}),
      ...(args.to !== undefined ? { to: args.to } : {}),
      ...(args.subject !== undefined ? { subject: args.subject } : {}),
      ...(args.text !== undefined ? { text: args.text } : {}),
      ...(args.since !== undefined ? { since: args.since } : {}),
      ...(args.before !== undefined ? { before: args.before } : {}),
      ...(args.message_id !== undefined ? { message_id: args.message_id } : {}),
    };
    const page = await ctx.deps.mail.listMessages(ctx.principal, args.account, query, ctx.call);
    const rows = page.messages.map(messageRow);
    let next = page.next_before_uid;
    let trimmed = false;
    const build = (): Record<string, unknown> => {
      const { limit: _l, before_uid: _b, ...filters } = args;
      return {
        account: args.account,
        folder: page.folder,
        uidvalidity: page.uidvalidity,
        limit,
        returned: rows.length,
        next_before_uid: next,
        next: next === null ? null : nextCall('search_messages', { ...filters, limit, before_uid: next }),
        ...(trimmed ? { trimmed_to_reply_budget: true } : {}),
        messages: rows,
      };
    };
    let out = build();
    // Keep the page inside the budget by dropping the oldest rows; the next page starts below the last row kept
    while (bytesOf(out) > ctx.budgetBytes - 256 && rows.length > 1) {
      rows.pop();
      next = page.messages[rows.length - 1].ref.uid;
      trimmed = true;
      out = build();
    }
    ctx.log.debug('messages listed', { account: args.account, returned: rows.length, trimmed });
    return out;
  },
});
