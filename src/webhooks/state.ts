/**
 * The one answer to "would this webhook be delivered now, and if not why" (routes, sender, diagnose, UI).
 *
 *   disabled      the webhook's own switch is off
 *   blocked_host  its URL's scheme + host + port is not an entry of MAILMANAGER_WEBHOOK_ALLOWED_HOSTS
 *   no_secret     MAILMANAGER_WEBHOOK_SECRETS has no usable secret for "<account>/<name>" nor "*"
 *   engine_off    MAILMANAGER_WEBHOOKS_ENABLED is false (nothing is sent; an explicit test still is)
 *   active        all of the above pass
 */
import type { Webhook, WebhookErrorCode, WebhooksConfig, WebhookState } from '../types.js';
import { isAllowed } from './url.js';

/** Why the webhook cannot be sent to right now, ignoring the global switch; null = it can. */
export function blockReason(w: Pick<Webhook, 'account_id' | 'name' | 'url'>, cfg: WebhooksConfig): Extract<WebhookErrorCode, 'blocked_host' | 'no_secret'> | null {
  if (!isAllowed(w.url, cfg.allowedHosts)) return 'blocked_host';
  let found: boolean;
  try { found = cfg.resolveSecret(w.account_id, w.name).status === 'found'; } catch { found = false; }
  return found ? null : 'no_secret';
}

export function webhookState(w: Pick<Webhook, 'account_id' | 'name' | 'url' | 'enabled'>, cfg: WebhooksConfig): WebhookState {
  if (!w.enabled) return 'disabled';
  const reason = blockReason(w, cfg);
  if (reason) return reason;
  return cfg.enabled ? 'active' : 'engine_off';
}
