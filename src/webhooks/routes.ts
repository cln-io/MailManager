/**
 * Webhook routes (docs/API.md "Webhooks", SCOPE §17), mounted on the /api/v1 router (paths relative to it).
 *
 *   GET    /accounts/:id/webhooks                          read                 { webhooks: WebhookView[] }
 *   POST   /accounts/:id/webhooks                          unrestricted admin   201 WebhookView
 *   GET    /accounts/:id/webhooks/:wid                     read                 WebhookView
 *   PATCH  /accounts/:id/webhooks/:wid                     admin (*)            WebhookView
 *   DELETE /accounts/:id/webhooks/:wid                     unrestricted admin   { ok: true, id }
 *   POST   /accounts/:id/webhooks/:wid/test                unrestricted admin   { ok, status_code, code, ms }
 *   GET    /accounts/:id/webhook-deliveries                read                 { deliveries, next_before_id }
 *   POST   /accounts/:id/webhook-deliveries/:did/retry     unrestricted admin   { ok: true, delivery }
 *
 * (*) A webhook decides where mailbox events are sent and which signing secret it uses (secrets are keyed
 * "<account>/<webhook name>", so a rename is a secret change): every change other than `enabled: false` needs an admin
 * WITHOUT an account restriction. A restricted admin may only turn a webhook of its own accounts off.
 *
 * The whole URL after the origin is a secret (receivers put tokens in the path and the query): every reply shows it
 * as `<scheme>://<host[:port]>/…` unless the caller is an unrestricted admin; `url_has_query` says whether there is a
 * query. An account the caller may not see answers like a
 * missing one (404 account_not_found). Changes, tests and retries are audited (arguments as a digest only).
 */
import type { Request, Router } from 'express';
import { asyncRoute, principalOf, requireRole, requireUnrestrictedAdmin } from '../api/http.js';
import { MailError, type Account, type Deps, type Principal, type Webhook, type WebhookDeliveryStatus, type WebhookState } from '../types.js';
import { webhooksOf } from './index.js';
import { webhookState } from './state.js';
import { DELIVERIES_MAX_LIMIT, parseWebhookCreate, parseWebhookPatch } from './store.js';
import { maskWebhookUrl } from './url.js';

export const WEBHOOK_ADMIN_MESSAGE = 'changing where mailbox events are sent needs an admin without an account restriction';
const DELIVERIES_LIMIT_DEFAULT = 50;
const STATUSES: readonly WebhookDeliveryStatus[] = ['pending', 'delivered', 'failed', 'held'];

type RouteDeps = Pick<Deps, 'config' | 'db' | 'accounts' | 'audit' | 'mail' | 'webhooks'>;

export interface WebhookView extends Webhook {
  url_has_query: boolean;
  state: WebhookState;
}

function paramOf(req: Request, name: string): string {
  const v = (req.params as Record<string, unknown>)[name];
  return typeof v === 'string' ? v : '';
}

function idParam(raw: string): number | null {
  return /^\d{1,15}$/.test(raw) && Number(raw) >= 1 ? Number(raw) : null;
}

function positiveInt(raw: unknown, what: string, max?: number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw) || Number(raw) < 1 || (max !== undefined && Number(raw) > max)) {
    throw new MailError('invalid_argument', `${what} must be an integer${max !== undefined ? ` from 1 to ${max}` : ''}`);
  }
  return Number(raw);
}

function accountFor(deps: RouteDeps, p: Principal, id: string): Account {
  const account = id ? deps.accounts.get(id) : null;
  if (!account || (p.accounts !== null && !p.accounts.includes(account.id))) throw new MailError('account_not_found', 'account not found');
  return account;
}

const unrestricted = (p: Principal): boolean => p.role === 'admin' && p.accounts === null;

function audited<T>(deps: RouteDeps, p: Principal, action: string, accountId: string, args: unknown, fn: () => T): T {
  const entry = deps.audit.begin({ principal: p, via: 'rest', action, accountId, args });
  try {
    const out = fn();
    entry.done('ok');
    return out;
  } catch (e) {
    entry.done('error', e instanceof MailError ? e.code : 'internal');
    throw e;
  }
}

export function registerWebhookRoutes(router: Router, deps: RouteDeps): void {
  const rt = (): ReturnType<typeof webhooksOf> => webhooksOf(deps);

  const view = (w: Webhook, p: Principal): WebhookView => {
    let hasQuery: boolean;
    try { hasQuery = new URL(w.url).search !== ''; } catch { hasQuery = false; }
    return { ...w, url: unrestricted(p) ? w.url : maskWebhookUrl(w.url), url_has_query: hasQuery, state: webhookState(w, deps.config.webhooks) };
  };

  const hookFor = (accountId: string, req: Request): Webhook => {
    const wid = idParam(paramOf(req, 'wid'));
    const w = wid === null ? null : rt().store.get(accountId, wid);
    if (!w) throw new MailError('not_found', 'webhook not found');
    return w;
  };

  router.get('/accounts/:id/webhooks', requireRole('read'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    res.json({ webhooks: rt().store.list(account.id).map(w => view(w, p)) });
  }));

  router.post('/accounts/:id/webhooks', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    requireUnrestrictedAdmin(p, WEBHOOK_ADMIN_MESSAGE);
    const input = parseWebhookCreate(req.body);
    const w = audited(deps, p, 'webhook.create', account.id, input, () => rt().store.create(account.id, input));
    res.status(201).json(view(w, p));
  }));

  router.get('/accounts/:id/webhooks/:wid', requireRole('read'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    res.json(view(hookFor(account.id, req), p));
  }));

  router.patch('/accounts/:id/webhooks/:wid', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    const w = hookFor(account.id, req);
    const patch = parseWebhookPatch(req.body);
    // only `enabled: false` is open to a restricted admin: a rename changes which secret signs (keyed by name)
    const needsUnrestricted = Object.keys(patch).some(k => !(k === 'enabled' && patch.enabled === false));
    if (needsUnrestricted) requireUnrestrictedAdmin(p, WEBHOOK_ADMIN_MESSAGE);
    const updated = audited(deps, p, 'webhook.update', account.id, { id: w.id, patch }, () => rt().store.update(account.id, w.id, patch));
    res.json(view(updated, p));
  }));

  router.delete('/accounts/:id/webhooks/:wid', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    requireUnrestrictedAdmin(p, WEBHOOK_ADMIN_MESSAGE);
    const w = hookFor(account.id, req);
    audited(deps, p, 'webhook.delete', account.id, { id: w.id }, () => {
      if (!rt().store.remove(account.id, w.id)) throw new MailError('not_found', 'webhook not found');
    });
    res.json({ ok: true, id: w.id });
  }));

  router.post('/accounts/:id/webhooks/:wid/test', requireRole('admin'), asyncRoute(async (req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    requireUnrestrictedAdmin(p, WEBHOOK_ADMIN_MESSAGE);
    const w = hookFor(account.id, req);
    const entry = deps.audit.begin({ principal: p, via: 'rest', action: 'webhook.test', accountId: account.id, args: { id: w.id } });
    let r;
    try {
      r = await rt().sender.test(w);
    } catch (e) {
      entry.done('error', e instanceof MailError ? e.code : 'internal');
      throw e;
    }
    entry.done(r.ok ? 'ok' : 'error');
    res.json({ ok: r.ok, status_code: r.status_code, code: r.code, ms: r.ms });
  }));

  router.get('/accounts/:id/webhook-deliveries', requireRole('read'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    const q = req.query as Record<string, unknown>;
    for (const k of Object.keys(q)) if (!['limit', 'before_id', 'webhook_id', 'status'].includes(k)) throw new MailError('invalid_argument', 'invalid request: unknown query parameter');
    const limit = positiveInt(q.limit, 'limit', DELIVERIES_MAX_LIMIT) ?? DELIVERIES_LIMIT_DEFAULT;
    const beforeId = positiveInt(q.before_id, 'before_id');
    const webhookId = positiveInt(q.webhook_id, 'webhook_id');
    let status: WebhookDeliveryStatus | undefined;
    if (q.status !== undefined) {
      if (typeof q.status !== 'string' || !(STATUSES as readonly string[]).includes(q.status)) throw new MailError('invalid_argument', 'status must be one of pending, delivered, failed, held');
      status = q.status as WebhookDeliveryStatus;
    }
    res.json(rt().store.listDeliveries(account.id, { limit, before_id: beforeId, webhook_id: webhookId, status }));
  }));

  router.post('/accounts/:id/webhook-deliveries/:did/retry', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const account = accountFor(deps, p, paramOf(req, 'id'));
    requireUnrestrictedAdmin(p, WEBHOOK_ADMIN_MESSAGE);
    const did = idParam(paramOf(req, 'did'));
    const store = rt().store;
    const d = did === null ? null : store.delivery(did);
    if (!d || d.account_id !== account.id) throw new MailError('not_found', 'delivery not found');
    audited(deps, p, 'webhook_delivery.retry', account.id, { id: d.id }, () => {
      if (!store.retry(account.id, d.id, new Date().toISOString())) throw new MailError('conflict', 'only a failed delivery can be retried');
    });
    res.json({ ok: true, delivery: store.delivery(d.id) });
  }));
}
