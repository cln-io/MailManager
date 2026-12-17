# Integrating a calling service

How another production service (an ingestion service, your analysis pipeline) reads and moves mail in a shared
mailbox through MailManager: the list / get / move flow (§2), push with webhooks (§2a), the pull flow with the
caller's own cursor (§2b), and the optional move.
Routes and shapes: docs/API.md. Behaviour: docs/SCOPE.md.

## 1. Key provisioning

One API key per calling service and environment. Never share a key between services, never reuse a person's.

```json
{ "name": "ingest-prod", "key": "mm_<64 hex>", "role": "write", "accounts": ["soc"] }
```

- `role`: `read` if the service only reads; `write` if it moves or flags. Never `admin`.
- `accounts`: only the mailboxes this service handles. Another account answers 403 `forbidden` on the mail routes
  and 404 `account_not_found` on `GET /accounts/:id` (it is not listed anywhere for this key).
- Generate: `echo "mm_$(openssl rand -hex 32)"`. The operator adds the entry to the secret `MAILMANAGER_API_KEYS`
  (deploy/swarm/mailmanager.md) and hands the key over a safe channel.
- On the calling side the key is a secret too (e.g. a Docker secret). It is
  sent only as `Authorization: Bearer mm_…`, and never logged.
- Check it: `GET /api/v1/status` answers 200 and lists exactly the allowed accounts.
- Rotation without downtime: the operator adds a second entry with a new name and key, the service switches, the old
  entry is removed (deploy/swarm/mailmanager.md, "Rotate").

For moves, the operator must also set `MAILMANAGER_WRITES_ENABLED=true` and `allow_writes: true` on the account
(docs/SETUP.md §6). Until then every write answers 403 `writes_disabled` / `account_writes_disabled`.

## 2. The flow: list → get → move

Identify a message by its RFC 5322 **Message-ID**, and use the opaque `m_…` id only for the next call. Message ids
are short-lived handles: a move, an expunge or a UIDVALIDITY change voids them.

**List** (new mail, newest first; page with `before_uid`):

```http
GET /api/v1/accounts/soc/messages?folder=INBOX&limit=50
Authorization: Bearer mm_…
```

**Find one message by Message-ID** (when you know it, e.g. from a report):

```http
GET /api/v1/accounts/soc/messages?folder=INBOX&message_id=%3Cabc123%40mail.example.test%3E&limit=5
```

Zero results: the message is not (or no longer) in that folder. More than one: the same Message-ID twice in a
folder — decide by your own rule, do not pick blindly.

**Get** (parsed body, attachment list; `include=headers` when you need them):

```http
GET /api/v1/accounts/soc/messages/m_WyJJTkJPWCIsMTcwMDAwMDAwMCw0MjFd
```

The raw message (`…/raw`) and attachments are audited downloads; fetch them only when you need the bytes.
Everything in a message is untrusted input.

**Move**, always with `expect_message_id`:

```http
POST /api/v1/accounts/soc/messages/m_WyJJTkJPWCIsMTcwMDAwMDAwMCw0MjFd/move
Content-Type: application/json

{ "destination": "Processed", "expect_message_id": "<abc123@mail.example.test>" }
```

```json
{ "ok": true, "new_id": "m_WyJQcm9jZXNzZWQiLDE3MDAwMDAwMDEsODAxXQ" }
```

`expect_message_id` makes MailManager check, right before the move, that the id still points at that message;
otherwise 409 `message_changed` and nothing is moved. `new_id` is `null` when the server does not report the new UID:
find it again with `message_id=` in the destination.

Flags work the same way (`POST …/flags` with `add` / `remove` and `expect_message_id`).

## 2a. Push instead of polling: webhook → GET → move

With a webhook (docs/WEBHOOKS.md) MailManager tells the calling service when mail arrives, so it does not have to list the
folder on a timer. The webhook carries ids (and, with `payload: envelope`, subject / addresses / Message-ID); the service
reads the rest with its own API key, exactly as in section 2:

1. **Receive** `POST /hooks/mailmanager` (on a host in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS`). Verify the signature
   over the raw body and the timestamp (5-minute window), check `destination` equals the receiver's own origin and
   `webhook.name` is the one configured for it, and drop a `delivery_id` already handled. Answer 2xx quickly
   (within `MAILMANAGER_WEBHOOK_TIMEOUT_MS`, default 10 s) and do the work in the background; any other answer
   is retried (1 min, 5 min, 15 min, 1 h, 6 h).
2. **Get** the message: `GET /api/v1/accounts/<account>/messages/<message.id>` (and `/raw` when the bytes are
   needed — an audited download).
3. **Optionally move** it with `expect_message_id`, as in section 2.

**The message may already have moved.** Webhooks and rules run independently: a rule (or a person) may move the
message between the arrival and the caller's GET. Then the id answers 404 `message_not_found` or 409
`stale_message_id`. Do not give up: search by Message-ID in the folder the rule moves to (or the folders you
expect) — `GET …/messages?folder=<folder>&message_id=<Message-ID>` — using the `envelope.message_id` (payload
`envelope`) or the one you read before. With `envelope_unavailable: true` the message was already gone when the
webhook was sent. Delivery is at-least-once and unordered: key your work on `delivery_id` (or on account +
message id).

## 2b. Pulling new mail with a cursor: folder-status → after_uid → raw

A caller that ingests every new message of a folder exactly once 
keeps ITS OWN cursor per folder — `(uidvalidity, last_uid)` — and asks only for what is above it. MailManager keeps
no state for it.

1. **Start / check**: `GET /api/v1/accounts/soc/folder-status?folder=INBOX` →
   `{ "folder": "INBOX", "uidvalidity": 1700000000, "uidnext": 4410, "messages": 1532 }`.
   - No stored cursor: start at `last_uid = uidnext - 1` (only mail that arrives from now on), or at the first UID of
     a backfill window minus one (`GET …/messages?folder=INBOX&after_uid=0&since=<date>&limit=1` → that page's first
     `ref.uid`).
   - Stored `uidvalidity` ≠ the reply's: the server renumbered the folder. Every stored UID and `m_…` id of it is
     void; restart the cursor (above) and rely on your own content dedupe for messages seen before.
2. **List what is new**, oldest first:
   `GET /api/v1/accounts/soc/messages?folder=INBOX&after_uid=<last_uid>&limit=100` → summaries with `id`, `ref.uid`,
   `message_id` and `size`, plus `uidvalidity` (compare it again: the folder may have been renumbered between the
   two calls) and `next_after_uid`.
3. **For each message, in order**: skip it when `size` is over your own cap (record it, advance); else
   `GET …/messages/<id>/raw` (an audited download; 413 `too_large` when over MailManager's cap; 404
   `message_not_found` when it was moved meanwhile — record and advance) and read at most your cap + 1 bytes of the
   body. Store it, THEN advance your cursor to its `ref.uid`. Crashing between the two re-reads the message once;
   your dedupe makes that harmless.
4. Repeat 2–3 while `next_after_uid` is not `null`; then wait your poll interval (or a webhook, §2a) and go to 1.

Moves and flags on the stored messages follow §2: the `m_…` id from the list (or a fresh one found by
`message_id=` in the folder you expect), always with `expect_message_id`.

## 2c. A wake-up-only webhook receiver

A receiver can combine both: pull with section 2b and use a webhook only as a **wake-up**. Its endpoint (for
example `POST /hooks/mailmanager/wake`) verifies the delivery (signature over the raw body, 5-minute window,
`destination` equal to its own origin, `X-MailManager-Delivery` equal to the signed `delivery_id`, each delivery id
acted on once) and then polls the matching account's folder at once. It reads nothing else from the body — no
`message`, no `envelope` — so payload `ids` is enough, and a forged or replayed delivery can cost at most one extra
poll. An account or folder the receiver does not read should answer 200 and do nothing.

Pairing, on a private Docker network where MailManager reaches the receiver as `ingest:3000`:

```bash
# MailManager
MAILMANAGER_WEBHOOKS_ENABLED=true
MAILMANAGER_WEBHOOK_ALLOWED_HOSTS=http://ingest:3000             # plain http: the entry itself says http://
MAILMANAGER_WEBHOOK_SECRETS=/run/secrets/MAILMANAGER_WEBHOOK_SECRETS   # { "soc/pipeline": "<secret, ≥ 32 chars>" }
mailmanager webhooks create soc pipeline --hook-url http://ingest:3000/hooks/mailmanager/wake --folder INBOX
mailmanager webhooks test soc <id>                                  # a signed ping → 200 { ok: true }

# The receiver: the same secret, and its own origin (= the signed destination), in its own configuration
```

- One webhook per folder the receiver reads (a webhook names one folder); give it its own secret rather than `"*"`.
- Let MailManager call the receiver directly on the private network, not through a single-sign-on proxy; if it
  must go through such a proxy, the proxy needs an unauthenticated rule for exactly that path.
- Keep polling on in the receiver as the backstop, so its poll interval may be long (e.g. 900 s). The detection
  delay on this side is `max(poll_interval_sec, MAILMANAGER_WEBHOOKS_MIN_POLL_SEC)` (section 5 of
  docs/WEBHOOKS.md).
- A receiver should answer 401 to anything it cannot verify (without echoing the reason) and 429 when it is
  overloaded; MailManager retries any non-2xx answer. A delivery that keeps failing shows up in
  `mailmanager webhook-deliveries list soc`.

## 3. Timeouts

- MailManager limits one IMAP operation to `MAILMANAGER_IMAP_OP_TIMEOUT_MS` (default 60 s) and a connect + login to
  `MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS` (default 15 s). A request that needs a new connection can take both.
- Set the client timeout **above** that (e.g. 90 s), so MailManager answers with a code (504 `timeout`) instead of
  your client giving up while the server may still be working. Reads can use a shorter timeout if you accept the
  occasional retry.
- Calls on one account are serialised in MailManager: many parallel calls on one account queue up and wait. Prefer
  a few sequential calls per account.
- Rate limit: `MAILMANAGER_RATE_LIMIT_PER_MIN` per caller (default 300). Over it: 429 with `Retry-After`.

## 4. Retries

**Reads** (list, get, folders, status): retry only when the reply says `"retryable": true` (429 `rate_limited`,
503 `mailbox_unavailable`, 504 `timeout`) or the connection failed, with exponential backoff and a cap, honouring
`Retry-After`.

**Writes (move, copy, flags, create folder, subject prefix): never retry blindly.** After a timeout, a dropped connection or any 5xx,
you do not know whether the write happened. Reconcile first:

1. Search the **source** folder by Message-ID.
   - Found → the move did not happen; take the fresh `m_…` id from that reply and send the move once more (with
     `expect_message_id`).
2. Not found → search the **destination** by Message-ID.
   - Found → the move happened; record success.
   - Not found in either → someone else moved or deleted it; stop and report.

For **copy** the same check matters more: a blind retry makes a second copy. Check the destination first.
**Flags** are idempotent on the server (setting `\Seen` twice is harmless), so one retry after reading the message's
`flags` is safe.

**Subject prefix** is the one write made to be repeated: after a timeout, a dropped connection or a 5xx
(`partial_write` included), look the message up by Message-ID in its folder and send the same call with the id you
find. A message that already carries the prefix answers `changed: false`; a changed copy left behind by the failed
call is reused, never stored twice. If the lookup finds two messages (the original and the copy), send the call with the id of the ORIGINAL (the one
whose subject lacks the prefix): the call on the copy answers `changed: false` and leaves the original where it is.
Remember that the call gives the message a new UID and size: update whatever you stored about it, and expect your own
polling to see the copy as a new message (compare `sha256` of the reply with the SHA-256 of what you fetch, or ask a
`dry_run` first and note its `sha256` before the real call).

A 4xx is never fixed by repeating the same request.

## 5. Codes to branch on

| Status / code | What happened | Do |
|---|---|---|
| 200 / 201 | done | record; keep `new_id` if you need the message again |
| 400 `invalid_argument` | your request is malformed (also: a move to the folder the message is already in) | bug on the caller side; do not retry |
| 401 `unauthorized` | key wrong, missing or removed | alert; check the key / rotation |
| 403 `forbidden` | role too low or account not in the key's `accounts` | configuration; do not retry |
| 403 `writes_disabled` / `account_writes_disabled` | writes switched off (globally / for the account) | do not retry; alert the operator; keep the message for later |
| 403 `account_disabled` | the account is disabled | alert the operator |
| 404 `message_not_found` | the UID is gone (moved or expunged, often by a person or a rule) | search the destination by Message-ID before reporting |
| 404 `folder_not_found` | the folder or destination does not exist | configuration; do not retry |
| 404 `account_not_found` | wrong account id | configuration |
| 409 `stale_message_id` | the folder was renumbered; every id of it is void | list again (by Message-ID), then repeat with the new id |
| 409 `message_changed` | the id now points at another message | stop; re-find the message by Message-ID |
| 413 `too_large` | the message is over the size limit | handle without the body (summary fields are still listed) |
| 429 `rate_limited` | over the per-caller limit | wait `Retry-After`, then continue |
| 502 `mailbox_auth_failed` / `mailbox_refused` | the mail server refused the login / the command | alert the operator; a write is reconciled as in §4 |
| 502 `partial_write` | a subject prefix stored its copy but the original is still there | send the same call again (§4) |
| 503 `no_credential` | no password configured for the account | alert the operator |
| 503 `mailbox_unavailable` | the mail server is unreachable | retry reads with backoff; reconcile writes |
| 503 `not_configured` | MailManager's configuration has errors (or the token keys cannot be read) | alert; retry later if `retryable` |
| 504 `timeout` | the operation took too long | reads: retry; writes: reconcile (§4) |
| 500 `internal` | a MailManager bug | report with the time; writes: reconcile |

Branch on `error`, never on `message` (the text may change). Log the status, the code, the account id and your own
correlation id — not subjects, addresses or bodies.

## 6. Checklist before going live

- [ ] Own key, role `write` (or `read`), `accounts` limited
- [ ] Every move / flag call sends `expect_message_id`
- [ ] Client timeout above 75 s for writes; no automatic retry of writes; reconciliation by Message-ID implemented
- [ ] 403 `writes_disabled` / `account_writes_disabled` handled as "not now", not as a failure loop
- [ ] (Wake-up webhook) `mailmanager webhooks test` answers 200 at the receiver
- [ ] One move tried by hand first (`mailmanager messages move …`) and visible in `mailmanager audit --actor ingest-prod`
