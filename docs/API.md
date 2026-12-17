# REST API reference (`/api/v1`)

Every route of docs/SCOPE.md §6 and §15. JSON in, JSON out, except the two download routes. The machine-readable
form is `GET /api/v1/openapi.json`. Where this page and docs/SCOPE.md or `src/types.ts` differ, those win.

Base URL in the examples: `https://mail.example.test/api/v1`, with `AUTH="Authorization: Bearer mm_…"`.

## Conventions

### Authentication

`Authorization: Bearer <value>` on every route except `GET /healthz`:

- a value starting with `mm_` is checked only as an API key (secret `MAILMANAGER_API_KEYS`);
- anything else only as an OAuth access token (JWT from the configured issuer, verified against its JWKS).

No or bad bearer: 401 `unauthorized`. Valid identity, too low a role, or an account outside the caller's `accounts`
list: 403 `forbidden`. A token in none of the configured groups: 403 `forbidden`. Identity headers
(`X-Authentik-*`) are stripped and never read here; only the web UI's mirror reads them, behind its proxy secret
(below, "The /ui/api mirror").

Request chain: strip identity headers → Host allow list → bearer check → role → rate limit → body (parsed only after
auth) → handler.

### Roles

`read` < `write` < `admin`. Each route below names the lowest role it needs.

### Errors

Every error is:

```json
{ "error": "message_changed", "message": "The message no longer matches expect_message_id.", "retryable": false }
```

`error` is one code of the closed list below, `message` is fixed text written by this service (never mail content,
never a mailbox server's reply, never your input), `retryable` says whether repeating the SAME request later can
succeed. A 429 and some 503 replies carry `Retry-After` (seconds).

| Code | Status | Meaning | Retryable |
|---|---|---|---|
| `invalid_argument` | 400 | a parameter or body field is missing, malformed or unknown | no |
| `unauthorized` | 401 | no bearer, or it is not a valid key / token | no |
| `forbidden` | 403 | role too low, account not allowed for this caller, token in no configured group, missing scope | no |
| `writes_disabled` | 403 | `MAILMANAGER_WRITES_ENABLED` is false | no |
| `account_writes_disabled` | 403 | the account's `allow_writes` is false | no |
| `account_disabled` | 403 | the account's `enabled` is false (the account test still runs on a disabled account) | no |
| `not_found` | 404 | no such route | no |
| `account_not_found` | 404 | no such account (or not a valid account id) | no |
| `folder_not_found` | 404 | the folder (or destination) does not exist | no |
| `message_not_found` | 404 | the message id's UID is no longer in the folder (moved or expunged) | no |
| `rule_not_found` | 404 | no such rule in this account | no |
| `conflict` | 409 | e.g. an account id that already exists (`retryable: true` while a deleted account of that id is still being cleaned up) | no (yes when `retryable` says so) |
| `stale_message_id` | 409 | the folder's UIDVALIDITY changed: every id of that folder is void; list again | no |
| `message_changed` | 409 | `expect_message_id` does not match the message's Message-ID; nothing was done | no |
| `pgp_disabled` | 403 | a decrypt request while `MAILMANAGER_PGP_ENABLED` is false | no |
| `not_encrypted` | 409 | a decrypt request for something that is not PGP-encrypted | no |
| `decryption_failed` | 422 | the configured key could not open it (wrong passphrase, wrong key, damaged message) | no |
| `too_large` | 413 | the message is over `MAILMANAGER_MAX_MESSAGE_BYTES` (announced size), or the body over the limit | no |
| `rate_limited` | 429 | over `MAILMANAGER_RATE_LIMIT_PER_MIN` for this caller; see `Retry-After` | yes |
| `internal` | 500 | a bug; the log has the details | no |
| `mailbox_auth_failed` | 502 | the mail server refused the login | no |
| `mailbox_refused` | 502 | the mail server refused the command | no |
| `partial_write` | 502 | a subject prefix stored the changed copy but could not remove the original: both may be in the folder; the same call again finishes it without a second copy | yes |
| `no_credential` | 503 | `MAILMANAGER_IMAP_CREDENTIALS` has no entry for the account's user@host | no |
| `mailbox_unavailable` | 503 | the mail server cannot be reached right now | yes |
| `no_pgp_key` | 503 | no configured PGP key of this account matches the message (or it is encrypted to a passphrase only) | no |
| `not_configured` | 503 | the service configuration has errors, or the token keys cannot be read right now | see `retryable` |
| `timeout` | 504 | the mailbox operation took longer than its limit | yes (reads); see docs/INTEGRATING.md for writes |

### Message ids

A message id is opaque: `m_` + base64url (no padding) of `[folder, uidvalidity, uid]`. Take ids from a list or get
reply; never build or edit one. An id is valid inside one account only.

- A changed UIDVALIDITY of the folder (the server renumbered it) answers 409 `stale_message_id`.
- A UID that is no longer there (moved, expunged) answers 404 `message_not_found`.
- After a move the old id is void; the reply's `new_id` is the id in the destination when the server reports it
  (UIDPLUS), else `null` (find it again with `message_id=<Message-ID>` in the destination).

`message_id` in replies (and `expect_message_id` in requests) is the RFC 5322 `Message-ID` header, e.g.
`<abc123@mail.example.test>`, or `null` when the message has none.

### Pagination

Keyset, never offset:

- Messages: newest first (UID descending). Pass the reply's `next_before_uid` as `before_uid` for the next page;
  `null` = no more. With `after_uid` the list is oldest first (UID ascending) and the cursor is `next_after_uid`
  (below).
- Rule runs and audit: pass `next_before_id` as `before_id`; `null` = no more.

`limit`: messages 1–200 (default 50), rule runs 1–200 (default 50), audit 1–500 (default 50). `next_before_id`
is set only when the page is full (it is the id of the last row read); a short page ends the walk.

### Bounds

- `MAILMANAGER_MAX_MESSAGE_BYTES` (default 25 MiB): a message over it is `too_large` for get, raw and attachments.
- `MAILMANAGER_TEXT_CLIP_CHARS` (default 20000): a longer body is clipped and says `text_truncated: true` (HTML the same
  with `html_truncated`). Nothing is cut silently.
- Request bodies: `MAILMANAGER_BODY_LIMIT` (default 256kb).
- Mail content is untrusted data. HTML is returned only with `include=html`, as text; nothing renders it.

---

## Health and status

### `GET /healthz` — public

Process up, build info, feature switches. Says nothing private (no account ids, no hosts). Always 200 while the
process runs, also with configuration errors (then `/api` answers 503).

```bash
curl -s https://mail.example.test/healthz
```

```json
{ "status": "ok", "version": "0.1.0", "git_sha": "abc1234", "build_date": "2026-12-16T09:00:00Z",
  "source": "https://github.com/cln-io/MailManager", "configured": true,
  "switches": { "writes_enabled": false, "rules_enabled": false, "mcp_enabled": false, "ui_enabled": false } }
```

`configured: false` = the configuration has errors; `/api` answers 503 and the startup line names them.
`source` = where the source code of this running service can be had (AGPL-3.0 section 13): `MAILMANAGER_SOURCE_URL`,
else the repository URL in `package.json`. `/status` carries the same build fields, and the web UI footer links it.
`switches` also carries `pgp_enabled` and `webhooks_enabled` (and `/status` a `webhooks` block shaped like `rules`:
`{ enabled, running, accounts: { <id>: { last_poll_at, last_code } } }`).

### `GET /api/v1/status` — read

Accounts the caller may see with their connection state, the switches, the rule engine state.

```bash
curl -s -H "$AUTH" https://mail.example.test/api/v1/status
```

```json
{
  "version": "0.1.0", "git_sha": "abc1234", "build_date": "2026-12-16T09:00:00Z",
  "switches": { "writes_enabled": false, "rules_enabled": false, "mcp_enabled": false, "ui_enabled": false },
  "accounts": [
    { "id": "soc", "name": "SOC shared mailbox", "enabled": true, "allow_writes": false, "connected": true,
      "last_used_at": "2026-12-16T10:02:11.000Z", "last_ok_at": "2026-12-16T10:02:11.000Z",
      "last_error": null, "last_error_at": null }
  ],
  "rules": { "enabled": false, "running": false, "accounts": {} }
}
```

### `GET /api/v1/openapi.json` — read

OpenAPI 3.1 document of these routes.

---

## Accounts

An account: `id` (slug `^[a-z0-9][a-z0-9-]{1,39}$`), `name`, `host`, `port`, `tls` (`implicit` | `starttls`),
`tls_verify`, `username`, `auth_type` (`password`), `enabled`, `allow_writes`, `poll_interval_sec`, `created_at`,
`updated_at`, `last_ok_at`, `last_error` (an error code), `last_error_at`. Passwords are never accepted (an unknown
field is refused) and never returned. A caller with an `accounts` list sees only those accounts; an account outside
its list answers like a missing one (404 `account_not_found`) on the account routes and 403 `forbidden` on the mail
routes. An admin with an `accounts` list may change only an account's other fields: creating or deleting an account
and changing `host`, `port`, `username`, `tls` or `tls_verify` need an admin without a list (403 `forbidden`):
those decide where the account's credential is sent.

### `GET /api/v1/accounts` — read

```json
{ "accounts": [ { "id": "soc", "name": "SOC shared mailbox", "host": "imap.example.test", "port": 993, "tls": "implicit", "tls_verify": true, "username": "svc-soc", "auth_type": "password", "enabled": true, "allow_writes": false, "poll_interval_sec": 60, "created_at": "…", "updated_at": "…", "last_ok_at": null, "last_error": null, "last_error_at": null } ] }
```

### `POST /api/v1/accounts` — admin

Body: `id`, `name`, `host`, `username` required; `port`, `tls`, `tls_verify`, `enabled`, `allow_writes`,
`poll_interval_sec` optional. Defaults: `tls` `implicit`, `port` 993 (143 for `starttls`), `tls_verify` true,
`enabled` true, `allow_writes` false, `poll_interval_sec` 60 (the rule engine never polls faster than
`MAILMANAGER_RULES_MIN_POLL_SEC`). `tls_verify: false` needs `MAILMANAGER_ALLOW_INSECURE_TLS=true`.

```bash
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' https://mail.example.test/api/v1/accounts \
  -d '{"id":"soc","name":"SOC shared mailbox","host":"imap.example.test","username":"svc-soc"}'
```

201:

```json
{ "account": { "id": "soc", "…": "…" }, "credential": "found" }
```

`credential`: `found` / `missing` / `unreadable` — whether `MAILMANAGER_IMAP_CREDENTIALS` has an entry for
`username@host` (or `username@host:port`). Errors: 400 `invalid_argument`, 409 `conflict` (id exists), 403.

### `GET /api/v1/accounts/:id` — read

`{ "account": {…}, "credential": "found", "pgp": "configured" }`. `pgp`: `configured` (PGP on, at least one key for
this account in `MAILMANAGER_PGP_KEYS`), `missing` (PGP on, no key), `disabled` (PGP off). The list reply carries
`pgp` on each account. 404 `account_not_found`.

### `GET /api/v1/accounts/:id/pgp` — admin (without an account restriction)

The configured PGP keys of the account — public facts only, never key material (docs/PGP.md). 403 `pgp_disabled`
while PGP is off. Unlocking each key to test its passphrase costs some milliseconds per key.

```json
{ "account": "soc", "enabled": true, "keys": [
  { "index": 0, "fingerprint": "…40 hex…", "key_ids": ["…16 hex…"], "algorithm": "curve25519Legacy",
    "created_at": "2026-01-01T00:00:00.000Z", "expires_at": null, "usable": true, "reason": null } ] }
```

`reason` when `usable` is false: `unreadable` (file missing / not a private key), `bad_passphrase`, `expired`,
`no_encryption_subkey` (no usable encryption subkey, or revoked).

### `PATCH /api/v1/accounts/:id` — admin

Any of the create fields except `id`. Answers `{ "account": {…}, "credential": … }`. The account's open connection
is closed. Changing `username`, `host` or `port` changes the credential lookup key: until the secret has the new key,
`credential` is `missing` and nothing is sent.

```bash
curl -s -X PATCH -H "$AUTH" -H 'Content-Type: application/json' -d '{"allow_writes":true}' \
  https://mail.example.test/api/v1/accounts/soc
```

### `DELETE /api/v1/accounts/:id` — admin

Removes the account, its rules, cursors and rule runs. Mail on the server is untouched. `{ "ok": true }`. Needs an
admin without an `accounts` list.

### `POST /api/v1/accounts/:id/test` — admin

Checks the credential, connects, logs in, lists folders; reports the stage that failed and each stage's time. Runs
also on a disabled account (so it can be tested before it is enabled). A failed test is a 200 reply with
`ok: false`.

```json
{ "ok": false, "stage": "login", "code": "mailbox_auth_failed", "folders": null, "capabilities": [], "ms": 412,
  "stages": [ { "stage": "credential", "ms": 1, "ok": true }, { "stage": "login", "ms": 411, "ok": false } ] }
```

`stage`: `credential` | `connect` | `tls` | `login` | `list` | `null` (ok). `stages` lists the steps run, in order
(`credential`, then `login` — connect, TLS and login are one step; a failure in it is named by `stage` — then
`list`). Fixes per stage: docs/SETUP.md §4.

---

## Folders

### `GET /api/v1/accounts/:id/folders` — read

`?counts=true` adds `messages`, `unseen`, `uidvalidity`, `uidnext` (one STATUS per folder: slower).

```json
{ "folders": [
  { "path": "INBOX", "name": "INBOX", "delimiter": "/", "special_use": "\\Inbox", "selectable": true, "messages": 1532, "unseen": 12, "uidvalidity": 1700000000, "uidnext": 4410 },
  { "path": "Processed", "name": "Processed", "delimiter": "/", "special_use": null, "selectable": true, "messages": 800, "unseen": 0, "uidvalidity": 1700000001, "uidnext": 801 }
] }
```

### `GET /api/v1/accounts/:id/folder-status` — read

One folder's state from one IMAP STATUS: what a caller that keeps its own cursor needs to notice a renumbered folder
(UIDVALIDITY changed) and to start at "mail newer than now" (UIDNEXT − 1). `folder` is a query parameter (default
`INBOX`) because folder names carry the delimiter.

```bash
curl -s -G -H "$AUTH" https://mail.example.test/api/v1/accounts/soc/folder-status --data-urlencode 'folder=INBOX'
```

```json
{ "folder": "INBOX", "uidvalidity": 1700000000, "uidnext": 4410, "messages": 1532 }
```

Errors: 404 `folder_not_found`, 400 `invalid_argument` (unknown parameter).

### `POST /api/v1/accounts/:id/folders` — write

Body `{ "path": "Processed/2026" }`. 201 `{ "ok": true }`, also when the folder already exists. Behind the write
switches (403 `writes_disabled` / `account_writes_disabled`).

---

## Messages

### `GET /api/v1/accounts/:id/messages` — read

List and search, newest first.

| Parameter | Meaning |
|---|---|
| `folder` | default `INBOX` |
| `limit` | 1–200, default 50 |
| `before_uid` | keyset cursor: only UIDs below this (`next_before_uid` of the previous page) |
| `after_uid` | ascending mode: only UIDs ABOVE this, oldest first (0 = from the start); the next cursor is `next_after_uid`. Not with `before_uid` (400) |
| `unseen`, `flagged` | `true` / `false` |
| `from`, `to`, `subject`, `text` | substring search on the server (IMAP SEARCH); max 500 characters |
| `since`, `before` | ISO date; IMAP SEARCH works at day precision |
| `message_id` | exact RFC 5322 Message-ID, e.g. `<abc123@mail.example.test>` |

```bash
curl -s -G -H "$AUTH" https://mail.example.test/api/v1/accounts/soc/messages \
  --data-urlencode 'folder=INBOX' --data-urlencode 'unseen=true' --data-urlencode 'limit=2'
```

```json
{
  "folder": "INBOX",
  "uidvalidity": 1700000000,
  "messages": [
    { "id": "m_WyJJTkJPWCIsMTcwMDAwMDAwMCw0MjFd", "ref": { "folder": "INBOX", "uidvalidity": 1700000000, "uid": 421 },
      "message_id": "<abc123@mail.example.test>", "subject": "Suspicious invoice",
      "from": [ { "name": "Sender", "address": "sender@example.test" } ], "to": [ { "name": "", "address": "soc@example.test" } ], "cc": [],
      "date": "2026-12-16T09:58:00.000Z", "received_at": "2026-12-16T09:58:03.000Z", "size": 48211,
      "flags": [], "seen": false, "flagged": false, "has_attachments": true }
  ],
  "next_before_uid": 421
}
```

**Ascending mode** (`after_uid`, the pull flow of docs/INTEGRATING.md §2b): the same summaries, oldest first, strictly
above the cursor; the other filters still apply. The reply has `next_before_uid: null` and `next_after_uid` — the
last UID of a full page when more may follow, else `null`. A page is complete as read: a caller that stores the last
UID it handled and asks again with `after_uid=<it>` sees every message exactly once (as long as `uidvalidity` is
unchanged; compare it with the stored one and restart from the cursor of your choice when it moved).

```bash
curl -s -G -H "$AUTH" https://mail.example.test/api/v1/accounts/soc/messages \
  --data-urlencode 'folder=INBOX' --data-urlencode 'after_uid=4400' --data-urlencode 'limit=50'
```

```json
{ "folder": "INBOX", "uidvalidity": 1700000000,
  "messages": [ { "id": "m_…", "ref": { "folder": "INBOX", "uidvalidity": 1700000000, "uid": 4401 }, "message_id": "<…>", "size": 48211, "…": "…" } ],
  "next_before_uid": null, "next_after_uid": null }
```

### `GET /api/v1/accounts/:id/messages/:mid` — read

The parsed message: the summary fields plus `text`, `text_truncated`, `attachments` (`index`, `filename`,
`content_type`, `size`, `sha256`, `inline`). `include=html` adds `html` / `html_truncated`; `include=headers` adds
`headers` (lower-case name → list of values). Both: `include=html,headers`. Reading never sets `\Seen`.

Errors: 404 `message_not_found`, 409 `stale_message_id`, 413 `too_large`, 400 `invalid_argument` (malformed id).

Every reply has `pgp`: `{ encrypted, kind: "mime" | "inline" | "attachment" | null, key_ids, can_decrypt, decrypted,
coverage, signed, signature: "not_checked" }` — detected without decrypting. **Signatures are never verified.**

`decrypt=true` (PGP on; audited as `message.decrypt`; `Cache-Control: no-store`) returns the decrypted content. **What
"decrypted" means here:** `text` (and `html`, PGP/MIME only) hold ONLY content that came out of decryption; anything
that was not encrypted is returned apart or dropped, never mixed in, and `pgp.coverage` says whether the decrypted
content is everything (`full`) or not (`partial`):

| kind | `text` / `html` | what was not encrypted |
|---|---|---|
| `mime` | the decrypted MIME entity's | parts beside the container are dropped, counted in `pgp.unencrypted_parts_omitted` |
| `inline` | the decrypted blocks joined by the line `----- next decrypted PGP block -----`; no `html` | `pgp.cleartext_outside` (the body around the blocks, each block as `[PGP block N]`); `pgp.html_omitted` |
| `attachment` | `""`; no `html` | `pgp.cleartext_outside` (the body), `pgp.html_omitted`; each attachment has `decrypted: true/false` |

Kind `inline` adds `pgp.blocks`: `[{ index, decrypted, text, text_truncated, code? }]` — each block's OWN plaintext
(`code` `no_pgp_key` / `decryption_failed` when it did not open). Decrypted plaintext is never searched for further
PGP blocks. A message that is not encrypted is returned normally (`decrypted: false`). Errors: 403 `pgp_disabled`,
503 `no_pgp_key`, 422 `decryption_failed`, 413 `too_large` (plaintext over `MAILMANAGER_PGP_MAX_DECRYPTED_BYTES`),
504 `timeout`.

```bash
curl -s -H "$AUTH" 'https://mail.example.test/api/v1/accounts/soc/messages/m_…?decrypt=true'
```

### `GET /api/v1/accounts/:id/messages/:mid/decrypted` — read, audited

Only decrypted bytes, as a download (`Content-Disposition: attachment`, nosniff): PGP/MIME → the decrypted MIME entity
(`message/rfc822`, `decrypted.eml`); inline → the plaintext of ONE block (`text/plain`; `block=N` required when there
are several, else 400 `invalid_argument`). 409 `not_encrypted` for a message whose body is not encrypted (an
encrypted attachment: use the attachment route with `decrypt=true`).

### `GET /api/v1/accounts/:id/messages/:mid/raw` — read, audited

The whole message as `message/rfc822` bytes, `Content-Disposition: attachment`. Every download leaves an audit row.

```bash
curl -s -H "$AUTH" -o message.eml https://mail.example.test/api/v1/accounts/soc/messages/m_…/raw
```

### `GET /api/v1/accounts/:id/messages/:mid/attachments/:index` — read, audited

One attachment's bytes, always as `application/octet-stream` with `Content-Disposition: attachment` (nothing is
rendered from this origin). `index` from the message's `attachments` list. 404 when there is no such index.
`decrypt=true` (audited `message.decrypt`): the attachment decrypted — numbered as in the `decrypt=true` message reply
(PGP/MIME: the decrypted entity's attachments); 409 `not_encrypted` for an attachment that is not encrypted.

### `POST /api/v1/accounts/:id/messages/:mid/move` — write, audited

Body `{ "destination": "Processed", "expect_message_id": "<abc123@mail.example.test>" }` (`expect_message_id`
optional, recommended). Needs `MAILMANAGER_WRITES_ENABLED`, the account's `allow_writes` and role `write`.

```json
{ "ok": true, "new_id": "m_WyJQcm9jZXNzZWQiLDE3MDAwMDAwMDEsODAxXQ" }
```

`new_id` is `null` when the server does not report the new UID. Errors: 400 `invalid_argument` (the destination is
the folder the message is in), 403 `writes_disabled` / `account_writes_disabled` / `forbidden`, 404
`message_not_found` / `folder_not_found`, 409 `message_changed` / `stale_message_id`. The audit row is written before the IMAP call and completed after.

### `POST /api/v1/accounts/:id/messages/:mid/copy` — write, audited

Same body and reply as move; the original stays. Copy to the message's own folder is allowed.

### `POST /api/v1/accounts/:id/messages/:mid/flags` — write, audited

Body `{ "add": ["\\Seen", "triaged"], "remove": ["\\Flagged"], "expect_message_id": "<…>" }` — at least one flag.
System flags `\Seen`, `\Flagged`, `\Answered`, `\Draft` (`\Deleted` is refused: there is no delete), or keywords
(letters, digits, `$ _ . -`, 1–64 characters). Reply `{ "ok": true, "new_id": "<the same id>" }` (flags do not
change the UID).

### `POST /api/v1/accounts/:id/messages/:mid/subject-prefix` — write, audited

Puts a prefix in front of the message's Subject. IMAP cannot change a stored message, so the message is replaced in
its folder: a copy with the changed Subject is stored (same flags, same arrival time), confirmed, and only then the
original is removed (docs/SCOPE.md §4 "Subject prefix").

```bash
curl -sS -X POST -H "Authorization: Bearer $MM_KEY" -H 'Content-Type: application/json' \
  -d '{"prefix":"[PHISHING]","expect_message_id":"<abc@mail.example.test>"}' \
  "$MM/api/v1/accounts/soc/messages/m_WyJJTkJPWCIsMSw0Ml0/subject-prefix"
```

Body: `prefix` (required; 1–40 printable characters, no line break, no space at either end), `expect_message_id`,
`dry_run` (true: nothing is written), `expect_sha256` (64 hex characters: refuse with 409 `conflict` unless the
changed message has exactly this SHA-256 — the value a dry run answered).

```json
{ "ok": true, "changed": true, "dry_run": false, "new_id": "m_WyJJTkJPWCIsMSw0M10", "folder": "INBOX",
  "uidvalidity": 1, "uid": 43, "size": 18233, "sha256": "9f2c…", "recovered": false }
```

- `changed: false` — the Subject already started with the prefix: nothing was written, `new_id` / `uid` are the
  message's own, `size` / `sha256` those of the message as it is.
- `dry_run: true` — `new_id` and `uid` are null; `size` and `sha256` are those the changed message would have.
- `recovered: true` — an earlier call had stored the copy and then failed; this call reused it and removed the
  original.
- The change gives the message a **new UID and a new size**; the old id answers 404 `message_not_found`. **A DKIM
  signature that covers Subject no longer verifies.** Only the first `Subject` field changes; a message without one
  gets one. To rules, webhooks and other mail clients the copy is a new arrival.
- Errors: 400 `invalid_argument` (prefix), 409 `message_changed` / `stale_message_id` / `conflict`, 413 `too_large`
  (the changed message is over the limit), 502 `mailbox_refused` (among others: **the server has no UIDPLUS**, so
  one message cannot be removed safely — nothing was changed), 502 `partial_write` (the copy is stored, the original
  is still there: send the same call again; it stores no second copy).

---

## Rules

A rule: `id`, `account_id`, `name`, `enabled`, `priority` (low runs first), `folder` (default `INBOX`), `match`
(`{ "mode": "all" | "any", "conditions": [ { "field", "op", "value" } ] }`), `actions`, `stop`, `mode` (`dry_run` |
`live`, default `dry_run`), `created_at`, `updated_at`. Fields, ops and actions: docs/SCOPE.md §7 (no regular
expressions; bodies are never read by a rule).

### `GET /api/v1/accounts/:id/rules` — read

`{ "rules": [ … ] }`

### `POST /api/v1/accounts/:id/rules` — admin

```bash
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' https://mail.example.test/api/v1/accounts/soc/rules -d '{
  "name": "vendor alerts",
  "match": { "mode": "all", "conditions": [
    { "field": "from", "op": "domain_is", "value": "alerts.example.test" },
    { "field": "has_attachment", "op": "is", "value": false } ] },
  "actions": [ { "type": "add_flags", "flags": ["vendor"] }, { "type": "move", "folder": "Vendor alerts" } ],
  "stop": true
}'
```

201 with the rule (`mode` `dry_run` unless given).

### `GET` / `PATCH` / `DELETE /api/v1/accounts/:id/rules/:rid` — read / admin / admin

GET answers the rule; PATCH takes any create field and answers the rule; DELETE answers `{ "ok": true, "id": 7 }`.
404 `rule_not_found`.

### `POST /api/v1/accounts/:id/rules/:rid/test` — admin

Evaluates the rule against the newest messages of its folder; never acts and writes no rule run. Body optional:
`{ "limit": 25 }` (1–100, default 25; any other key is refused).

```json
{ "rule_id": 7, "folder": "INBOX", "uidvalidity": 1700000000,
  "messages": [ { "id": "m_…", "uid": 421, "subject": "…", "matched": true, "actions": [ { "type": "move", "folder": "Vendor alerts" } ] } ] }
```

### `GET /api/v1/accounts/:id/rule-runs` — read

What the engine did or would have done. `limit` (1–200, default 50), `before_id`, `rule_id`.

```json
{ "runs": [ { "id": 311, "at": "…", "rule_id": 7, "account_id": "soc", "folder": "INBOX", "uidvalidity": 1700000000, "uid": 421,
    "message_id": "<abc123@mail.example.test>", "subject": "…", "outcome": "dry_run",
    "actions": [ { "type": "move", "folder": "Vendor alerts" } ], "code": null } ],
  "next_before_id": null }
```

`outcome`: `applied` | `dry_run` | `skipped_writes_off` | `failed` (with `code`). `subject` is clipped to 200
characters. `uidvalidity` is `null` on rows written before schema version 2. A live rule never applies twice to the
same message (same rule, account, folder, UIDVALIDITY and UID with an `applied` row): the engine skips it.

---

## Webhooks

"When mail arrives in this folder, POST a signed notice to this URL" (docs/WEBHOOKS.md: payload, signature,
retries; docs/SCOPE.md §18). Every webhook reply carries `state`: `active` | `disabled` | `blocked_host` (host not in
`MAILMANAGER_WEBHOOK_ALLOWED_HOSTS`: never contacted) | `no_secret` (no entry in `MAILMANAGER_WEBHOOK_SECRETS`) |
`engine_off` (`MAILMANAGER_WEBHOOKS_ENABLED=false`). **Everything after the URL's origin is secret**: callers other
than an admin without an account restriction get `url: "https://hooks.example.test/…"`; `url_has_query` says
whether there is a query.

"Unrestricted admin" below = role admin AND no `accounts` list (403 `forbidden` otherwise).

### `GET /api/v1/accounts/:id/webhooks` — read

```json
{ "webhooks": [ { "id": 1, "account_id": "soc", "name": "pipeline", "folder": "INBOX", "url": "https://hooks.example.test/…",
    "url_has_query": true, "enabled": true, "payload": "ids", "state": "active", "created_at": "…", "updated_at": "…",
    "last_delivery_at": "…", "last_status_code": 204, "last_error": null, "consecutive_failures": 0 } ] }
```

### `POST /api/v1/accounts/:id/webhooks` — unrestricted admin, audited

`{ "name": "pipeline", "url": "https://hooks.example.test/mailmanager", "folder": "INBOX", "payload": "ids", "enabled": true }`
(`folder`, `payload`, `enabled` optional). → 201 with the webhook. `name`: `^[a-z0-9][a-z0-9-]{0,39}$`, unique per
account (409 `conflict`). `url`: http(s), no `user:password@` (400), no `#fragment` (400), ≤ 2048 characters; a host
outside the allow list is accepted but never delivered (`state: blocked_host`). Unknown fields → 400. At most 50
webhooks per account. A new webhook fires only for mail that arrives after it exists.

### `GET` / `PATCH` / `DELETE /api/v1/accounts/:id/webhooks/:wid` — read / admin / unrestricted admin, audited

PATCH takes any of the create fields. **Only `{ "enabled": false }` is open to a restricted admin**; any other field
— `name` included, since the signing secret is looked up by name — needs an unrestricted admin. DELETE removes the
webhook and its deliveries → `{ "ok": true, "id": 1 }`.

### `POST /api/v1/accounts/:id/webhooks/:wid/test` — unrestricted admin, audited

Sends a signed `ping` now, synchronously, with the same allow-list and secret checks — also while
`MAILMANAGER_WEBHOOKS_ENABLED` is false. No delivery row.

```json
{ "ok": false, "status_code": 503, "code": "http_5xx", "ms": 41 }
```

`code` (null on success): `timeout`, `connect_failed`, `tls_failed`, `http_4xx`, `http_5xx`, `redirect_refused`,
`blocked_host`, `no_secret`.

### `GET /api/v1/accounts/:id/webhook-deliveries` — read

The outbox, newest first. `limit` (1–200, default 50), `before_id`, `webhook_id`, `status`
(`pending` | `delivered` | `failed` | `held`).

```json
{ "deliveries": [ { "id": 88, "delivery_id": "6c1f7b2e-…", "webhook_id": 1, "account_id": "soc", "folder": "INBOX",
    "uidvalidity": 1700000000, "uid": 4711, "received_at": "…", "size": 48213, "status": "failed", "attempts": 6,
    "last_status_code": 503, "last_error": "too_many_attempts", "next_attempt_at": null,
    "created_at": "…", "updated_at": "…", "delivered_at": null } ],
  "next_before_id": null }
```

No response body of a receiver is ever stored. `last_error` also knows `too_many_attempts` (gave up; the webhook's
own `last_error` keeps the cause), `mailbox_unavailable` (the envelope could not be read; retried),
`backlog_overflow` (dropped: the webhook had `MAILMANAGER_WEBHOOK_MAX_BACKLOG` undelivered deliveries; attempts may
be 0) and `expired_held` (dropped: held past `MAILMANAGER_RETENTION_DAYS`) — docs/WEBHOOKS.md "When an event can be
dropped". Pending and held rows are never pruned; delivered and failed ones are history (age + row cap).

### `POST /api/v1/accounts/:id/webhook-deliveries/:did/retry` — unrestricted admin, audited

Queues a `failed` delivery again with attempts reset → `{ "ok": true, "delivery": { … } }`. Any other status → 409
`conflict`, as is a retry while the webhook's backlog is full (it would be dropped again at once); a delivery of
another account, or one already pruned from the history → 404 `not_found`.

---

## Audit

### `GET /api/v1/audit` — admin

One row for every write (written before the IMAP call, completed after), every raw / attachment download, every
account or rule change, every refusal of one. The table is a capped convenience view: the container log channel
`audit` carries one line per event and is the record (docs/SCOPE.md §10). Filters `actor`, `action` (e.g. `message.move`), `account`; keyset `before_id`; `limit`
(1–500, default 50). An admin with an `accounts` list sees only rows of those accounts (never rows without an
account); `account=<id>` outside its list is 403 `forbidden`.

```json
{ "entries": [ { "id": 902, "at": "…", "actor": "ingest-prod", "actor_sub": "key:ingest-prod", "actor_kind": "api_key",
    "via": "rest", "action": "message.move", "account_id": "soc", "args_digest": "9f2c…", "outcome": "ok", "code": null, "ms": 184,
    "count": 1, "last_at": null } ],
  "next_before_id": 901 }
```

Arguments are stored only as a SHA-256 digest. `outcome`: `started` (still running, or the process died during the
call), `ok`, `error`, `refused`. `count`: how many events the row stands for — events of one caller with the same `actor_sub`, `via`, `action`,
`account_id`, `outcome` and `code` within 60 s of the row's `at` are folded into one row, except a SUCCESSFUL
change (move, copy, flags, folder create, account / rule / webhook changes), which folds only when its arguments
are identical (same `args_digest`); `last_at` is the latest of them (`null` when `count` is 1), `args_digest` and
`ms` are the latest event's (docs/SCOPE.md §9).

---

## Diagnose (§15) — read-only, paste-safe

Who may call what: `GET /diagnose` and `GET /diagnose/logs` need an admin **without** an account restriction
(an API key or principal with an `accounts` list gets 403 `forbidden`); the account test needs role admin and the
account must be in the caller's list; `GET /diagnose/whoami` is open to **any** authenticated caller (it shows
only the caller's own facts). No host names, user names, addresses, subjects or tokens: accounts appear by id, hosts as `host-<8 hex>`. Details:
docs/DIAGNOSE.md.

| Route | Role | Does |
|---|---|---|
| `GET /api/v1/diagnose` | admin, unrestricted | one report: build, config check (every env var: set / unset / secret source, never a value), switches, DB stats, per-account state, rule engine state, findings (`level`, `code`, fixed `message`, `fix`) |
| `POST /api/v1/diagnose/accounts/:id/test` | admin (account in its list) | the staged connection test above (`stages` included) plus `account`; capabilities pass an allow list |
| `GET /api/v1/diagnose/logs` | admin, unrestricted | recent log lines from memory: `level`, `ch`, `since`, `after` (sequence number), `limit` (1–1000, default 200); reply `{ ring, lines, last_seq, truncated }` (ring size `MAILMANAGER_LOG_RING_SIZE`, default 2000) |
| `GET /api/v1/diagnose/whoami` | any authenticated caller | how this caller was authenticated: kind, role, groups, scopes, which rule gave the role |
| `GET /api/v1/diagnose/storage` | admin, unrestricted | per database file: basename, schema version, pages, free pages, file / WAL bytes, rows, oldest / newest row and cap use of pruned tables, backups, last prune, `quick_check` (`?quick_check=false` skips it), findings (docs/DIAGNOSE.md) |
| `POST /api/v1/diagnose/storage/:db/vacuum` | admin, unrestricted, audited | `VACUUM` of `config` / `history` / `audit` / `diag`; reply `{ db, ms, bytes_before, bytes_after }`; `409 conflict` while busy |
| `POST /api/v1/diagnose/storage/:db/checkpoint` | admin, unrestricted, audited | `wal_checkpoint(TRUNCATE)`; reply `{ db, ms, busy, log_frames, checkpointed }`; `409` while busy |
| `POST /api/v1/diagnose/storage/:db/backup` | admin, unrestricted, audited | `VACUUM INTO <db>.backup-<UTC>.db` in the data directory; reply `{ db, file, bytes, ms }`; `409` while busy, in memory, or at five backups |
| `GET /api/v1/diagnose/state` | admin (restricted: its accounts only) | what the process is doing now: per account connection health and folder poll lag, rules / webhooks progress, process and diagnostics stores; each section with `summary` and `next_step` |
| `GET /api/v1/diagnose/network` | admin (restricted: its IMAP servers only) | DNS / TCP / TLS / greeting per target with a `verdict` and a firewall-request text; one at a time (`409`), one per 10 s (`429`) |
| `POST\|GET\|DELETE /api/v1/diagnose/accounts/:id/trace` | admin, unrestricted; start / stop audited | time-boxed mailbox trace (`{"minutes": 1-30}`): op, ok, code, ms, bytes, folder token per call; `GET` pages with `after_id` |
| `GET /api/v1/diagnose/logs/history` | admin, unrestricted | the log lines persisted in diag.db: `level`, `ch`, `account`, `request_id`, `run_id`, `since`, `until`, `grep`, `before_id`, `limit`, `format=ndjson` |
| `GET /api/v1/diagnose/errors` · `/errors/:id` | admin (restricted: its accounts' groups) | the error log grouped by cause: counts, state, samples |
| `PATCH /api/v1/diagnose/errors/:id` · `DELETE /api/v1/diagnose/errors?state=` · `GET …/errors/export` | admin (scoped), audited | change state (`acknowledged` / `resolved` / `open`), purge, NDJSON export |
| `GET /api/v1/diagnose/bundle` | admin, unrestricted, audited | the paste-safe bundle (`?network=1`, `?logs=warn\|all`, `?since=`); attachment |
| `GET /api/v1/diagnose/bundle/legend` | admin, unrestricted, audited | token → value of this installation; never paste it |

---

## The /ui/api mirror (web UI only)

With `MAILMANAGER_UI_ENABLED=true` every route of this page is ALSO served under `/ui/api/v1/…` — the same router
and handlers, the same roles, replies, errors, limits and audit — for the browser UI (docs/UI.md, SCOPE §16). Only
the way in differs:

- **No bearer.** The caller is built from the Authentik forward-auth headers (`X-Authentik-Username`, `-Groups`,
  `-Uid`), believed only with `X-MailManager-Proxy-Secret` = `MAILMANAGER_UI_PROXY_SECRET`. Without (or with a wrong)
  secret, or without a user: 401 `unauthorized`; a user in none of the configured groups: 403 `forbidden`. An
  `Authorization` header is removed and never read. A UI caller has no account restriction.
- **Cross-site check.** Every request other than GET / HEAD needs `X-Requested-With: mailmanager-ui` and an `Origin`
  (absent: `Referer`) equal to `MAILMANAGER_PUBLIC_URL`, else 403 `forbidden`.
- **Headers.** Every `/ui` reply carries the UI's Content-Security-Policy, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`; API replies `Cache-Control: no-store`.
- UI-only extra: `GET /ui/me` → `{ name, role, sub, accounts: null }` (the signed-in user's own facts).

It is meant for the UI's own pages, not for scripts: machine callers use `/api/v1` with a bearer. The OpenAPI
document describes `/api/v1` only.
