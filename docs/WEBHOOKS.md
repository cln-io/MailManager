# Webhooks: "mail arrived in this folder" → a signed POST

A webhook tells another service (an ingestion service, a SOAR, a ticket system) that a message arrived in a folder. It carries
ids, not mail: the receiver fetches the message through the REST API with its own key, decides, and may move it.
Off by default. Design and rules: docs/SCOPE.md §18.

## 1. Turning it on

```bash
MAILMANAGER_WEBHOOKS_ENABLED=true
MAILMANAGER_WEBHOOK_ALLOWED_HOSTS=hooks.example.test,pipeline.example.test:8443
MAILMANAGER_WEBHOOK_SECRETS=/run/secrets/mailmanager_webhook_secrets
```

The secrets file is a JSON object keyed `"<account id>/<webhook name>"` (or `"*"` as the default). Each value is a
secret of at least 32 characters, or a `/path` whose file holds it. The file and the paths in it are read again at
every send, so a rotated secret takes effect without a restart.

```json
{ "soc/pipeline": "0f8c…(at least 32 characters)…", "*": "/run/secrets/webhook_default" }
```

Then create the webhook (an admin without an account restriction):

```bash
mailmanager webhooks create soc pipeline --hook-url https://hooks.example.test/mailmanager --folder INBOX
mailmanager webhooks test soc 1          # a signed ping, sent even while the switch is off
```

or `POST /api/v1/accounts/soc/webhooks {"name":"pipeline","url":"https://…","folder":"INBOX","payload":"ids"}`, or
the UI page `#/webhooks/soc`. Every reply carries a `state`:

| state | meaning |
|---|---|
| `active` | arrivals are detected and delivered |
| `disabled` | the webhook is turned off; its pending deliveries are held |
| `blocked_host` | the URL's host is not in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS`: nothing is ever sent to it; deliveries are held |
| `no_secret` | no entry of `MAILMANAGER_WEBHOOK_SECRETS` resolves for it: nothing is sent; deliveries are held |
| `engine_off` | `MAILMANAGER_WEBHOOKS_ENABLED` is false: no watcher, nothing sent (the test ping still works) |

Held deliveries are released when the cause is gone (host added, secret added, webhook on again) — unless they
are older than `MAILMANAGER_RETENTION_DAYS` by then (§4 "When an event can be dropped").

## 2. The request

`POST <url>` with:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `MailManager/<version>` |
| `X-MailManager-Event` | `message.arrived` or `ping` |
| `X-MailManager-Delivery` | the delivery id (a UUID; the same on every retry: the idempotency key) |
| `X-MailManager-Timestamp` | unix seconds when this attempt was signed |
| `X-MailManager-Signature` | `v1=<hex HMAC-SHA256(secret, timestamp + "." + raw body)>` |

Body (`payload: "ids"`, the default — no mail content at all):

```json
{
  "version": 1,
  "event": "message.arrived",
  "delivery_id": "6c1f7b2e-…",
  "attempt": 1,
  "sent_at": "2026-12-16T10:00:00.000Z",
  "account": "soc",
  "webhook": { "id": 1, "name": "pipeline" },
  "destination": "https://hooks.example.test",
  "folder": "INBOX",
  "message": { "id": "m_…", "uid": 4711, "uidvalidity": 1700000000, "received_at": "2026-12-16T09:59:58.000Z", "size": 48213 }
}
```

`payload: "envelope"` adds `envelope: { subject, from, to, cc, date, message_id, size, has_attachments, flags }`,
read from the mailbox at send time — never a body, never an attachment. If the message is no longer there (moved
or expunged before the send), the delivery still goes out with `"envelope_unavailable": true` instead.

`webhook` and `destination` are inside the signed body. **A receiver must check that `destination` equals its own
origin** (and, if it serves several webhooks, that `webhook` is one it expects): with a secret shared between
webhooks (the `"*"` default) that is what stops an event meant for another receiver from being replayed to it.
Per-webhook secrets are recommended over `"*"`; the diagnose report has an info finding `webhook_shared_secret`
when two enabled webhooks resolve to the same secret.

`ping` (from "Send test") has the same headers and body fields except `message` (delivery id `ping-<uuid>`).

## 3. Verifying a request

Use the RAW body bytes (before any JSON parsing), compare in constant time, and refuse a timestamp more than
**5 minutes** from your clock (replay window). Then remember `X-MailManager-Delivery` ids you have handled.

Node:

```js
const crypto = require('node:crypto');
function verify(secret, headers, rawBody) {          // rawBody: Buffer of the request body
  const ts = headers['x-mailmanager-timestamp'], sig = String(headers['x-mailmanager-signature'] || '');
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = 'v1=' + crypto.createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest('hex');
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
```

Python:

```python
import hmac, hashlib, time
def verify(secret: bytes, headers, raw_body: bytes) -> bool:
    ts, sig = headers.get("X-MailManager-Timestamp", ""), headers.get("X-MailManager-Signature", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300: return False
    want = "v1=" + hmac.new(secret, ts.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, want)
```

After the signature, check `destination` (and `webhook`) as above.

## 4. Delivery, retries, idempotency

- Success = any 2xx within `MAILMANAGER_WEBHOOK_TIMEOUT_MS` (default 10 s). At most 4 KiB of the response is read and
  discarded; it is never stored or logged.
- **Redirects are never followed**: a 3xx is a failure (`redirect_refused`).
- Retries after 1 min, 5 min, 15 min, 1 h, 6 h (±20 % jitter); after `MAILMANAGER_WEBHOOK_MAX_ATTEMPTS` (default 6)
  attempts the delivery is `failed` (`last_error: too_many_attempts`). A failed delivery can be queued again:
  `mailmanager webhook-deliveries retry soc <id>` / `POST …/webhook-deliveries/:did/retry` (attempts reset).
- Every attempt carries the same delivery id: a receiver that already handled it should answer 2xx and do nothing.
- At-least-once: a crash between the send and the "delivered" write sends the same delivery again.
- **No ordering guarantee**, not even per webhook. One request at a time per webhook, at most 4 at once overall.
- Error codes (closed list): `timeout`, `connect_failed`, `tls_failed`, `http_4xx`, `http_5xx`, `redirect_refused`,
  `blocked_host`, `no_secret`, `too_many_attempts`, `mailbox_unavailable` (the envelope could not be read because the
  mailbox was unreachable; retried like a send failure), `backlog_overflow`, `expired_held` (the event was dropped,
  see below).
- The outbox (`webhook_deliveries`): undelivered rows (`pending`, `held`) are never pruned; delivered and failed
  rows are history, pruned by `MAILMANAGER_RETENTION_DAYS` (counted from when the row finished) and
  `MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS` (default 5000) in the same daily prune as the audit log.

### When an event can be dropped

An arrival the watcher recorded is delivered, or stays `pending` / `held`, except in exactly two cases:

| case | what happens | code |
|---|---|---|
| the webhook already has `MAILMANAGER_WEBHOOK_MAX_BACKLOG` (default 1000) undelivered deliveries when a new arrival is recorded (receiver down or too slow for longer than the backlog lasts) | its OLDEST undelivered delivery is marked `failed` — the newest 1000 are kept | `backlog_overflow` |
| a delivery stayed `held` (webhook disabled, host not allowed, no secret, account disabled) longer than `MAILMANAGER_RETENTION_DAYS` after it arrived | it is marked `failed` (never with retention 0) | `expired_held` |

How you see it:
- the server logs one warning per webhook when an overflow episode starts (`webhook backlog full: …`, with the
  account id, webhook id, rows and the limit) and one info line with the total dropped when the backlog is below the
  limit again; an expiry logs one warning per webhook with the count;
- the delivery list (`mailmanager webhook-deliveries soc --status failed`, the UI, `GET …/webhook-deliveries`)
  shows the code in `last_error`;
- `mailmanager diagnose` shows `webhooks.accounts[].dropped` (per webhook: `backlog_overflow`, `expired_held`,
  `last_at`) and raises `webhook_backlog_overflow` / `webhook_held_expired` (warn) naming the webhook id and count,
  as long as those failed rows are still in the history.

A dropped delivery can be retried like any failed one once the backlog has room again (a retry into a full backlog
answers 409). Size: one webhook's full backlog is ~0.4 MiB on disk typically, at most ~8.6 MiB (docs/SCOPE.md §9).

## 5. Detection

A watcher beside the rule engine polls each enabled account every `max(poll_interval_sec,
MAILMANAGER_WEBHOOKS_MIN_POLL_SEC)` seconds (default minimum 30) and reads the new UIDs of each watched folder above
its own cursor, at most `MAILMANAGER_WEBHOOKS_MAX_PER_POLL` (default 200) per poll. A new webhook starts at the
folder's current end: **mail already in the folder never fires**. The deliveries are written in the same database
transaction as the cursor advance, so a crash never loses or duplicates an arrival. A UIDVALIDITY change (the folder
was recreated) resets the cursor to the new end with one warning line: messages in the recreated folder do not fire.

**Rules and webhooks run independently.** A rule may move the message in the same interval; the webhook still fires
for the arrival, with the id it had in the watched folder. A receiver that gets 404 `message_not_found` or 409
`stale_message_id` for that id should search by Message-ID (`GET …/messages?folder=<target>&message_id=<…>`; the
`envelope` payload carries it) — see docs/INTEGRATING.md.

## 6. Why the allow list is an environment variable (SSRF)

A webhook makes the server send HTTP requests to an address someone typed. Without a limit that is a
server-side request forgery tool: the request comes from inside your network and could reach admin consoles,
cloud metadata endpoints or anything else the container can reach. So:

- **Only hosts in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` are ever contacted.** Entries are `host`, `host:port` (https)
  or `http://host:port` (plain http, port required), matched exactly and case-insensitively; no wildcards, no IP
  ranges. A webhook to any other host can be stored, but is never sent to (`blocked_host`).
- The list is set by whoever runs the container, not through the API: an API key or a compromised admin account
  cannot widen it.
- https only, unless the allow-list entry itself is written `http://host:port`.
- No `user:password@` in the URL (refused), no `#fragment`, at most 2048 characters.
- Redirects are never followed, so an allowed host cannot bounce the request elsewhere.
- Outbound requests honour the Node proxy settings: with `NODE_USE_ENV_PROXY=1`, `HTTPS_PROXY` / `HTTP_PROXY` /
  `NO_PROXY` apply (the allow-list check is on the webhook URL's host, before any proxy).

Creating, deleting, testing, enabling or changing a webhook (any field — a rename changes which secret signs) needs
an admin without an account restriction; a restricted admin may only turn a webhook off. Reading needs role read.

## 7. Secrets and privacy

- Signing secrets come only from `MAILMANAGER_WEBHOOK_SECRETS`; they never enter the API, the database, the UI or a
  log.
- **The whole URL after the origin is treated as secret** (receivers put tokens in the path and the query): replies
  to anyone but an unrestricted admin show `<scheme>://<host[:port]>/…`; `url_has_query` says whether there is a
  query. The URL, its host, path and query are never logged and never in the diagnose report (hosts only as
  tokens).
- Logs name account id, webhook id, delivery id, UIDs, attempt, status code, error code and duration — never a URL,
  a host, a folder, a subject, an address, a secret or a response body.
- Webhook changes, tests and retries are audit rows (`webhook.create|update|delete|test`, `webhook_delivery.retry`,
  arguments as a digest). Deliveries are not audit rows; they are the outbox.

## 8. What it does not do

- No body, no attachment, no header block in any payload (fetch through the API).
- No ordering guarantee; no exactly-once (use the delivery id).
- No events for move, flag, delete or a message leaving a folder — arrivals only.
- No rule action "call a webhook" in v1 (§12 of SCOPE).
- No MCP tool for webhooks in v1.
- No signing with public keys; one shared HMAC secret per webhook (or the `"*"` default).
