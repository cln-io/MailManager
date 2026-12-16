/**
 * Webhooks (docs/WEBHOOKS.md, SCOPE §17): builds the store, the sender and — only with MAILMANAGER_WEBHOOKS_ENABLED —
 * the watcher. `webhooksOf(deps)` answers the runtime of a Deps that was built without one (tests, older callers):
 * a store over `deps.db`, a sender, no watcher.
 */
import type { Deps, WebhookRuntime } from '../types.js';
import { createWebhookSender } from './sender.js';
import { createWebhookStore } from './store.js';
import { createWebhookWatcher } from './watcher.js';

export interface WebhookRuntimeOptions {
  now?: () => number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  random?: () => number;
  senderTickMs?: number;
  watcherTickMs?: number;
  /** Build the watcher even when the switch is off (never: tests only). */
  forceWatcher?: boolean;
}

export function createWebhookRuntime(deps: Pick<Deps, 'config' | 'db' | 'accounts' | 'mail'>, opts: WebhookRuntimeOptions = {}): WebhookRuntime {
  const { config, db, accounts, mail } = deps;
  const store = createWebhookStore(db, {
    maxDeliveries: config.webhooks.deliveriesMaxRows, maxBacklog: config.webhooks.maxBacklog,
    heldExpiryDays: Number(config.retentionDays) || 0, now: opts.now,
  });
  const sender = createWebhookSender({ config, store, accounts, mail, now: opts.now, fetch: opts.fetch, random: opts.random, tickMs: opts.senderTickMs });
  const watcher = config.webhooks.enabled || opts.forceWatcher
    ? createWebhookWatcher({ config, accounts, store, mail, now: opts.now, tickMs: opts.watcherTickMs })
    : null;
  return { store, sender, watcher };
}

const lazy = new WeakMap<object, WebhookRuntime>();

export function webhooksOf(deps: Pick<Deps, 'config' | 'db' | 'accounts' | 'mail' | 'webhooks'>): WebhookRuntime {
  if (deps.webhooks) return deps.webhooks;
  let rt = lazy.get(deps);
  if (!rt) {
    const built = createWebhookRuntime(deps);
    rt = { ...built, watcher: null };
    lazy.set(deps, rt);
  }
  return rt;
}
