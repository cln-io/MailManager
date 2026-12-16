/**
 * list_audit_log (role admin only): the audit rows of this service (writes, downloads, account and rule changes):
 * who, via, action, account, args digest (never the arguments), outcome, code, ms, count / last_at (folded reads and
 * refusals). Keyset on before_id.
 */
import { z } from 'zod';
import { ToolError } from '../../mcp/errors.js';
import { defineTool } from '../../mcp/registry.js';
import { nextCall } from '../../mcp/reply.js';
import { dbsOf } from '../../db.js';
import { listAudit } from '../../store/audit.js';
import { ACCOUNT_ID_RE } from '../../types.js';

const LIMIT = { min: 1, max: 200, default: 50 };

export const listAuditLog = defineTool({
  name: 'list_audit_log',
  title: 'List audit log',
  description: 'Admins only. The audit trail of this service: one row per mailbox write, raw / attachment download and account '
    + 'or rule change: id, at, actor, actor_kind, via (rest | mcp | rules), action (message.move, message.flags, message.raw, …), '
    + 'account_id, args_digest (never the arguments), outcome (started | ok | error | refused; started = never completed), code, '
    + 'ms, count, last_at (count > 1: events of one caller folded per 60 s — a successful change only when identical; last_at = the latest). '
    + 'The table is a capped view; the container log channel `audit` is the full record. Filters: actor, action, account. Newest first; limit 1-200 (default 50); older rows: before_id = next_before_id.',
  input: z.object({
    actor: z.string().trim().min(1).max(200).optional().describe('Actor name as shown in the rows.'),
    action: z.string().regex(/^[a-z][a-z0-9_.]{1,63}$/, 'not an action name').optional().describe('Action, e.g. message.move.'),
    account: z.string().regex(ACCOUNT_ID_RE, 'not an account id').optional().describe('Account id.'),
    limit: z.number().int().optional().describe('Rows per page, 1-200 (default 50).'),
    before_id: z.number().int().positive().max(2 ** 53 - 1).optional().describe('Paging: only rows older than this row id.'),
  }),
  limit: LIMIT,
  group: 'local',
  kind: 'read',
  handler: async (ctx, args) => {
    if (ctx.principal.role !== 'admin') throw new ToolError('forbidden', 'the audit log is for admins only (role admin)');
    const limit = args.limit ?? LIMIT.default;
    // Same rule as GET /api/v1/audit: a caller with an account allow list reads only rows of those accounts
    const allowed = ctx.principal.accounts;
    if (allowed !== null && args.account !== undefined && !allowed.includes(args.account)) {
      throw new ToolError('forbidden', 'you may not use this account');
    }
    const rows = listAudit(dbsOf(ctx.deps).audit, {
      ...(allowed !== null ? { account_ids: allowed } : {}),
      limit,
      ...(args.before_id !== undefined ? { before_id: args.before_id } : {}),
      ...(args.actor !== undefined ? { actor: args.actor } : {}),
      ...(args.action !== undefined ? { action: args.action } : {}),
      ...(args.account !== undefined ? { account_id: args.account } : {}),
    });
    const last = rows.at(-1);
    const nextId = rows.length >= limit && last ? last.id : null;
    const { limit: _l, before_id: _b, ...filters } = args;
    return {
      limit,
      returned: rows.length,
      next_before_id: nextId,
      next: nextId === null ? null : nextCall('list_audit_log', { ...filters, limit, before_id: nextId }),
      rows,
    };
  },
});
