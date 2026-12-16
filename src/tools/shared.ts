/**
 * Helpers shared by the tool groups: argument schemas, the account check of tools that do not go through
 * MailService, and the reply rows of messages (mail text always under `untrusted`).
 */
import { z } from 'zod';
import { ACCOUNT_ID_RE, MailError, type Account, type MessageSummary } from '../types.js';
import type { ToolContext } from '../mcp/registry.js';
import { addresses } from '../mcp/reply.js';

export const accountArg = z.string().regex(ACCOUNT_ID_RE, 'not an account id').describe('Account id (from list_accounts).');
export const messageIdArg = z.string().regex(/^m_[A-Za-z0-9_-]{4,4096}$/, 'not a message id').describe('The opaque message id (`id` from search_messages), valid inside this account.');
export const expectMessageIdArg = z.string().min(3).max(998).optional()
  .describe('Optional safety check: the RFC 5322 Message-ID the message must have (untrusted.message_id of get_message); a mismatch answers message_changed and nothing is done.');

/** The accounts this principal may see (null accounts = all). */
export function visibleAccounts(ctx: ToolContext): Account[] {
  const allowed = ctx.principal.accounts;
  return ctx.deps.accounts.list().filter(a => allowed === null || allowed.includes(a.id));
}

/**
 * For tools that read stores directly (rules, rule runs): the account must exist and be one this caller may touch.
 * Same codes as MailService: account_not_found, forbidden.
 */
export function requireAccount(ctx: ToolContext, accountId: string): Account {
  const acc = ctx.deps.accounts.get(accountId);
  if (!acc) throw new MailError('account_not_found', 'no such account (list_accounts shows the ones you may use)');
  const allowed = ctx.principal.accounts;
  if (allowed !== null && !allowed.includes(acc.id)) throw new MailError('forbidden', 'you may not use this account');
  return acc;
}

/** A message envelope as a reply row: ids, sizes and flags as data; every sender-written value under `untrusted`. */
export function messageRow(m: MessageSummary): Record<string, unknown> {
  return {
    id: m.id,
    received_at: m.received_at,
    date: m.date,
    size: m.size,
    flags: m.flags,
    seen: m.seen,
    flagged: m.flagged,
    has_attachments: m.has_attachments,
    untrusted: {
      subject: m.subject,
      from: addresses(m.from),
      to: addresses(m.to, 20),
      cc: addresses(m.cc, 20),
      message_id: m.message_id,
    },
  };
}
