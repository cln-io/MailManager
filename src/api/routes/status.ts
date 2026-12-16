/**
 * GET /api/v1/status (read): the switches, the accounts the caller may see with their connection state, and the
 * rule engine and webhook watcher state. GET /api/v1/audit (admin): audit rows, keyset `before_id`. GET /api/v1/openapi.json (read).
 */
import type { Router } from 'express';
import { z } from 'zod';
import { buildInfo } from '../../build-info.js';
import { principalMayAccess } from '../../auth/principal.js';
import { ACCOUNT_ID_RE, MailError, type Config, type Deps } from '../../types.js';
import { asyncRoute, parseQuery, principalOf, q, requireRole } from '../http.js';
import { buildOpenApi } from '../openapi.js';
import { listAudit } from '../../store/audit.js';
import { dbsOf } from '../../db.js';

export function switches(config: Config): Record<string, boolean> {
  return {
    writes_enabled: config.mail.writesEnabled,
    rules_enabled: config.rules.enabled,
    mcp_enabled: config.mcp.enabled,
    ui_enabled: config.ui.enabled,
    pgp_enabled: config.mail.pgp.enabled,
    webhooks_enabled: config.webhooks.enabled,
  };
}

export const auditQuery = z.strictObject({
  limit: q.int(1, 500).optional(),
  before_id: q.int(1, Number.MAX_SAFE_INTEGER).optional(),
  actor: q.text(200).optional(),
  action: z.string().regex(/^[a-z0-9_.-]{1,80}$/).optional(),
  account: z.string().regex(ACCOUNT_ID_RE).optional(),
});

export function registerStatusRoutes(router: Router, deps: Deps): void {
  const { config, accounts, mail, engine } = deps;

  router.get('/status', requireRole('read'), asyncRoute((_req, res) => {
    const p = principalOf(res);
    const conn = mail.connectionStates();
    const engineState = engine?.state() ?? { running: false, accounts: {} };
    const watcherState = deps.webhooks?.watcher?.state() ?? { running: false, accounts: {} };
    const visible = accounts.list().filter(a => principalMayAccess(p, a.id));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...buildInfo(),
      source: config.sourceUrl,
      switches: switches(config),
      accounts: visible.map(a => ({
        id: a.id,
        name: a.name,
        enabled: a.enabled,
        allow_writes: a.allow_writes,
        connected: conn[a.id]?.connected ?? false,
        last_used_at: conn[a.id]?.last_used_at ?? null,
        last_ok_at: a.last_ok_at,
        last_error: a.last_error,
        last_error_at: a.last_error_at,
      })),
      rules: {
        enabled: config.rules.enabled,
        running: engineState.running,
        accounts: Object.fromEntries(Object.entries(engineState.accounts).filter(([id]) => principalMayAccess(p, id))),
      },
      webhooks: {
        enabled: config.webhooks.enabled,
        running: watcherState.running,
        accounts: Object.fromEntries(Object.entries(watcherState.accounts).filter(([id]) => principalMayAccess(p, id))),
      },
    });
  }));

  router.get('/audit', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const v = parseQuery(auditQuery, req);
    // A caller limited to some accounts reads only rows of those accounts (never rows without an account)
    if (p.accounts !== null && v.account && !p.accounts.includes(v.account)) {
      throw new MailError('forbidden', 'This caller may not use this account.');
    }
    const limit = v.limit ?? 50;
    const rows = listAudit(dbsOf(deps).audit, {
      ...(p.accounts !== null ? { account_ids: p.accounts } : {}),
      limit,
      ...(v.before_id !== undefined ? { before_id: v.before_id } : {}),
      ...(v.actor ? { actor: v.actor } : {}),
      ...(v.action ? { action: v.action } : {}),
      ...(v.account ? { account_id: v.account } : {}),
    });
    res.json({ entries: rows, next_before_id: rows.length === limit ? rows[rows.length - 1].id : null });
  }));

  const doc = buildOpenApi(config);
  router.get('/openapi.json', requireRole('read'), (_req, res) => {
    res.json(doc);
  });
}
