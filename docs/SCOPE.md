# MailManager — scope and contract

A small service that holds several IMAP mailboxes (shared mailboxes first) and lets other systems work with
them over HTTP: read mail, move mail, flag mail, run simple rules. It also serves an MCP endpoint for chat
clients. Deployed behind Traefik; identities come from Authentik (OAuth access tokens) or from static API keys
for server-to-server callers.

Stack: TypeScript ESM (6.0, target ES2025), Node 26 LTS (26.15.0 pinned, docs/UPGRADING.md), Express 5,
MCP SDK v2 (`@modelcontextprotocol/server` + `/node`), zod 4, jose, `node:sqlite`, plus `imapflow` and
`mailparser`. A small optional web UI (§16, off by default).

Where this file and `src/types.ts` disagree, `src/types.ts` wins; fix this file in the same change.

## 1. Safety defaults (what is off until someone turns it on)

| Switch | Default | Effect when off |
|---|---|---|
| `MAILMANAGER_WRITES_ENABLED` | `false` | every move / copy / flag / create-folder answers 403 `writes_disabled`, from REST, MCP and rules |
| account `allow_writes` | `false` | same, for that account (`account_writes_disabled`) |
| `MAILMANAGER_RULES_ENABLED` | `false` | no poller runs; rules can still be stored and dry-run tested over REST |
| rule `mode` | `dry_run` | the rule records what it would do and changes nothing |
| `MAILMANAGER_MCP_ENABLED` | `false` | `/mcp` and the OAuth metadata paths answer 404 |
| `MAILMANAGER_UI_ENABLED` | `false` | every `/ui` path answers 404 (§16) |
| MCP group `move` | `false` | `move_message` / `set_message_flags` are not registered |
| MCP group `downloads` | `false` | no tool returns attachment or raw-message bytes |
| `MAILMANAGER_PGP_ENABLED` | `false` | the PGP library is never loaded; every decrypt request answers 403 `pgp_disabled` (§17) |
| MCP group `decrypt` | `false` | `get_message_decrypted` is not registered (§17) |
| `MAILMANAGER_WEBHOOKS_ENABLED` | `false` | no webhook watcher runs and nothing is sent; webhooks can still be stored, inspected and test-pinged (§18) |
| `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` | empty | no webhook is ever delivered (a URL on another host can be stored, state `blocked_host`) (§18) |

A write therefore needs: the global switch AND the account's `allow_writes` AND a caller with role `write`
(for MCP additionally the `move` group and `confirm: true`). There is no delete and no send in v1. One write
removes a message: the subject prefix (§4), which removes only the original of the changed copy it has just stored
and confirmed in the same folder.

## 2. Callers and roles

One identity type, `Principal` (`src/types.ts`), from one of:

- **OAuth access token** (Authentik, JWT, verified locally against the JWKS — the check chain in
  `src/auth/token.ts`). Role from groups: `MAILMANAGER_GROUP_ADMIN` > `MAILMANAGER_GROUP_WRITE` >
  `MAILMANAGER_GROUP_READ`. A token in none of the configured groups is refused (403). When a group variable
  is unset that role cannot be reached by token (fail closed), except `read`: unset `MAILMANAGER_GROUP_READ`
  = every valid token may read.
- **API key** (server-to-server, e.g. an ingestion service in production): `Authorization: Bearer mm_<random>`. Keys come from the
  secret `MAILMANAGER_API_KEYS`, a JSON array `[{ "name": "ingest-prod", "key": "mm_…", "role": "write",
  "accounts": ["soc"] }]` (`accounts` optional = all). Key >= 32 chars, compared by SHA-256 in constant time.
  A bearer value starting with `mm_` is only ever checked as an API key; anything else only as a JWT.

Roles: `read` (list, search, read, download), `write` (+ move, copy, flags, subject prefix, create folder),
`admin` (+ accounts and rules CRUD, audit log). MCP accepts OAuth tokens only (never API keys).

**Account allow list** (`Principal.accounts`, from an API key's `accounts`; null = all). Every account-scoped
route and tool answers for an account outside the list exactly as for a missing one or with 403 `forbidden`, and
never returns its data. A principal WITH a list is *restricted*; for a restricted admin:

- creating or deleting an account, or a PATCH naming `host`, `port`, `username`, `tls` or `tls_verify`, needs an
  admin with no account restriction (403 `forbidden`, "creating an account or changing where it connects needs an
  admin without an account restriction"); a restricted admin may PATCH `name`, `enabled`, `allow_writes`,
  `poll_interval_sec` of accounts in its list (`requireUnrestrictedAdmin`, `src/api/http.ts`);
- `GET /api/v1/audit` and `GET /api/v1/status` are filtered to the caller's accounts (audit rows with no account
  only for an unrestricted admin; `?account=<id outside the list>` = 403);
- `GET /api/v1/diagnose` and `GET /api/v1/diagnose/logs` need an unrestricted admin (process-wide data);
- `GET /api/v1/diagnose/whoami` is open to any authenticated caller (only the caller's own facts).

Traefik: `/api`, `/mcp` and `/.well-known/oauth-protected-resource*` are routed WITHOUT the Authentik
forward-auth middleware (the app checks the bearer itself). `X-Authentik-*`, `x-litellm-api-key` and
`X-MailManager-Proxy-Secret` headers are stripped on every path except `/ui/*` before anything reads them; only the
web UI's gate reads them there, behind the proxy secret (§16). `GET /healthz` is public and says nothing private.

## 3. Accounts and credentials

Accounts live in SQLite and are managed over REST (admin). An account: `id` (slug, `^[a-z0-9][a-z0-9-]{1,39}$`),
`name`, `host`, `port`, `tls` (`implicit` | `starttls`), `tls_verify`, `username`, `auth_type` (`password`
only in v1), `enabled`, `allow_writes`, `poll_interval_sec`, timestamps, `last_error` / `last_ok_at`.

Passwords are never accepted by the API, never stored in the DB, never returned. They come from the secret
`MAILMANAGER_IMAP_CREDENTIALS`: a JSON object keyed `user@host` or `user@host:port`, value = password or a file
path starting with `/` (read at connect time). The lookup key is built from the account's stored username +
host (+ port), so editing the destination makes the lookup miss and nothing is sent. Plaintext IMAP is not supported.
`tls_verify: false` needs `MAILMANAGER_ALLOW_INSECURE_TLS=true`.

## 4. Messages

- A message id is opaque: `m_` + base64url of `[folder, uidvalidity, uid]` (`encodeMessageId` /
  `decodeMessageId`, `src/mail/message-id.ts`). It is valid inside one account. A changed UIDVALIDITY answers
  409 `stale_message_id`; a missing UID 404 `message_not_found`.
- Writes may carry `expect_message_id` (the RFC 5322 Message-ID); a mismatch answers 409 `message_changed`
  and nothing is done.
- Listing is newest first (UID descending), keyset cursor `before_uid`; never OFFSET. With `after_uid` it is oldest
  first (UID ascending, strictly above the cursor, 0 = from the start), keyset cursor `next_after_uid` — the pull flow
  of a caller that keeps its own per-folder cursor (docs/INTEGRATING.md §2b); never together with `before_uid`.
- Bounds: `MAILMANAGER_MAX_MESSAGE_BYTES` (default 25 MiB; enforced on the announced literal size), `MAILMANAGER_TEXT_CLIP_CHARS` (default 20000; a clipped body says `text_truncated: true`),
  list `limit` 1–200 (default 50). Over the cap = `too_large`, never silently cut.
- Mail content is untrusted input. REST returns it as data. MCP wraps subject/body text in a block marked
  untrusted and says so in the server instructions.
- HTML is returned only on request (`include=html`) and as text; nothing renders it.

**Subject prefix** (`POST …/messages/:mid/subject-prefix`, role `write`, audited `message.subject_prefix`; REST and
CLI only, no MCP tool). IMAP cannot change a stored message, so the message is REPLACED in its folder:

1. The original is read (`BODY.PEEK`, never sets `\Seen`) and only its first `Subject` field is changed
   (`prefixSubject`, `src/mail/subject.ts`): `<prefix> ` goes in front of the value as it is written — folds and RFC
   2047 encoded words stay as they are; a prefix outside ASCII is one encoded word of its own; a message without a
   `Subject` gets one as its last header. Every other byte, headers and body, is unchanged.
2. A message whose decoded subject already starts with the prefix is left alone: `changed: false`, no write, no
   audit row. Case matters, and only the start counts (`Re: [X] …` is prefixed again).
3. The changed copy is stored in the SAME folder (`APPEND`) with the original's flags and arrival time
   (INTERNALDATE). Its UID is taken from the server's `APPENDUID`; when the server sends none, the copy is found by
   comparing bytes. It is then read back by UID.
4. Only after that the original is removed: `\Deleted` on that one UID and `UID EXPUNGE` of that one UID.
   **A server without UIDPLUS is refused** (502 `mailbox_refused`, before anything is stored, on a dry run too): a
   plain `EXPUNGE` would also remove every other message somebody marked `\Deleted`.
5. A failure after the copy was stored answers 502 `partial_write` (retryable): the copy and the original may both
   be in the folder; it is never reported as done. Repeating the same call finishes it: a message of the folder
   whose bytes equal the changed copy is reused (`recovered: true`) instead of stored a second time.

Bounds: prefix 1–40 printable characters, no line break or other control / invisible character, no space at either
end, not an encoded word (`=?`), at most 44 UTF-8 bytes when it has a character outside ASCII. The changed message
must still fit `MAILMANAGER_MAX_MESSAGE_BYTES` (`too_large`). `dry_run: true` writes nothing and answers the
`size` and `sha256` the changed message would have; `expect_sha256` refuses (409 `conflict`) a change that would
give other bytes. The reply carries the new id, `uidvalidity`, `uid`, `size` (the server's size of the copy) and
`sha256`. What a caller must know: the message gets a NEW UID (the old id answers `message_not_found`) and a new
size; a DKIM signature that covers `Subject` no longer verifies, so does any other signature over the header
(S/MIME and PGP sign the body, which is unchanged); to rules, webhooks and other mail clients the copy is a new
arrival in that folder; with several `Subject` fields only the first changes. The prefix and the subject are never
logged.

## 5. Layers (who may call what)

```
REST routes (src/api/)      MCP tools (src/tools/)      Rule engine (src/rules/)
            \                     |                      /
             MailService (src/mail/service.ts)  ← the ONLY door to a mailbox:
             account lookup, principal/account access, write gates, per-account
             serialisation, id encode/decode, parsing (mailparser), audit of writes
                                  |
             MailBackend (src/mail/backend.ts interface)
               ImapBackend (src/mail/imap/, imapflow)   FakeBackend (tests/helpers/fake-mail.ts)
```

`imapflow` and `mailparser` are imported only under `src/mail/`. Tests never touch the network: they run on
the in-memory `FakeBackend` through the same `MailService`.

## 6. REST API (`/api/v1`, JSON)

Errors: `{ "error": "<code>", "message": "<fixed text>", "retryable": bool }` with the status of
`ERROR_STATUS` in `src/types.ts`.

| Method + path | Role | Does |
|---|---|---|
| `GET /healthz` | public | process up, build info (incl. `source`, the source-code URL — AGPL-3.0 §13, `MAILMANAGER_SOURCE_URL`), feature switches |
| `GET /api/v1/status` | read | accounts with connection state, switches, rule engine state |
| `GET /api/v1/openapi.json` | read | OpenAPI 3.1 document of this table |
| `GET /api/v1/accounts` | read | accounts the caller may see |
| `POST /api/v1/accounts` | admin | create |
| `GET /api/v1/accounts/:id` | read | one account (+ `credential: found/missing`) |
| `PATCH /api/v1/accounts/:id` | admin | change fields |
| `DELETE /api/v1/accounts/:id` | admin | remove account, its rules and cursors (mail is untouched) |
| `POST /api/v1/accounts/:id/test` | admin | credential, connect, log in, list folders; reports the stage that failed and per-stage timings; runs on a disabled account too |
| `GET /api/v1/accounts/:id/folders` | read | folders (`?counts=true` adds messages / unseen) |
| `POST /api/v1/accounts/:id/folders` | write | create a folder `{ path }` (an existing folder answers ok) |
| `GET /api/v1/accounts/:id/folder-status` | read | one folder's `uidvalidity`, `uidnext`, `messages` (`?folder=`, default INBOX; one STATUS) |
| `GET /api/v1/accounts/:id/messages` | read | list / search: `folder` (default INBOX), `limit`, `before_uid` (or `after_uid`: oldest first), `unseen`, `flagged`, `from`, `to`, `subject`, `text`, `since`, `before`, `message_id` |
| `GET /api/v1/accounts/:id/messages/:mid` | read | parsed message (`include=html,headers`) |
| `GET /api/v1/accounts/:id/messages/:mid/raw` | read | `message/rfc822` bytes (audited) |
| `GET /api/v1/accounts/:id/messages/:mid/attachments/:index` | read | attachment bytes (audited) |
| `POST /api/v1/accounts/:id/messages/:mid/move` | write | `{ destination, expect_message_id? }` → new id when the server reports it; destination = its own folder is `invalid_argument` |
| `POST /api/v1/accounts/:id/messages/:mid/copy` | write | same shape |
| `POST /api/v1/accounts/:id/messages/:mid/flags` | write | `{ add: [], remove: [] }` (`\Seen`, `\Flagged`, `\Answered`, `\Draft`, keywords; `\Deleted` refused) |
| `GET /api/v1/accounts/:id/rules` | read | rules of the account |
| `POST /api/v1/accounts/:id/messages/:mid/subject-prefix` | write | `{ prefix, expect_message_id?, dry_run?, expect_sha256? }` → the message is replaced by a copy whose Subject starts with the prefix (§4 "Subject prefix"): new id, `uid`, `size`, `sha256` |
| `POST /api/v1/accounts/:id/rules` | admin | create |
| `GET/PATCH/DELETE /api/v1/accounts/:id/rules/:rid` | read/admin | one rule |
| `POST /api/v1/accounts/:id/rules/:rid/test` | admin | evaluate against the newest N messages of its folder; never acts |
| `GET /api/v1/accounts/:id/rule-runs` | read | what the engine did / would have done (keyset `before_id`) |
| `GET /api/v1/accounts/:id/webhooks` | read | webhooks with `state`; URL masked after the origin except for an unrestricted admin (§18) |
| `POST /api/v1/accounts/:id/webhooks` | unrestricted admin | create `{ name, url, folder?, payload?, enabled? }` |
| `GET/PATCH/DELETE /api/v1/accounts/:id/webhooks/:wid` | read / admin / unrestricted admin | one webhook; a PATCH other than `{ enabled: false }` needs an unrestricted admin |
| `POST /api/v1/accounts/:id/webhooks/:wid/test` | unrestricted admin | a signed ping now (also with the switch off) → `{ ok, status_code, code, ms }` |
| `GET /api/v1/accounts/:id/webhook-deliveries` | read | the outbox (keyset `before_id`, filters `webhook_id`, `status`) |
| `POST /api/v1/accounts/:id/webhook-deliveries/:did/retry` | unrestricted admin | queue a failed delivery again |
| `GET /api/v1/audit` | admin | audit rows (keyset `before_id`, filters `actor`, `action`, `account`) |

Request chain on `/api`: strip identity headers → Host allow list → bearer check → role → rate limit → body
(parsed only after auth) → handler. Every refusal logs one line with the reason, never the token.

## 7. Rules

A rule belongs to one account and one source folder: `name`, `enabled`, `priority` (low runs first), `folder`
(default INBOX), `match` (`all` | `any` of conditions), `actions`, `stop` (no later rule for this message),
`mode` (`dry_run` | `live`).

- Condition: `{ field, op, value }`. Fields: `from`, `to`, `cc`, `subject`, `message_id`, `header:<name>`,
  `size`, `has_attachment`, `age_minutes`. Ops for text: `contains`, `equals`, `starts_with`, `ends_with`,
  `domain_is` (addresses; the part after the LAST `@`) — case-insensitive; for numbers: `gt`, `lt`; for
  `has_attachment`: `is`. No regular expressions in v1 (no sender-controlled ReDoS).
- Actions: `move { folder }`, `copy { folder }`, `add_flags { flags }`, `remove_flags { flags }`, `mark_seen`.
  A `move` ends the rule's action list for that message.
- Engine (`MAILMANAGER_RULES_ENABLED`): per enabled account that has enabled rules, every
  `poll_interval_sec` (floor `MAILMANAGER_RULES_MIN_POLL_SEC`, default 30) it reads the envelopes with UID
  above the stored cursor of `(account, folder, uidvalidity)`, at most `MAILMANAGER_RULES_MAX_PER_POLL`
  (default 200), evaluates the rules in priority order and applies the actions through `MailService` (so every
  write gate applies; a gated action is recorded as `skipped_writes_off`). A new cursor row starts at the
  current UIDNEXT: a rule never acts on mail that was already there. One `rule_runs` row per (rule, message)
  match (a log for people; the engine never reads it). The cursor advances only past messages fully handled. One
  poll at a time per account.
- Idempotency (`rule_applied`, never pruned): before a live rule's first action on a message the engine writes a
  marker `(account, folder, UIDVALIDITY, UID, rule) → actions_done = 0`, and after EACH action's mailbox call
  returns it stores the number done (the final one in the same transaction as the `applied` run). On the re-read
  after a retryable failure a rule whose marker covers all its actions is skipped, and a rule that failed part-way
  (copy done, then the move failed) resumes after its last completed action — the copy is not made again. The
  markers of a message are deleted when the cursor passes it (all of a folder's when UIDVALIDITY resets the
  cursor), with the rule or the account, and when a rule's actions or folder are changed (the stored count no
  longer maps to the list: the message is then evaluated again from action 0).
- **At-least-once per action, with one named window**: an action is recorded done only after its mailbox call
  returned. If the process dies (or the reply is lost: timeout) between the server doing the action and the marker
  write, that one action runs again on the next poll. Harmless for flags (idempotent) and `move` (the message is
  gone from the source folder, so it is not re-read). A resumed `copy` first searches the destination for the
  message's Message-ID (MailService, `message_id` filter) and is skipped when found — so a copy is repeated only
  for a message WITHOUT a Message-ID that hits that window. (A message whose Message-ID already sits in the
  destination for another reason also counts as copied on a resume.) dry_run rows can repeat after a retry.
- Rules match on envelope + headers + size + structure only; bodies are never fetched for a rule.
- The enabled rules of one account + folder may read at most 30 distinct `header:<name>` fields (one fetch
  carries them all): a create / update / enable that would cross it is refused (400 `invalid_argument`, fixed
  text). Rules over the cap anyway (written around the API) do not stall the folder: the engine logs one warn line
  and skips the header-dependent rules; the others run and the cursor moves.

## 8. MCP (`POST /mcp`, off by default)

One endpoint, a tool registry, a groups table, a reply budget and one error mapping. Stateless, one server
per request, OAuth access token only, per-caller rate limit, `confirm: true` on every non-read tool.

| Group | Default | Kind | Tools |
|---|---|---|---|
| `mail` | on | read | `list_accounts`, `list_folders`, `search_messages`, `get_message` |
| `rules` | on | read | `list_rules`, `list_rule_runs` |
| `local` | on | read | `get_status`, `list_audit_log` |
| `briefing` | on | read | `get_documentation` (topics in `docs/topics/`) |
| `move` | off | manage, audited | `move_message`, `set_message_flags` |
| `downloads` | off | read, audited | `get_message_attachment`, `get_message_raw` (bytes up to the reply budget, else `too_large`) |
| `decrypt` | off | read, audited | `get_message_decrypted` (PGP, §17; needs `MAILMANAGER_PGP_ENABLED`) |

Env: `MAILMANAGER_MCP_ENABLE_<GROUP>`, `MAILMANAGER_MCP_SCOPE_<GROUP>`, `MAILMANAGER_MCP_USER_GROUP_<GROUP>`.
An MCP caller's role is derived exactly as for REST; a tool of a `manage` group also needs role `write`.

## 9. Storage (four SQLite files in the data directory)

The data directory is the directory of `MAILMANAGER_DB_PATH` (default `/data/mailmanager.db`, so `/data`). Each file
has its own path variable (default `<data dir>/<name>.db`), its own schema version and numbered migrations
(`DB_SCHEMAS` in `src/db.ts`, recorded in its `schema_versions` table), WAL mode and the pragmas below, its own prune
and caps, and its own line in the startup log, the diagnose report and `GET /api/v1/diagnose/storage`:

| File | Variable | Tables | Back up? |
|------|----------|--------|----------|
| `config.db` | `MAILMANAGER_CONFIG_DB_PATH` | `accounts`, `rules`, `rule_cursors`, `rule_applied`, `webhooks`, `webhook_cursors`, `webhook_deliveries`, `settings`, `account_tombstones` | yes: the configuration and the work state |
| `history.db` | `MAILMANAGER_HISTORY_DB_PATH` | `rule_runs` | optional (a view) |
| `audit.db` | `MAILMANAGER_AUDIT_DB_PATH` | `audit` | optional (the `audit` log channel is the record) |
| `diag.db` | `MAILMANAGER_DIAG_DB_PATH` | `log_lines`, `error_groups`, `error_samples`, `imap_traces`, `imap_trace_events`, `process_runs`, `diag_state` | no: delete it while stopped to start afresh |

(each file also has `legacy_import`, its record of the one-time split below.)

**Why this split.** SQLite has no atomic commit across files, so tables written in ONE transaction, or read together
in a decision, share a file. Deleting an account removes its rules, cursors, progress markers, webhooks and their
outbox rows in one transaction; changing a rule's actions clears its progress markers; moving a cursor clears the
markers it passes; a batch of webhook arrivals writes outbox rows and the cursor together; a delivery result updates
the outbox row and the webhook's health. All of that is `config.db`. `rule_runs` is a view written after the
progress marker it reports (the marker commits first, the run row after it: a crash in between may lose one view row,
never re-apply an action); deleting an account removes its run rows right after the config transaction. `audit` is
written alone and read only for listing. `diag.db` holds troubleshooting data only; losing it loses no state.
**Deletes across files.** An account's rows in `history.db` (`rule_runs`) and `diag.db` (log lines, error samples
and groups, IMAP traces carrying its id; `ACCOUNT_ROWS_ELSEWHERE` in `src/db.ts`, held equal to every `account_id`
column of those files by a test) cannot be deleted in the config transaction. So that transaction also writes a row
in `account_tombstones` (config.db) naming the files still to clean; each file's delete clears its entry and the row
goes when none is left. While a tombstone remains — that file's delete failed, or the process died in between —
creating an account with that id first retries the cleanup and, if it still fails, is refused (`409 conflict`,
`retryable: true`); the start-up and daily sweep retry too, and `GET /api/v1/diagnose/storage` warns
(`storage_account_cleanup_pending`). As a second line, every reader of per-account rows in another file shows only
rows written since the account's `created_at`, so a remnant never appears under a re-created id. `audit` rows
deliberately outlive their account (the record of who did what).

Deleting `diag.db` or `audit.db` (with their `-wal` / `-shm`) while the service is stopped is safe: they are created
empty at the next start (tested).

**The single-file database of earlier releases** (`MAILMANAGER_DB_PATH` itself, schema 1-5, `src/storage/legacy.ts`
holds its frozen steps) is split at the first start (`src/storage/split.ts`; operator steps in docs/UPGRADING.md):
free space check (2 × its size + 16 MiB), its WAL checkpointed and the file opened read-only (an older schema is
brought to step 5 on a private copy), every table copied in ONE transaction of its target file with a marker row
(rows + sha256 of the rows), everything verified again (count + checksum, a table that does not match is copied once
more), a completion record in `config.db`, and only then the file renamed to `<name>.migrated-<YYYYMMDD>` — kept,
never deleted; the diagnose report shows it with its size (`storage_legacy_kept`). A kill at any step resumes at the
next start without duplicates (tested at every step and inside every copy transaction). A failure leaves the legacy
file unchanged and starts the service in the `config error` state (`/api` 503, `/healthz` answers) on empty
in-memory files. A legacy file found again after a completed split is renamed again when it is unchanged, refused
(`legacy_changed`) when it differs; both layouts holding data is refused (`both_layouts`). There is no downgrade.

**It is a small, hard-bounded log, not a cache of mail.** No mail is ever written to it — no body, no header
block, no attachment, no address list — so nothing can be re-fetched from it; the mailbox stays the only copy.
The only mail-derived text is `rule_runs.subject` (clipped to 200 code points, for the "what did the rule do"
view) and `rule_runs.message_id` (clipped to 998, the RFC 5322 line limit); `audit` holds a digest of the
arguments, never the arguments (actor names clipped to 200).

Two kinds of table:
- **Bounded by configuration**: `accounts`, `rules`, `rule_cursors`, `rule_applied`, `webhooks` (at most 50 per
  account), `webhook_cursors`, `settings`, `diag_state`, `legacy_import`, `schema_versions` — a few rows per
  account / rule / webhook / file — and `account_tombstones` (a row per deleted account only until its rows in the
  other files are gone). `rule_applied` (the
  engine's progress markers, §7) holds rows only for messages at or above their folder's cursor and loses them when
  the cursor passes; since the cursor moves after every handled message, at rest it holds at most the rules of each
  folder for the one message a poll stopped at (never more than `MAILMANAGER_RULES_MAX_PER_POLL` × rules).
- **Bounded logs**: `rule_runs` and `audit`, each with TWO bounds — age (`MAILMANAGER_RETENTION_DAYS`, default 30)
  AND a row cap keeping the newest rows (`MAILMANAGER_RULE_RUNS_MAX_ROWS`, `MAILMANAGER_AUDIT_MAX_ROWS`, default
  5000 each; 0 = off). `pruneOld` (src/db.ts) runs at start and daily; the stores also run the cap prune of their
  own table every 500 inserts, so a burst cannot outrun the timer. `tests/db-size.test.ts` fails on a new table
  in neither list.
- **Troubleshooting data** in `diag.db`, all pruned by age and row cap in the same `pruneOld`: `log_lines`
  (`MAILMANAGER_LOG_HISTORY_MAX_LINES` default 20 000, `_DAYS` default 7, `_MAX_BYTES` default 16 MiB of stored
  lines; `0` lines = no history), `error_groups` (500), `error_samples` (5 per group, 2 500), `imap_traces` (200)
  and `imap_trace_events` (20 000) aged by the log-history days, `process_runs` (200) aged by the retention days.
- **The webhook outbox** `webhook_deliveries` is two things in one table, bounded separately:
  - its TERMINAL rows (`delivered`, `failed`) are a bounded log of the same kind: age (`MAILMANAGER_RETENTION_DAYS`,
    measured from when the row became terminal, `updated_at`) AND `MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS` (default
    5000, the newest terminal rows kept), in the same `pruneOld`; the store also caps after each batch of arrivals;
  - its OPEN rows (`pending`, `held`) are the sender's work state and are **never** removed by the age or cap prune
    (`PRUNE_SCOPE` in `src/db.ts`: every prune statement carries `status IN ('delivered', 'failed')`). They are
    bounded per webhook by `MAILMANAGER_WEBHOOK_MAX_BACKLOG` (default 1000): past it the OLDEST open row of that
    webhook becomes `failed` / `backlog_overflow` (then prunable history), and held rows older than the retention
    days become `failed` / `expired_held` (§18.7). Rows hold ids, status and codes only (no URL, no mail text; the
    folder name for the message id), under 4 KiB each (asserted).

**A pruned table is a view, never state.** The cap or the retention may delete any row of `rule_runs` / `audit` (and
any terminal row of `webhook_deliveries`) at any time, so no decision reads them: an idempotency or cursor marker
never lives in a pruned table. The guard in `tests/db-size.test.ts` lists the only readers — listing, reporting, the
prune itself, the audit fold — plus the `webhook_deliveries` readers whose statement selects open rows only (its scan
checks the predicate and refuses a terminal status or an `OR status` widening); a `DELETE` of `webhook_deliveries`
outside the prune carries the terminal predicate or removes the rows of a deleted webhook / account.

**Request volume never decides how long audit evidence survives.**
- The record is the `audit` log channel (§10), one line per event; the table is a convenience view of it.
- Folding, derived from ONE registry (`AUDIT_ACTIONS`, `src/store/audit.ts`: every audit action declares
  `{ changes }`, `true` = it alters mailbox or configuration state; a source scan fails on an action missing from
  it): events of one caller with the same (actor `sub`, via, action, account, outcome, code) inside 60 s of the
  row's first event are one row with `count` and `last_at` — UNLESS the action changes state and succeeded. Such a
  change folds only as an IDENTICAL repeat (same `args_digest`, among the key's 50 newest rows of the window): a
  repeated identical flag toggle is one row with a count; a change with other arguments is never folded. An action
  missing from the registry is folded (towards bounded) with one warn line.
- Floor: the soft cap never removes a row younger than `MAILMANAGER_AUDIT_MIN_KEEP_HOURS` (default 24; 0 = no
  floor). The age bound (retention days) still applies. Every soft-cap prune that removes audit rows logs one warn
  line (channel `audit`) with the count and the id range.
- Hard ceiling: `MAILMANAGER_AUDIT_HARD_MAX_ROWS` (default 10 × `MAILMANAGER_AUDIT_MAX_ROWS` = 50 000; at least the
  soft cap; 0 is a configuration error) keeps the newest rows whatever the floor says. Prune order (start, daily,
  and the stores' every-500-inserts guard): age → soft cap respecting the floor → hard ceiling ignoring it. When
  the ceiling removes rows younger than the floor it logs ONE error line per prune (count, id range) and the
  diagnose report raises `db_audit_floor_breached` (error): the `audit` log channel is then the only copy of them.

Space is given back: a new file is created with `auto_vacuum = INCREMENTAL` (an existing file still at `NONE` is
switched once by a `VACUUM` at start, only while it is under 64 MiB); each prune runs `PRAGMA incremental_vacuum`
and `PRAGMA wal_checkpoint(TRUNCATE)`; WAL mode with `journal_size_limit` 4 MiB.

**Size with the defaults, when the caps hold** (measured 2026-12-16, `tests/db-size.test.ts`, both log tables at
5000 rows and every subject at the 200-character clip; typical rows are smaller): `history.db` 2.55 MiB (asserted
< 3.5 MiB), `audit.db` 1.82 MiB (asserted < 2.5 MiB), together under 5 MiB; `config.db` a few hundred KiB plus the
webhook outbox below; `diag.db` empty 0.11 MiB. Each file has a `-wal` file that is truncated after each prune and
normally stays under 4 MiB. A theoretical worst case — every run row at the rule
schema's maximum (10 copy actions with 500-character folders, ~21 KiB a row) — is bounded by the caps too (~110 MiB
at 5000 rows); lower `MAILMANAGER_RULE_RUNS_MAX_ROWS` if rules with such actions fire constantly.

**What the webhook outbox can cost.** Terminal rows: the cap, 5000 rows (typical ~390 bytes on disk → ~2 MiB).
Open rows: `MAILMANAGER_WEBHOOK_MAX_BACKLOG` per webhook × webhooks (at most 50 per account) × accounts — both
counts are set by an admin, not by mail volume. Per row on disk, measured with its indexes (`tests/db-size.test.ts`):
~390 bytes typical (`INBOX`); 9 056 bytes worst case (a 1000-character folder name in 3-byte characters, stored in the
row and again in the unique key, asserted < 12 KiB). So one webhook's full backlog is ~0.4 MiB typical, **8.6 MiB
worst case**; an account with 50 webhooks all backlogged ~19 MiB typical, 432 MiB worst case. A dead receiver costs
at most its webhook's backlog; lower `MAILMANAGER_WEBHOOK_MAX_BACKLOG` (minimum 10) where many webhooks watch
long folder names.

**What the audit table can cost, honestly.**
- The true worst case is the hard ceiling: 50 000 rows (default) × the largest row on disk. Measured with every
  text column at its clip in 3-byte characters (actor and sub 200 chars each, a 40-char account id, the longest
  action) and its five indexes: 2 874 bytes a row → **137 MiB** (`tests/db-size.test.ts` asserts < 160 MiB). Typical
  rows (~370 bytes on disk, measured) put the same 50 000 rows at ~18 MiB. The soft cap alone (no floor pressure)
  stays at the ~5 MiB above.
- Below the ceiling, inside the floor, the table is bounded by request RATE, not by the soft cap:
  - one kind of request flooded (any rate): ≤ 1 row per minute → ≤ 1 440 rows per 24 h ≈ 0.5 MiB;
  - reads, refusals and failed changes of one caller, every key at once: ≤ (vias × actions × outcome/code pairs ×
    accounts) rows per minute — reachable per account ≈ 2 vias × (3 reads × ~10 outcome/code pairs + 6 refusable
    actions × ~6 refusal codes) ≈ 130 keys — and never more than the caller's rate limit R;
  - successful changes with distinct arguments are not folded: ≤ R rows/min. A write needs role `write`, both write
    switches and an IMAP round trip per call (serialised per account): a trusted caller's real work.
  - per caller over 24 h at most R × 1 440 rows (REST default 300/min → 432 000; MCP 120/min → 172 800) — which
    the hard ceiling cuts to 50 000, with the error line and the finding when that cuts inside the floor.

The diagnose report shows rows, caps, the floor, retention, file and WAL bytes per file, and the top actor `sub`s of the last
hour; it raises `db_audit_floor_breached` (error) when the hard ceiling dropped rows inside the floor, warns `db_cap_audit` when the floor is holding audit rows above the cap (with no floor: when the cap cuts
into the last 24 hours) and `db_cap_rule_runs` when the rule_runs cap cuts into the last 24 hours.

## 10. Logging and audit

JSON lines (`src/log.ts`). Never logged: tokens, API keys, passwords, subjects, addresses, bodies, file names,
folder names of a mailbox. Logged: account id, counts, UIDs, codes, durations. A log line names a caller by
`sub` only — the verified token's `sub` for a user, `key:<name>` for an API key (`callerLogId`, `src/log.ts`) —
never by `preferred_username` / email, and a claim of a token whose signature was not verified is never logged
(GET /diagnose/logs returns ring lines as stored).

Audit events: every write (before the IMAP call, completed after), every raw / attachment download, every account
or rule change, and every refusal of one: who (`actor`, `actor_sub`, `actor_kind`), `via`, `action`, `account_id`,
a digest of the arguments, outcome, code, duration. Webhook changes, tests and retries are audit events too
(`webhook.create|update|delete|test`, `webhook_delivery.retry`); deliveries are not. The `webhooks` log channel never
carries a URL, host, folder, secret or response body (§18).

**The audit table is a convenience view; the `audit` log channel is the record — ship it.** Each event is one line
`audit event` on channel `audit` when it completes (plus `audit begin` when a write or change starts), carrying
the row's fields: `id` (the table row that holds it), `at`, `actor_sub` (callerLogId — never the display name),
`actor_kind`, `via`, `action`, `account_id`, `args_digest`, `outcome`, `code`, `ms`, `count`, `folded`. The line is
written for EVERY event — folded ones too, and even when the table write failed — and `LOG_LEVEL` never drops the
`audit` channel. Container stdout is the operator's append-only sink: forward it to your log store; the in-memory
log ring (diagnose) is a ring and not a record. The table is capped and folded (§9): `count` = events the row
stands for, `last_at` = the latest of them (events of one caller per 60 s; a successful change only as an identical
repeat — §9). A soft-cap prune that removes audit rows logs one `audit rows removed by the row cap` warn line with
the count and the id range; a hard-ceiling prune that removes rows younger than the floor logs one ERROR line
`audit rows younger than the keep floor were dropped by the hard ceiling; the audit log channel is the record`.

## 11. Environment

Every variable is one row of `src/env-vars.ts` (the table `.env.example` and README are generated from).
Secrets (`MAILMANAGER_API_KEYS`, `MAILMANAGER_IMAP_CREDENTIALS`): a value starting with `/` is a file; unset =
the file of the same name in `SECRETS_DIR` (default `/run/secrets`).

Core: `PORT`, `LOG_LEVEL`, `MAILMANAGER_DB_PATH` (legacy file + data directory), `MAILMANAGER_CONFIG_DB_PATH`,
`MAILMANAGER_HISTORY_DB_PATH`, `MAILMANAGER_AUDIT_DB_PATH`, `MAILMANAGER_DIAG_DB_PATH`, `MAILMANAGER_LOG_HISTORY_MAX_LINES`,
`MAILMANAGER_LOG_HISTORY_DAYS`, `MAILMANAGER_LOG_HISTORY_MAX_BYTES`, `MAILMANAGER_RETENTION_DAYS`, `MAILMANAGER_AUDIT_MAX_ROWS`,
`MAILMANAGER_AUDIT_MIN_KEEP_HOURS`, `MAILMANAGER_AUDIT_HARD_MAX_ROWS`, `MAILMANAGER_RULE_RUNS_MAX_ROWS`.
Auth: `MAILMANAGER_OIDC_ISSUER`, `MAILMANAGER_OIDC_JWKS_URL`, `MAILMANAGER_OIDC_AUDIENCE`,
`MAILMANAGER_OIDC_ALLOWED_ALGS` (RS256,ES256), `MAILMANAGER_OIDC_CLOCK_SKEW_SEC`, `MAILMANAGER_OIDC_REQUIRED_SCOPE`,
`MAILMANAGER_GROUP_READ|WRITE|ADMIN`, `MAILMANAGER_API_KEYS`.
API: `MAILMANAGER_PUBLIC_URL`, `MAILMANAGER_ALLOWED_HOSTS`, `MAILMANAGER_BODY_LIMIT`, `MAILMANAGER_RATE_LIMIT_PER_MIN`.
Mail: `MAILMANAGER_WRITES_ENABLED`, `MAILMANAGER_IMAP_CREDENTIALS`, `MAILMANAGER_ALLOW_INSECURE_TLS`,
`MAILMANAGER_MAX_MESSAGE_BYTES`, `MAILMANAGER_TEXT_CLIP_CHARS`, `MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS`,
`MAILMANAGER_IMAP_OP_TIMEOUT_MS`, `MAILMANAGER_IMAP_IDLE_CLOSE_MS`.
Rules: `MAILMANAGER_RULES_ENABLED`, `MAILMANAGER_RULES_MIN_POLL_SEC`, `MAILMANAGER_RULES_MAX_PER_POLL`.
MCP: `MAILMANAGER_MCP_ENABLED`, `MAILMANAGER_MCP_RESOURCE_URL`, `MAILMANAGER_MCP_AUDIENCE`,
`MAILMANAGER_MCP_REQUIRED_SCOPE`, `MAILMANAGER_MCP_USER_GROUP`, `MAILMANAGER_MCP_ALLOWED_ORIGINS`,
`MAILMANAGER_MCP_BODY_LIMIT`, `MAILMANAGER_MCP_RATE_LIMIT_PER_MIN`, `MAILMANAGER_MCP_TOOL_TIMEOUT_MS`,
`MAILMANAGER_MCP_REPLY_BUDGET_BYTES`, and the per-group variables of §8.
UI: `MAILMANAGER_UI_ENABLED`, `MAILMANAGER_UI_PROXY_SECRET` (secret; §16).
Webhooks (§18): `MAILMANAGER_WEBHOOKS_ENABLED`, `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS`, `MAILMANAGER_WEBHOOK_SECRETS`
(secret), `MAILMANAGER_WEBHOOKS_MIN_POLL_SEC`, `MAILMANAGER_WEBHOOKS_MAX_PER_POLL`, `MAILMANAGER_WEBHOOK_TIMEOUT_MS`,
`MAILMANAGER_WEBHOOK_MAX_ATTEMPTS`, `MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS`, `MAILMANAGER_WEBHOOK_MAX_BACKLOG`. MCP uses the same issuer / JWKS; while
`MAILMANAGER_MCP_AUDIENCE` is unset it accepts `aud` = the resource URL or the REST audience (one token for both).

A configuration with errors does not stop the process: `/healthz` answers, `/api` and `/mcp` answer 503, and
one startup line names every problem. An unknown `MAILMANAGER_*` variable is an error of its own (a misspelt switch must not
be ignored).

## 12. Not in v1 (decided, listed so nobody builds it by accident)

Delete / expunge as an operation of its own (the subject prefix of §4 removes exactly the original it replaced), sending mail, OAuth2 (XOAUTH2) mailbox login for Microsoft 365, webhooks as a
rule action, regular expressions in rules, IDLE push (the engine polls), bulk operations, multi-replica
operation (one process owns the SQLite file and the connections).

## 13. Code layout

| Area | Paths |
|---|---|
| Core contract (change only with a reason in the commit) | `src/types.ts`, `src/db.ts`, `docs/SCOPE.md`, `package.json`, tsconfig, jest, eslint |
| Platform | `src/index.ts`, `src/app.ts`, `src/config.ts`, `src/env-vars.ts`, `src/secrets.ts`, `src/build-info.ts`, `src/auth/`, `src/store/` (accounts, audit), `src/api/` (all routes except rules), `tests/helpers/app.ts`, `tests/api/`, `tests/auth/`, `tests/config.test.ts` |
| Mail core | `src/mail/`, `tests/helpers/fake-mail.ts`, `tests/mail/`, `scripts/live-check.ts` |
| Rules | `src/rules/` (store, matcher, engine, `routes.ts`), `tests/rules/` |
| MCP | `src/mcp/`, `src/groups.ts`, `src/tools/`, `docs/topics/`, `tests/mcp/`, `tests/tools/` |
| Ship | `Dockerfile`, compose example, `deploy/`, `.github/`, `README.md`, `docs/SETUP.md`, `docs/API.md`, `CONTRIBUTING.md`, `.env.example`, `scripts/gen-env.ts` |

## 14. Module entry points (exact names; other modules import these)

| Export | File |
|---|---|
| `readConfig(env): Config` | `src/config.ts` |
| `ENV_VARS` (the env table) | `src/env-vars.ts` |
| `createTokenVerifier(cfg: OidcCheck, opts?)` → `{ verify(token): Promise<VerifiedToken> }`, `TokenError`, `principalFromClaims(claims, auth: AuthConfig): Principal \| null`, `matchApiKey(bearer, auth): Principal \| null` | `src/auth/token.ts`, `src/auth/principal.ts` |
| `RateLimiter` | `src/auth/rate-limit.ts` |
| `createAccountStore(configDb, now?, { history? }): AccountStore`, `createAuditLog(auditDb, now?, { maxRows? }): AuditLog` | `src/store/accounts.ts`, `src/store/audit.ts` |
| `createApp(deps: Deps, opts?: AppOptions): { app, close }` | `src/app.ts` |
| `requireRole(role): RequestHandler`, `principalOf(res): Principal`, `sendError(res, e)`, `asyncRoute(fn)` | `src/api/http.ts` |
| `startHarness(opts?)` → `{ url, deps, fake, tokenFor(role \| claims), apiKey, close }` | `tests/helpers/app.ts` |
| `createMailService({ config, accounts, audit, factory }): MailService` | `src/mail/service.ts` |
| `imapBackendFactory: MailBackendFactory` | `src/mail/imap/index.ts` |
| `encodeMessageId(ref)`, `decodeMessageId(id): MessageRef` (throws `invalid_argument`) | `src/mail/message-id.ts` |
| `createFakeMail()` → `{ factory: MailBackendFactory, addFolder(accountId, path), addMessage(accountId, folder, { from, to?, cc?, subject, text?, html?, headers?, attachments?, flags?, date? }): MessageRef, messages(accountId, folder), failNext(accountId, code), bumpUidValidity(accountId, folder) }` | `tests/helpers/fake-mail.ts` |
| `createRuleStore(configDb, { maxRuns?, history? }): RuleStore`, `createRuleEngine({ config, accounts, rules, mail }): RuleEngine`, `registerRuleRoutes(router, deps)`, `evaluateRule(rule, message, now)` | `src/rules/store.ts`, `engine.ts`, `routes.ts`, `matcher.ts` |
| `registerMcp(app, deps, opts?): { active, close }`, `stripIdentityHeaders` | `src/mcp/endpoint.ts` |
| `TOOL_GROUPS`, `GROUP_NAMES` | `src/groups.ts` |
| `openDb(path, name): Db`, `openDatabases(paths): Databases`, `dbsOf(deps): Databases`, `pruneOld(databases, { days, auditMaxRows, ruleRunsMaxRows, logHistory? }): rows per pruned table` | `src/db.ts` |
| `openStorage(config): { dbs, status }` (the legacy split, the startup lines), `pruneAll(dbs, config)`; `storageReport(deps)`, `vacuumDb` / `checkpointDb` / `backupDb(deps, name)` | `src/storage/boot.ts`, `src/storage/ops.ts` |

`src/app.ts` mounts, in order: `stripIdentityHeaders` (all paths except `/ui/*`) → `GET /healthz` → `registerUi`
(only when `config.ui.enabled`, §16) → `registerMcp` (only when `config.mcp.enabled`) → the `/api/v1` router (which
calls `registerRuleRoutes`) → JSON 404. `createApiRouter(deps, { authenticate })` takes the authenticator as a
parameter (default: the bearer gate).
`src/index.ts` builds `Deps`: `readConfig` → `openStorage` (the four files, `deps.dbs`; `deps.db` = config.db) → stores → `createMailService` (with
`imapBackendFactory`) → `createRuleEngine` when enabled → `createApp` → listen → `engine.start()`.

## 15. CLI and remote diagnosis

Two things, both for an operator who cannot shell into production:

**Diagnose API** (`src/diagnose/`, read-only, paste-safe; `GET /diagnose` and `/diagnose/logs` need an admin
with no account restriction, the account test needs role admin and the account in the caller's list,
`GET /diagnose/whoami` is open to any authenticated caller; no host names, user names, addresses,
subjects, tokens — accounts appear by id, hosts as a keyed token `host-<8 hex>`):

| Method + path | Does |
|---|---|
| `GET /api/v1/diagnose` | one report: build, config check (every env var: set / unset / secret source, never a value), switches, DB stats, per-account state (credential found, last ok / error code, connection), rule engine state, findings (`level`, `code`, fixed `message`, `fix`) |
| `POST /api/v1/diagnose/accounts/:id/test` | the staged connection test of §6, plus per-stage timings |
| `GET /api/v1/diagnose/logs` | the in-memory ring of recent log lines (`level`, `ch`, `since`, `limit`; ring size `MAILMANAGER_LOG_RING_SIZE`, default 2000) |
| `GET /api/v1/diagnose/whoami` | how this caller was authenticated: kind, role, groups, scopes, which rule gave the role |
| `GET /api/v1/diagnose/storage` | per database file (§9): basename, schema version, page size / count, free pages, file and WAL bytes, rows, oldest / newest row and cap use of each pruned table, backups in the data directory, the last prune, `PRAGMA quick_check` (`?quick_check=false` skips it), findings (unrestricted admin) |
| `POST /api/v1/diagnose/storage/:db/vacuum` · `/checkpoint` · `/backup` | maintenance of one file (`config`, `history`, `audit`, `diag`): `VACUUM`; `wal_checkpoint(TRUNCATE)`; `VACUUM INTO <db>.backup-<UTC>.db` next to it (at most 5 kept, then 409). Unrestricted admin, audited (`storage.*`), 409 while the file is busy |

Exports: `registerDiagnoseRoutes(router, deps)`, `installLogRing(size)` (`src/diagnose/routes.ts`, `ring.ts`).

**CLI** (`src/cli/`, bin `mailmanager`, also `npm run cli -- …` and `docker exec <container> mailmanager …`):
a thin client of the REST API — it has no logic of its own and never opens a mailbox or the DB itself, so what
it shows is what production answers. Target and credentials: `--url` / `MAILMANAGER_URL`, `--token` /
`MAILMANAGER_TOKEN` (an API key or an access token; a value starting with `/` is a file), `--json` for raw
output, exit code 0 ok / 1 API error / 2 usage / 3 cannot reach. Commands:

```
mailmanager status | whoami | diagnose | logs [--level warn] [--follow]
mailmanager accounts list | get <id> | create <id> --host … --user … | update <id> … | delete <id> | test <id>
mailmanager folders <account> [--counts] | folders status <account> [--folder INBOX]
mailmanager messages list <account> [--folder INBOX] [--unseen] [--from …] [--subject …] [--limit N] [--after-uid N]
mailmanager messages get <account> <mid> [--html] [--headers] | raw <account> <mid> -o file.eml
mailmanager messages move <account> <mid> <folder> | flag <account> <mid> [--add \Seen] [--remove \Flagged]
mailmanager messages subject-prefix <account> <mid> <prefix> [--dry-run] [--expect-sha256 <hex>]
mailmanager rules list|get|create|update|delete|test <account> … (create/update take --file rule.json)
mailmanager rule-runs <account> | audit [--actor …] [--action …]
```

Mutating commands ask for confirmation on a terminal unless `--yes`. Inside the container the CLI defaults to
`http://127.0.0.1:$PORT` and still needs a token. No dependency beyond Node (`node:util` `parseArgs`, global
`fetch`).

Code: `src/cli/`, `src/diagnose/`, `tests/cli/`, `tests/diagnose/`, `docs/CLI.md`, `docs/DIAGNOSE.md`.
`package.json` has `"bin": { "mailmanager": "dist/cli/index.js" }` and the `cli` script.

## 16. Web UI (`/ui`, off by default)

A small browser UI over the same REST API (docs/UI.md). Decided design:

1. **Off by default.** `MAILMANAGER_UI_ENABLED=false` → every `/ui` path answers 404 and nothing is mounted.
2. **Identity from forward auth, believed only with the proxy secret.** The UI is reached through Traefik WITH the
   Authentik forward-auth middleware, which adds `X-Authentik-Username`, `X-Authentik-Groups` (pipe-separated) and
   `X-Authentik-Uid`. A forged header would be an identity, so the app trusts them ONLY when the request also carries
   `X-MailManager-Proxy-Secret` equal (SHA-256, constant-time compare) to the secret `MAILMANAGER_UI_PROXY_SECRET`
   (secret variable: a value starting with `/` is a file, `SECRETS_DIR` fallback; ≥ 32 characters; only its digest
   is kept). UI enabled without it = a UI configuration error (`Config.uiErrors`): `/ui` answers 503, `/api` is
   unaffected. Traefik adds the header with a `customrequestheaders` middleware on the UI router only and blanks it on
   every other router. The UI router removes the secret, the identity headers and any `Authorization` header from the
   request right after reading them. Every `/ui` path (page and assets included) needs the secret (401 without).
3. **Paths.** `GET /ui/` (one HTML shell) and `GET /ui/assets/<file>` (fixed allow list, read once from
   `src/ui/public` = `dist/ui/public` after the build; no traversal, no listing); `GET /ui/me` (the signed-in user's
   own name and role); `ALL /ui/api/v1/*` = THE `/api/v1` router and handlers mounted a second time with the
   forward-auth authenticator instead of the bearer gate. Its Principal: kind `user`, name = username, sub =
   `ui:<uid>` (no usable uid: `ui:user-<16 hex of SHA-256(username)>`, so a log line never carries the name), role
   from `MAILMANAGER_GROUP_READ|WRITE|ADMIN` through `roleFromGroups` (no group → 403), `accounts` null — **a UI user
   is never restricted to some accounts**; an admin in the UI is an unrestricted admin. Bearer tokens are NOT
   accepted on `/ui/api` (removed, never read); forward-auth headers are still stripped and ignored on `/api` and
   `/mcp`.
4. **CSRF and browser hardening.** Every `/ui/api` request other than GET / HEAD needs `X-Requested-With:
   mailmanager-ui` AND an `Origin` (absent: `Referer`) whose origin equals `MAILMANAGER_PUBLIC_URL` → else 403
   `forbidden` (no public URL: every such request is refused, a startup warning and a diagnose finding say so). All
   `/ui` responses: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'
   data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options:
   nosniff`, `Referrer-Policy: no-referrer`; `Cache-Control: no-store` on the page and `/ui/api`. No inline script or
   style, no CDN, no external font, no framework, no build step: plain ES modules + one CSS file.
5. **Mail content is attacker-controlled.** It is rendered with text nodes only — never `innerHTML`, never an HTML
   body (the text body in a `<pre>`; "HTML source" shows the HTML as text), URLs are never links, no remote image.
   Downloads go through the existing routes (attachment + octet-stream / rfc822). `tests/ui/static.test.ts` fails on
   an HTML sink in `src/ui/public/*.js`.
6. **Pages** (hash routes: `#/accounts`, `#/mail/<account>?folder=…`, `#/mail/<account>/<mid>`, `#/rules/<account>`,
   `#/runs/<account>`, `#/audit`, `#/diagnose`): accounts (state, staged connection test, admin create / edit without
   a password field — it shows the credential key to add to `MAILMANAGER_IMAP_CREDENTIALS` and whether it is found);
   mail (folders with counts, newest-first list with "Load more" via `before_uid` and filters, read view, attachment
   and `.eml` downloads; move / seen / flag only with role write AND the global switch AND the account's
   `allow_writes`, each with `expect_message_id` and an in-page `<dialog>` confirmation); rules (JSON textarea, the
   server's validation message, test against the newest 25, delete); rule runs and audit ("Load more" via
   `before_id`); diagnose (findings, sections, "Copy report"). Header: name, role, the writes / rules / MCP switches.
7. **Switches and logs.** `GET /healthz` and `GET /api/v1/status` report `ui_enabled`; the diagnose report has
   `switches.ui_enabled`, `config.ui_errors`, and findings `ui_config_errors` / `ui_no_public_url`. Log lines name
   a UI caller by its sub (`callerLogId`), never by user name; the secret is never logged.

Not in the UI (deliberately): HTML rendering of mail, a visual rule builder, account delete, folder create, copy,
bulk actions, its own sessions or logins (Authentik owns sign-in and sign-out), any dev switch that trusts the
headers without the secret (local viewing: `scripts/ui-dev-proxy.ts`).

## 17. PGP decryption (off by default)

Decrypting received PGP mail on request (docs/PGP.md). Decided design:

1. **Off by default.** `MAILMANAGER_PGP_ENABLED=false` → the PGP library (`openpgp`, OpenPGP.js) is never loaded (one
   dynamic import behind `src/mail/pgp/lib.ts`, the only file that loads it; other `src/mail/pgp/` files import its
   types only — `tests/pgp/source-scan.test.ts`), and every decrypt request answers 403 `pgp_disabled`. Detection
   (item 5) works either way: it needs no library.
2. **Keys.** Private keys never enter the API, the DB, the UI or a log. They come from the secret
   `MAILMANAGER_PGP_KEYS` (secret variable: a value starting with `/` is a file, `SECRETS_DIR` fallback): a JSON
   object keyed by ACCOUNT ID → `{ "private_key": "<armored key or /file>", "passphrase"?: "<value or /file>" }`, or an
   array of such objects (rotation: every key is tried, in order; at most 10). Files are re-read at every use
   (rotation without restart). A key is bound to its account id: account A's mail is never tried against account B's
   key. `MailConfig.pgp = { enabled, maxDecryptedBytes, keyCount(accountId), resolveKeys(accountId) }`; readConfig
   validates the JSON shape only (never parses a key), names a problem by account id + position (never a value), and
   never throws; with PGP on a problem is a configuration error, with PGP off a warning. A parsed, still
   passphrase-LOCKED key may be cached for 60 s by the SHA-256 of its armored text; an unlocked key never outlives one
   operation (each decryption unlocks its own clone and wipes it after; a key without passphrase is never cached).
3. **What is decrypted.** PGP/MIME (RFC 3156 `multipart/encrypted; protocol="application/pgp-encrypted"`, at the top
   level or nested beside other parts), inline armored `-----BEGIN PGP MESSAGE-----` blocks in the text body, and
   encrypted attachments (`.pgp` / `.gpg` / `.asc` or `application/pgp-encrypted` whose bytes start with OpenPGP
   session-key packets) one by one, at most 20 encrypted parts per message (more = `too_large`). The decrypted PGP/MIME
   payload is a MIME entity parsed by the same `parse.ts` path as any message; an inner `multipart/signed` (signed,
   then encrypted) is unwrapped for its content. Headers (`include=headers`) are the outer message's. Decrypted
   plaintext is never searched for further PGP blocks (no recursion): an armored block inside it is shown as text.
   **The rule: never present content that did not come out of decryption as decrypted** (the "partially encrypted"
   spoof: cleartext of the sender's choosing wrapped around a small real ciphertext). In a `decrypt=true` reply:
   - `text` (and `html`, kind mime) hold ONLY decrypted content;
   - kind **mime**: parts outside the container (a body beside it, other attachments) are dropped and counted in
     `pgp.unencrypted_parts_omitted`;
   - kind **inline**: nothing is spliced. `pgp.blocks[]` = one entry per armored block (`index`, `decrypted`, its own
     `text`, `text_truncated`, `code` when it did not open); `text` = the decrypted blocks joined by a fixed separator
     line; the body outside the blocks is returned apart as `pgp.cleartext_outside` (each block replaced by a
     `[PGP block N]` marker, clipped) — NOT encrypted; the outer HTML is omitted (`html` absent, `pgp.html_omitted`):
     HTML can restyle or hide text and cannot be attributed;
   - kind **attachment**: `text` is empty and the body is in `pgp.cleartext_outside`, the outer HTML omitted; every
     attachment is listed with `decrypted: true | false`;
   - `pgp.decrypted` = at least one part was decrypted; `pgp.coverage` = `full` (everything the message carries as
     content came out of decryption: PGP/MIME with nothing outside the container; inline with only whitespace
     outside the blocks, no HTML body, every block and attachment decrypted; attachments-only with an empty body and
     every attachment decrypted), `partial` (otherwise), `none` (nothing decrypted — every reply without decrypt);
   - a block or encrypted attachment that does not open (`no_pgp_key`, `decryption_failed`) is reported per element;
     when nothing opens the first failure is the reply;
   - `getDecryptedRaw` returns only decrypted bytes, never a mix: the decrypted MIME entity, or the plaintext of ONE
     inline block (`block`, required when there are several — `invalid_argument` without); kind attachment →
     `not_encrypted` (download the attachment with decrypt).
   Every surface shows it: the CLI prints "PARTIALLY ENCRYPTED — text outside the PGP block was not encrypted" and
   the outside text under its own heading; the UI shows decrypted blocks and outside cleartext in separate labelled
   boxes and never a bare "Decrypted" badge when coverage is partial; MCP returns blocks and `cleartext_outside` as
   separate keys under `untrusted` with a fixed note outside it.
4. **Detection without decrypting.** Every `MessageDetail` has `pgp: { encrypted, kind: 'mime' | 'inline' |
   'attachment' | null, key_ids (recipient key ids of the PKESK packets, 16 hex), can_decrypt (a configured key of
   THIS account matches; false while PGP is off), decrypted, signed, signature: 'not_checked' }`. Key ids are read by a
   small bounded packet reader (`src/mail/pgp/packets.ts`, first 64 KiB, session-key packets only). **Signatures are
   never verified in v1** (no public-key store): `signed` + `'not_checked'`; nothing presents such mail as verified.
5. **Service API.** `getMessage(…, { html?, headers?, decrypt? })` — with `decrypt: true` the reply of item 3; a message that is not encrypted is returned normally
   (`decrypted: false`, no error, no audit row). `getAttachment(…, index, { decrypt })` (numbering: kind `mime` → the
   decrypted entity's attachments; otherwise the message's own, a plain one answers `not_encrypted`) and
   `getDecryptedRaw(…, { block? })` (item 3). Gates: the usual account / role gates (role read: it is the mailbox's own mail),
   then PGP enabled. Every decryption writes an audit row (`message.decrypt`, args `{ message, part, index? }` digested;
   begun BEFORE the crypto, completed with the outcome after); refusals (`pgp_disabled`, `not_encrypted`, `no_pgp_key`,
   `too_large` before the crypto) are audited as `refused`. Calls count against the caller's rate limit like any call.
6. **Errors** (closed vocabulary, `ERROR_STATUS`): `pgp_disabled` 403, `not_encrypted` 409, `decryption_failed` 422
   (wrong passphrase, wrong key, damaged message — fixed text; the library's error text only as `cause`, never returned
   or logged), `no_pgp_key` 503 (no configured key of this account matches, or the message is encrypted to a
   passphrase only — SKESK without PKESK is never decrypted), `too_large` 413, `timeout` 504.
7. **Bounds** (the input is attacker-sized). Ciphertext: `MAILMANAGER_MAX_MESSAGE_BYTES`. Plaintext:
   `MAILMANAGER_PGP_MAX_DECRYPTED_BYTES` (default 25 MiB) for everything one call decrypts, enforced WHILE
   decompressing (the library's `maxDecompressedMessageSize` counts the decompressed stream chunk by chunk and stops
   before the output is buffered — a compression bomb stops at the cap, `tests/pgp/service.test.ts`) and on the literal
   data → `too_large`. Wall clock: `MAILMANAGER_IMAP_OP_TIMEOUT_MS` + the request's AbortSignal → `timeout`. The
   library's secure defaults stay (no `allowInsecure*` / `allowUnauthenticated*` option).
8. **Surfaces.** REST: `GET …/messages/:mid?decrypt=true`, `GET …/attachments/:index?decrypt=true`,
   `GET …/messages/:mid/decrypted[?block=N]` (bytes, attachment disposition, nosniff, audited); accounts (list and one) carry
   `pgp: 'configured' | 'missing' | 'disabled'` (never key material); `GET /api/v1/accounts/:id/pgp` (admin without an
   account restriction, PGP on) lists per configured key: fingerprint, key ids, algorithm, created / expires, `usable`
   and a fixed `reason` (`unreadable` / `bad_passphrase` / `expired` / `no_encryption_subkey`). CLI: `messages get …
   --decrypt`, `messages decrypted <account> <mid> -o file`, `accounts pgp <id>`. UI: an "Encrypted (PGP)" badge, a
   "Decrypt" button only when `pgp.can_decrypt`, the body marked "Decrypted content — signature not verified", nothing
   cached in the browser. MCP: group `decrypt` (read, audited, default OFF, `MAILMANAGER_MCP_ENABLE_DECRYPT`) with
   `get_message_decrypted`; `get_message` never decrypts and shows the detection block; decrypted text sits under
   `untrusted`. Diagnose (paste-safe): the switch, per account `pgp_keys` / `usable` counts and reason codes, findings
   (enabled without keys, a key expired or expiring within 30 days, a key that cannot be unlocked) — never a
   fingerprint or key id (they identify people).
9. **Rules engine: unchanged.** Rules never decrypt and never see plaintext (they match envelope + headers + size +
   structure only, §7).
10. **Logging.** Never logged: key material, passphrases, plaintext, key ids, fingerprints, the library's error text.
    Logged: account id, kind, counts, codes, ms.
11. **Blast radius.** Once enabled with a key for an account, anyone with role read on that account can read its
    encrypted mail. Not in v1: signature verification, encrypting or sending, key generation or upload over the API.

## 18. Webhooks (off by default)

"When an email arrives in this folder, call a preset URL" (docs/WEBHOOKS.md is the receiver's guide). Decided design:

1. **Off by default.** `MAILMANAGER_WEBHOOKS_ENABLED=false` → no watcher, no sender loop, nothing sent. Webhooks can
   still be stored and inspected, and "Send test" works (an explicit, audited admin action).
2. **Table `webhooks`**: id, account_id, name (slug `^[a-z0-9][a-z0-9-]{0,39}$`, unique per account), folder (default
   INBOX), url, enabled, payload (`ids` default | `envelope`), times, and the last delivery result
   (`last_delivery_at`, `last_status_code`, `last_error`, `consecutive_failures`). At most 50 per account. `ids` carries
   no mail content; `envelope` adds subject, from, to, cc, date, message_id, size, has_attachments, flags — never a body
   or attachment. The receiver fetches the rest through the API with its own key (docs/INTEGRATING.md).
3. **SSRF.** Delivery only to hosts in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` (comma list of `host`, `host:port`,
   `http://host:port`; exact, case-insensitive; no wildcards or ranges; env-only so no API caller can widen it). Another
   host can be stored but is never contacted (state `blocked_host`, held deliveries, diagnose finding). https only
   unless the entry is `http://host:port`; no userinfo (refused), no fragment, ≤ 2048 characters; redirects never
   followed (a 3xx is `redirect_refused`); `NODE_USE_ENV_PROXY` / `HTTPS_PROXY` / `NO_PROXY` honoured. **The whole URL
   after the origin is secret**: never logged, never in the diagnose report, and shown as `<origin>/…` to everyone but
   an unrestricted admin. Create, delete, test, retry and every PATCH other than `{ enabled: false }` (a rename changes
   which secret signs) need an admin without an account restriction; reading needs role read.
4. **Signing.** Secrets only from `MAILMANAGER_WEBHOOK_SECRETS` (secret variable; JSON object keyed
   `"<account>/<name>"` or `"*"`, values ≥ 32 characters or `/file`), re-read at every send; none → `no_secret`, held.
   Headers `X-MailManager-Event` (`message.arrived` | `ping`), `-Delivery`, `-Timestamp` (unix s),
   `-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + raw body)>`, `Content-Type: application/json`,
   `User-Agent: MailManager/<version>`. Receivers: 5-minute replay window.
5. **Body.** `{ version: 1, event, delivery_id, attempt, sent_at, account, webhook: { id, name }, destination, folder,
   message: { id, uid, uidvalidity, received_at, size }, envelope? | envelope_unavailable? }`. `destination` is the URL's
   origin, so with a shared secret a receiver can reject an event meant for another webhook or receiver. The folder is
   in the body, never in a log.
6. **Detection.** A watcher beside the rule engine (mirrors its loop rather than sharing one: the engine advances its
   cursor per message after acting, the watcher per batch inside the outbox transaction), every
   `max(poll_interval_sec, MAILMANAGER_WEBHOOKS_MIN_POLL_SEC)`, `listSince` above `webhook_cursors`; a new cursor
   starts at UIDNEXT−1 (existing mail never fires); a UIDVALIDITY change resets it with one warn line; at most
   `MAILMANAGER_WEBHOOKS_MAX_PER_POLL` per poll; one poll at a time per account; timers unref'd; system principal
   `system:webhooks` (role read), audit `via: 'webhooks'` reserved. A rule may move the message in the same interval:
   the webhook still fires; receivers handle 404 / 409 by searching by Message-ID.
7. **Outbox `webhook_deliveries`**: inserted in the same transaction as the cursor advance (unique
   `(webhook_id, folder, uidvalidity, uid)`, `ON CONFLICT DO NOTHING`); ids only (envelope read at send time). Sender:
   `MAILMANAGER_WEBHOOK_TIMEOUT_MS` (10000), ≤ 4 KiB of the response read and discarded, success = 2xx; backoff 1m, 5m,
   15m, 1h, 6h ±20 %, `MAILMANAGER_WEBHOOK_MAX_ATTEMPTS` (6) then `failed`; per webhook one at a time, 4 at once
   overall; no ordering promise. Rows of a disabled / blocked / no-secret webhook (or disabled account) are `held` and
   released when deliverable. `last_error` from a closed list: `timeout`, `connect_failed`, `tls_failed`, `http_4xx`,
   `http_5xx`, `redirect_refused`, `blocked_host`, `no_secret`, `too_many_attempts`, `mailbox_unavailable` (the
   envelope read hit a retryable mailbox error; counted as an attempt), `backlog_overflow`, `expired_held` (below).
   **An undelivered event is dropped only in two ways, both visible**: (a) the webhook already has
   `MAILMANAGER_WEBHOOK_MAX_BACKLOG` (default 1000) pending + held rows when a new arrival is recorded → its OLDEST open
   row becomes `failed` / `backlog_overflow` (in the arrival transaction; one warn line per webhook per overflow
   episode in this process, ids and counts only; an info line with the total when the backlog is below the limit
   again); (b) a held row older than `MAILMANAGER_RETENTION_DAYS` (its webhook stayed disabled / blocked / without a
   secret, or its account disabled) → `failed` / `expired_held` (checked every minute by the sender and daily by the
   server; one warn line per webhook; never with retention 0). A send that fails after its row was dropped does not
   revive it. Both show in the delivery list (`last_error`), in diagnose (`webhooks.accounts[].dropped`, findings
   `webhook_backlog_overflow` / `webhook_held_expired`, warn) and can be retried while the backlog has room (a retry
   into a full backlog is 409). The age / cap prune (§9) removes terminal rows only, never a pending or held one.
8. **Surfaces.** REST (§6, account-scope matrix test covers every route), audit rows for create / update / delete /
   test / retry (args digest), CLI `webhooks list|get|create|update|delete|test`, `webhook-deliveries [retry]`
   (receiver URL option `--hook-url`), UI `#/webhooks/<account>`, `/healthz` + `/status` switch `webhooks_enabled`,
   diagnose section (switch, webhooks by state, deliveries by status, oldest pending age, host tokens) and findings
   `webhooks_engine_off`, `webhook_blocked_host`, `webhook_no_secret`, `webhook_failing` (≥ 5 consecutive failures),
   `webhook_allow_list_empty`, `webhook_shared_secret` (info; secret digests compared in memory only),
   `webhook_backlog_overflow`, `webhook_held_expired` (dropped events, naming the webhook id and the count).
   **MCP: nothing in v1.**
9. **Not in v1**: webhooks as a rule action (§12); events other than arrival; bodies or attachments in a payload.

