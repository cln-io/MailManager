/**
 * The webhook sender (docs/WEBHOOKS.md): signs and POSTs events, works the outbox (webhook_deliveries).
 *
 * One request:
 *   allow list (blocked_host: nothing is contacted) → signing secret (no_secret: nothing is sent) → body (version 1)
 *   → POST with `redirect: 'manual'` (a 3xx is a failed delivery, never followed) and a timeout → at most 4 KiB of
 *   the response is read and thrown away (never stored, never logged) → 2xx = success.
 * Headers: X-MailManager-Event, X-MailManager-Delivery (the idempotency key), X-MailManager-Timestamp (unix s),
 * X-MailManager-Signature `v1=<hex HMAC-SHA256(secret, timestamp + "." + body)>`, Content-Type, User-Agent.
 * The global fetch honours NODE_USE_ENV_PROXY / HTTPS_PROXY / NO_PROXY: through a proxy, the proxy connects.
 *
 * The outbox loop (only while MAILMANAGER_WEBHOOKS_ENABLED): every tick, held rows of webhooks that became
 * deliverable go back to pending, pending rows of webhooks that cannot deliver go to held, then due rows are sent —
 * per webhook one at a time (concurrency 1), at most GLOBAL_CONCURRENCY webhooks at once. A failure is retried after
 * 1 m, 5 m, 15 m, 1 h, 6 h (± 20 % jitter) until MAILMANAGER_WEBHOOK_MAX_ATTEMPTS, then the row is `failed`.
 * At most once a minute, held rows older than the retention days expire (`failed` / `expired_held`, one warn line
 * per webhook). The sender reads open rows only (store.due / openDelivery / heldWebhookIds): the prune never
 * removes them, so no event it is working on can vanish under it.
 * Arrival order per webhook is NOT promised (a retried row is overtaken by later ones).
 *
 * Logs: account, webhook and delivery ids, UID, attempt, status code, error code, ms. Never the URL, host, query,
 * secret, response body, folder name, subject or address.
 */
import { withRun } from '../diagnose/context.js';
import crypto from 'node:crypto';
import { buildInfo } from '../build-info.js';
import { log } from '../log.js';
import { encodeMessageId } from '../mail/message-id.js';
import {
  isMailError, WEBHOOKS_PRINCIPAL_SUB,
  type AccountStore, type CallOptions, type Config, type MailService, type Principal, type Webhook, type WebhookDelivery,
  type WebhookErrorCode, type WebhookSender, type WebhookSendResult, type WebhookStore,
} from '../types.js';
import { blockReason } from './state.js';
import { webhookOrigin } from './url.js';

export const WEBHOOKS_PRINCIPAL: Principal = Object.freeze({
  kind: 'api_key',
  name: 'webhooks',
  sub: WEBHOOKS_PRINCIPAL_SUB,
  role: 'read',
  accounts: null,
  groups: [],
  scopes: [],
  clientId: '',
}) as Principal;

const CALL: CallOptions = Object.freeze({ via: 'webhooks' }) as CallOptions;

export const BACKOFF_SEC = [60, 300, 900, 3600, 21_600] as const;
export const RESPONSE_READ_MAX = 4096;
export const GLOBAL_CONCURRENCY = 4;
/** Rows one webhook works through in one tick (the rest wait for the next tick). */
const PER_WEBHOOK_BATCH = 25;
const DUE_BATCH = 200;
/** Held rows are checked for expiry at most this often. */
const EXPIRE_EVERY_MS = 60_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface WebhookSenderDeps {
  config: Pick<Config, 'webhooks'>;
  store: WebhookStore;
  accounts: Pick<AccountStore, 'get'>;
  mail: Pick<MailService, 'listSince'>;
  now?: () => number;
  /** 0..1, for the backoff jitter (tests). */
  random?: () => number;
  fetch?: FetchLike;
  tickMs?: number;
}

/** The signature header value for a timestamp and raw body. */
export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  return `v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

/** Seconds to wait after the `attempt`-th failure (1-based), with ±20 % jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = BACKOFF_SEC[Math.min(Math.max(attempt, 1), BACKOFF_SEC.length) - 1] * 1000;
  return Math.round(base * (0.8 + 0.4 * Math.min(1, Math.max(0, random()))));
}

const TLS_CODES = /CERT|SSL|TLS|EPROTO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/;

/** A fetch rejection → one code of the closed list (from error names / codes only, never a message). */
export function classifyFetchError(e: unknown): WebhookErrorCode {
  const err = e as { name?: string; code?: string; cause?: { name?: string; code?: string; cause?: { code?: string } } } | null;
  const names = [err?.name, err?.cause?.name].filter(Boolean).join(' ');
  const codes = [err?.code, err?.cause?.code, err?.cause?.cause?.code].filter((c): c is string => typeof c === 'string');
  if (/TimeoutError|AbortError/.test(names) || codes.some(c => /TIMEOUT|ETIMEDOUT/.test(c))) return 'timeout';
  if (codes.some(c => TLS_CODES.test(c))) return 'tls_failed';
  return 'connect_failed';
}

function statusCode(status: number): WebhookErrorCode | null {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) return 'redirect_refused';
  if (status >= 400 && status < 500) return 'http_4xx';
  return 'http_5xx';
}

/** Reads at most RESPONSE_READ_MAX bytes of the response and throws them away; never throws. */
async function drain(res: Response): Promise<void> {
  const body = res.body;
  if (!body) return;
  const reader = body.getReader();
  let read = 0;
  try {
    while (read < RESPONSE_READ_MAX) {
      const { done, value } = await reader.read();
      if (done) return;
      read += value?.byteLength ?? 0;
    }
  } catch { /* the reply is discarded anyway */ } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
}

export interface PostInput {
  webhook: Pick<Webhook, 'id' | 'account_id' | 'name' | 'url'>;
  event: 'message.arrived' | 'ping';
  deliveryId: string;
  /** The body without `sent_at` (added at send time). */
  body: Record<string, unknown>;
}

export function createWebhookSender(deps: WebhookSenderDeps): WebhookSender & { post(input: PostInput): Promise<WebhookSendResult> } {
  const { store, accounts, mail } = deps;
  const cfg = deps.config.webhooks;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const tickMs = Math.max(10, deps.tickMs ?? 2000);
  const userAgent = `MailManager/${buildInfo().version}`;

  let timer: NodeJS.Timeout | null = null;
  let started = false;
  let stopping = false;
  let current: Promise<number> | null = null;
  let lastExpiryAt = Number.NEGATIVE_INFINITY;

  function expireHeld(nowMs: number): void {
    if (nowMs - lastExpiryAt < EXPIRE_EVERY_MS) return;
    lastExpiryAt = nowMs;
    for (const e of store.expireHeld(new Date(nowMs).toISOString())) {
      log.webhooks.warn('held webhook deliveries expired (failed, expired_held): the webhook stayed undeliverable past the retention days', { account: e.account_id, webhook: e.webhook_id, rows: e.rows });
    }
  }

  /** One signed POST. Never throws; never contacts a destination that is not allow-listed. */
  async function post(input: PostInput): Promise<WebhookSendResult> {
    const t0 = now();
    const reason = blockReason(input.webhook, cfg);
    if (reason) return { ok: false, status_code: null, code: reason, ms: 0 };
    const secret = cfg.resolveSecret(input.webhook.account_id, input.webhook.name);
    if (secret.status !== 'found') return { ok: false, status_code: null, code: 'no_secret', ms: 0 };
    const ts = Math.floor(now() / 1000);
    const raw = JSON.stringify({ ...input.body, sent_at: new Date(now()).toISOString() });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': userAgent,
      'X-MailManager-Event': input.event,
      'X-MailManager-Delivery': input.deliveryId,
      'X-MailManager-Timestamp': String(ts),
      'X-MailManager-Signature': signWebhook(secret.secret, ts, raw),
    };
    let res: Response;
    try {
      res = await doFetch(input.webhook.url, { method: 'POST', headers, body: raw, redirect: 'manual', signal: AbortSignal.timeout(cfg.timeoutMs) });
    } catch (e) {
      return { ok: false, status_code: null, code: classifyFetchError(e), ms: now() - t0 };
    }
    await drain(res);
    const code = statusCode(res.status);
    return { ok: code === null, status_code: res.status, code, ms: now() - t0 };
  }

  /** The body of a message.arrived delivery; `retry` = a retryable mailbox error while reading the envelope. */
  async function arrivalBody(w: Webhook, d: WebhookDelivery): Promise<{ body: Record<string, unknown> } | { retry: true }> {
    const body: Record<string, unknown> = {
      version: 1,
      event: 'message.arrived',
      delivery_id: d.delivery_id,
      attempt: d.attempts + 1,
      account: d.account_id,
      webhook: { id: w.id, name: w.name },
      destination: webhookOrigin(w.url),
      folder: d.folder,
      message: {
        id: encodeMessageId({ folder: d.folder, uidvalidity: d.uidvalidity, uid: d.uid }),
        uid: d.uid,
        uidvalidity: d.uidvalidity,
        received_at: d.received_at,
        size: d.size,
      },
    };
    if (w.payload !== 'envelope') return { body };
    try {
      const [m] = await mail.listSince(WEBHOOKS_PRINCIPAL, d.account_id, d.folder, Math.max(0, d.uid - 1), 1, [], CALL);
      if (m && m.ref.uid === d.uid && m.ref.uidvalidity === d.uidvalidity) {
        body.envelope = {
          subject: m.subject, from: m.from, to: m.to, cc: m.cc, date: m.date, message_id: m.message_id,
          size: m.size, has_attachments: m.has_attachments, flags: m.flags,
        };
      } else {
        body.envelope_unavailable = true;
      }
    } catch (e) {
      if (isMailError(e) && e.retryable) return { retry: true };
      body.envelope_unavailable = true;
    }
    return { body };
  }

  function fail(w: Webhook, d: WebhookDelivery, code: WebhookErrorCode, status: number | null, ms: number): void {
    const attempt = d.attempts + 1;
    const giveUp = attempt >= cfg.maxAttempts;
    const nowMs = now();
    const next = giveUp ? null : new Date(nowMs + backoffMs(attempt, random)).toISOString();
    // the delivery row of a give-up says too_many_attempts; the webhook row keeps the real cause of its last attempt
    store.markFailed(d.id, giveUp ? 'too_many_attempts' : code, status, next, new Date(nowMs).toISOString(), code);
    const fields = { account: d.account_id, webhook: w.id, delivery: d.id, uid: d.uid, attempt, code, ...(status !== null ? { status } : {}), ms };
    if (giveUp) log.webhooks.warn('webhook delivery failed: no more attempts', fields);
    else log.webhooks.info('webhook delivery failed: will retry', fields);
  }

  async function attempt(w: Webhook, d: WebhookDelivery): Promise<void> {
    const built = await arrivalBody(w, d);
    if ('retry' in built) { fail(w, d, 'mailbox_unavailable', null, 0); return; }
    const r = await post({ webhook: w, event: 'message.arrived', deliveryId: d.delivery_id, body: built.body });
    if (r.ok && r.status_code !== null) {
      store.markDelivered(d.id, r.status_code, new Date(now()).toISOString());
      log.webhooks.info('webhook delivered', { account: d.account_id, webhook: w.id, delivery: d.id, uid: d.uid, attempt: d.attempts + 1, status: r.status_code, ms: r.ms });
      return;
    }
    if (r.code === 'blocked_host' || r.code === 'no_secret') {
      // the configuration changed between the check and the send: hold, do not count an attempt
      store.hold(w.id, r.code, new Date(now()).toISOString());
      return;
    }
    fail(w, d, r.code ?? 'http_5xx', r.status_code, r.ms);
  }

  /** null = deliverable now; otherwise the hold reason (null code = disabled webhook or account). */
  function holdReason(w: Webhook | null): { code: WebhookErrorCode | null } | null {
    if (!w || !w.enabled) return { code: null };
    const account = accounts.get(w.account_id);
    if (!account || !account.enabled) return { code: null };
    const reason = blockReason(w, cfg);
    return reason ? { code: reason } : null;
  }

  async function runOnceInner(): Promise<number> {
    expireHeld(now());
    const nowIso = new Date(now()).toISOString();
    for (const wid of store.heldWebhookIds()) {
      const w = store.byId(wid);
      if (w && holdReason(w) === null) {
        const n = store.release(wid, nowIso);
        if (n) log.webhooks.info('held webhook deliveries released', { account: w.account_id, webhook: wid, rows: n });
      }
    }
    const due = store.due(nowIso, DUE_BATCH);
    const byWebhook = new Map<number, WebhookDelivery[]>();
    for (const d of due) {
      const list = byWebhook.get(d.webhook_id) ?? [];
      if (list.length < PER_WEBHOOK_BATCH) list.push(d);
      byWebhook.set(d.webhook_id, list);
    }
    const work: Array<{ w: Webhook; rows: WebhookDelivery[] }> = [];
    for (const [wid, rows] of byWebhook) {
      const w = store.byId(wid);
      const hold = holdReason(w);
      if (hold) {
        const n = store.hold(wid, hold.code, nowIso);
        if (n) log.webhooks.info('webhook deliveries held', { account: rows[0].account_id, webhook: wid, rows: n, ...(hold.code ? { code: hold.code } : {}) });
        continue;
      }
      work.push({ w: w!, rows });
    }
    let attempts = 0;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < work.length && !stopping) {
        const { w, rows } = work[next++];
        for (const d of rows) {
          if (stopping) return;
          try {
            await attempt(w, d);
          } catch (e) {
            log.webhooks.error('webhook delivery crashed', { account: d.account_id, webhook: w.id, delivery: d.id, error: e instanceof Error ? e.name : 'error' });
          }
          attempts++;
          // a hold (configuration changed mid-batch) stops this webhook's batch
          const after = store.openDelivery(d.id);
          if (after?.status === 'held') break;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(GLOBAL_CONCURRENCY, work.length) }, worker));
    return attempts;
  }

  let lastPassAt: string | null = null;
  let lastPassAttempts: number | null = null;
  function runOnce(): Promise<number> {
    if (current) return current;
    current = withRun('webhook_send', () => runOnceInner()).catch(e => {
      log.webhooks.error('webhook sender pass failed', { error: e instanceof Error ? e.name : 'error' });
      return 0;
    }).then(n => { lastPassAt = new Date().toISOString(); lastPassAttempts = n; return n; }).finally(() => { current = null; });
    return current;
  }

  function schedule(): void {
    if (!started || stopping) return;
    timer = setTimeout(() => { void runOnce().finally(schedule); }, tickMs);
    timer.unref();
  }

  return {
    post,

    async test(webhook) {
      const deliveryId = `ping-${crypto.randomUUID()}`;
      const r = await post({
        webhook, event: 'ping', deliveryId,
        body: {
          version: 1, event: 'ping', delivery_id: deliveryId, attempt: 1, account: webhook.account_id,
          webhook: { id: webhook.id, name: webhook.name }, destination: webhookOrigin(webhook.url), folder: webhook.folder,
        },
      });
      log.webhooks.info('webhook test sent', { account: webhook.account_id, webhook: webhook.id, ok: r.ok, ...(r.status_code !== null ? { status: r.status_code } : {}), ...(r.code ? { code: r.code } : {}), ms: r.ms });
      return r;
    },

    runOnce,

    detail() {
      return { running: started && !stopping, tick_ms: tickMs, last_pass_at: lastPassAt, last_pass_attempts: lastPassAttempts, in_pass: current !== null };
    },

    start() {
      if (started) return;
      started = true;
      stopping = false;
      log.webhooks.info('webhook sender started', { tick_ms: tickMs, max_attempts: cfg.maxAttempts });
      schedule();
    },

    async stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!started) { await current; return; }
      stopping = true;
      await current;
      started = false;
      stopping = false;
      log.webhooks.info('webhook sender stopped');
    },
  };
}
