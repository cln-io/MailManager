<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/mailmanager-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/logo/mailmanager-logo-light.svg">
    <img alt="MailManager" src="docs/logo/mailmanager-logo-light.svg" height="72">
  </picture>
</p>

# MailManager

A small service that holds several IMAP mailboxes (shared mailboxes first) and lets other systems work with them
over HTTP: list and read mail, move and flag mail, run simple rules. It also serves an optional MCP endpoint for
chat clients. One container, SQLite on a volume, and a small optional web UI.

**Status: pre-1.0.** Tested against Dovecot only (docs/TESTING.md); what is not done yet is listed in
docs/KNOWN-GAPS.md. Free software under the GNU AGPL, version 3 or later (see [Licence](#licence)).

- **REST API** at `/api/v1` (JSON). Callers: OAuth access tokens from your identity provider (Authentik), or static
  API keys (`mm_…`) for server-to-server callers.
- **Read-only out of the box.** Every write needs three switches; there is no delete and no send (the one write that removes a message is the subject prefix: it removes the original of a copy it has just stored). A read opens the
  folder with `EXAMINE` and fetches with `BODY.PEEK`, so reading never sets `\Seen` or any other flag; a folder is
  opened for writing (`SELECT`) only inside a write call that passed all three switches.
- **Mailbox passwords never go through the API.** They come from a secret, keyed by the account's user and host.
- **Rules** (move / copy / flag on new mail) are stored per account, start in `dry_run`, and only run when the
  poller is switched on.
- **Webhooks** (off by default): when mail arrives in a chosen folder, a signed POST (ids only, or ids + envelope)
  goes to a preset URL on an allow-listed host; the receiver fetches the message through the API (docs/WEBHOOKS.md).
- **MCP** (`POST /mcp`, off by default): the same mailboxes for chat clients, OAuth tokens only.
- **Web UI** (`/ui`, off by default): accounts, mail, rules, rule runs, audit and diagnose in the browser, behind
  Authentik forward auth plus a proxy secret (docs/UI.md).
- **CLI** `mailmanager` (also inside the container) and an admin-only diagnose API for an operator who cannot shell
  into production: live state, network checks with a firewall-request text, a time-boxed mailbox trace, persisted
  log history, an error log grouped by cause, request ids end to end, and a paste-safe bundle with keyed tokens.
- **Offline doctor** `mailmanager doctor`: reads the data volume read-only when the server does not start (docs/DIAGNOSE.md).

The contract — behaviour, routes, defaults — is docs/SCOPE.md.

## Safety defaults

| Switch | Default | Effect when off |
|---|---|---|
| `MAILMANAGER_WRITES_ENABLED` | `false` | every move / copy / flag / create-folder answers 403 `writes_disabled`, from REST, MCP and rules |
| account `allow_writes` | `false` | same, for that account (`account_writes_disabled`) |
| `MAILMANAGER_RULES_ENABLED` | `false` | no poller runs; rules can still be stored and dry-run tested over REST |
| rule `mode` | `dry_run` | the rule records what it would do and changes nothing |
| `MAILMANAGER_MCP_ENABLED` | `false` | `/mcp` and the OAuth metadata paths answer 404 |
| `MAILMANAGER_UI_ENABLED` | `false` | every `/ui` path answers 404 (docs/UI.md) |
| MCP group `move` | `false` | `move_message` / `set_message_flags` are not registered |
| MCP group `downloads` | `false` | no tool returns attachment or raw-message bytes |
| `MAILMANAGER_WEBHOOKS_ENABLED` | `false` | no webhook watcher runs and nothing is sent (webhooks can be stored and test-pinged; docs/WEBHOOKS.md) |
| `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` | empty | no webhook is ever delivered; only listed hosts are ever contacted |
| `MAILMANAGER_PGP_ENABLED` | `false` | the PGP library is never loaded; every decrypt request answers 403 `pgp_disabled` (docs/PGP.md — once on, anyone with role read on an account with a key can read its encrypted mail) |
| MCP group `decrypt` | `false` | `get_message_decrypted` is not registered |

A write therefore needs: the global switch AND the account's `allow_writes` AND a caller with role `write` (for MCP
additionally the `move` group and `confirm: true`).

## Roles

| Role | May |
|---|---|
| `read` | list accounts and folders, list / search / read messages, download raw messages and attachments (audited), read rules and rule runs, status |
| `write` | everything of `read`, plus move, copy, set flags, create folders (still behind the write switches) |
| `admin` | everything of `write`, plus create / change / delete / test accounts, create / change / delete / test rules, the audit log, the diagnose report and log ring |

Any authenticated caller may ask `GET /api/v1/diagnose/whoami`. An API key with an `accounts` list sees and
touches only those accounts; as admin it may not create or delete accounts, change where an account connects
(host, port, username, TLS), or read the diagnose report and log ring, and it reads only its accounts' audit rows (docs/SCOPE.md §2).

A token's role comes from its groups: `MAILMANAGER_GROUP_ADMIN` > `MAILMANAGER_GROUP_WRITE` >
`MAILMANAGER_GROUP_READ`. An unset write or admin group means that role cannot be reached by token; an unset read
group means every valid token may read. An API key carries its role in the secret, and optionally a list of
accounts it may touch. MCP accepts OAuth tokens only. A web UI user's role comes from the same groups (sent by
Authentik forward auth) and is never restricted to some accounts (docs/UI.md).

## Quick start (docker compose)

```bash
cp .env.example .env                              # the defaults are safe; nothing to change for a first look
mkdir -p secrets
KEY="mm_$(openssl rand -hex 32)"; echo "$KEY"      # your admin key: keep it
printf '[{"name":"local-admin","key":"%s","role":"admin"}]' "$KEY" > secrets/MAILMANAGER_API_KEYS
printf '{"svc-soc@imap.example.test":"the-password"}' > secrets/MAILMANAGER_IMAP_CREDENTIALS
cp docker-compose.example.yml docker-compose.yml
docker compose up -d --build
curl -s http://localhost:3000/healthz
docker compose exec -e MAILMANAGER_TOKEN="$KEY" mailmanager mailmanager status
```

Then add the account whose credential you put in the secret (the lookup key is `username@host`):

```bash
curl -s -X POST http://localhost:3000/api/v1/accounts -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"id":"soc","name":"SOC shared mailbox","host":"imap.example.test","username":"svc-soc"}'
curl -s -X POST http://localhost:3000/api/v1/accounts/soc/test -H "Authorization: Bearer $KEY"
```

The compose example builds the image from this checkout. CI also publishes images as
`ghcr.io/<owner>/mailmanager` (`:latest`, `:main`, `:sha-<short>`, linux/amd64 + linux/arm64); whether that package
is public is set separately, so building it yourself always works.

Requires Docker, or Node.js 26 LTS — the image and CI run 26.15.0 (`.nvmrc`; how versions are pinned and upgraded: docs/UPGRADING.md). Without Docker: `npm ci && npm run build && node --env-file=.env dist/index.js`.
Production (Traefik, Authentik, Swarm): docs/SETUP.md and deploy/swarm/mailmanager.md.

## Examples (API key)

```bash
export MM=https://mail.example.test/api/v1
export AUTH="Authorization: Bearer mm_…"        # a key from MAILMANAGER_API_KEYS

# 1. Accounts with their connection state, the switches, the rule engine
curl -s -H "$AUTH" "$MM/status"

# 2. Folders of an account, with message and unseen counts
curl -s -H "$AUTH" "$MM/accounts/soc/folders?counts=true"

# 3. The 20 newest unseen messages of INBOX (newest first; next page: before_uid=<next_before_uid>)
curl -s -H "$AUTH" "$MM/accounts/soc/messages?folder=INBOX&unseen=true&limit=20"

# 4. Search by sender and subject text since a date
curl -s -H "$AUTH" "$MM/accounts/soc/messages?from=alerts@example.test&subject=invoice&since=2026-12-01"

# 5. One message, parsed (text body; add include=html,headers for more)
curl -s -H "$AUTH" "$MM/accounts/soc/messages/m_WyJJTkJPWCIsMTcwMDAwMDAwMCw0MjFd"

# 6. Move it — role write, MAILMANAGER_WRITES_ENABLED=true and allow_writes on the account.
#    expect_message_id makes the call refuse (409 message_changed) if the id now points at another message.
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"destination":"Processed","expect_message_id":"<abc123@mail.example.test>"}' \
  "$MM/accounts/soc/messages/m_WyJJTkJPWCIsMTcwMDAwMDAwMCw0MjFd/move"
```

Message ids are opaque (`m_…`); take them from a list reply, never build them. Errors are
`{ "error": "<code>", "message": "<fixed text>", "retryable": bool }`. Every route: docs/API.md.

## Documentation

| Document | For |
|---|---|
| docs/SCOPE.md | the contract: behaviour, routes, env vars, defaults |
| docs/SETUP.md | step by step: Authentik, machine callers, Traefik, first account, writes, rules, MCP + LibreChat / LiteLLM |
| docs/API.md | every route with role, parameters, examples and error codes |
| docs/INTEGRATING.md | integrating a calling service: list → get → move, the pull flow with its own cursor, webhooks, retries |
| docs/WEBHOOKS.md | webhooks: turning them on, payload, signature check (Node / Python), retries, the host allow list |
| docs/CLI.md | the `mailmanager` command line |
| docs/DIAGNOSE.md | the diagnose API, symptom → fix |
| docs/LOGGING.md | the log line schema, levels per channel, slow-operation lines, grep recipes |
| docs/TESTING.md | the three test layers (unit on the fake, integration on Dovecot, live check) and what each does not prove |
| docs/LIVE-CHECK.md | the read-only check against a real mailbox, and what is not verified against real servers |
| deploy/swarm/mailmanager.md | the Swarm stack: deploy, secrets, rotation |
| docs/KNOWN-GAPS.md | what is not done yet, or only partly |
| docs/THIRD-PARTY.md | production dependencies and their licences |
| CONTRIBUTING.md | code layout, project rules, checks before a pull request |
| SECURITY.md | how to report a vulnerability (privately) |

## Configuration

Every variable, with its default. A configuration with errors does not stop the process: `/healthz` answers,
`/api` and `/mcp` answer 503, and one startup line names every problem. A `MAILMANAGER_*` variable that is not in
this table (a typo or a retired name) is a configuration error too: a misspelt safety switch must not be silently
ignored.

<!-- BEGIN GENERATED: environment (npm run gen:env) -->
| variable | default | meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `LOG_LEVEL` | `info` | debug / info / warn / error |
| `LOG_LEVEL_APP` | `(LOG_LEVEL)` | level of the app channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_API` | `(LOG_LEVEL)` | level of the api channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_MCP` | `(LOG_LEVEL)` | level of the mcp channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_TOOL` | `(LOG_LEVEL)` | level of the tool channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_MAIL` | `(LOG_LEVEL)` | level of the mail channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_RULES` | `(LOG_LEVEL)` | level of the rules channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_AUTH` | `(LOG_LEVEL)` | level of the auth channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_DB` | `(LOG_LEVEL)` | level of the db channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_LEVEL_WEBHOOKS` | `(LOG_LEVEL)` | level of the webhooks channel only (debug / info / warn / error), over LOG_LEVEL; docs/LOGGING.md |
| `LOG_FORMAT` | `json` | json (one JSON object per line, the contract) or pretty (readable; honoured only when stdout is a terminal, else json) |
| `MAILMANAGER_SLOW_OP_MS` | `5000` | a request or mailbox call that takes at least this many ms is logged at warn with slow: true (0 = off; 0-3600000) |
| `SECRETS_DIR` | `/run/secrets` | folder searched for a secret named like its variable when the variable is unset |
| `MAILMANAGER_DB_PATH` | `/data/mailmanager.db` | the single-file database of earlier releases: split into the four files below at the first start and kept as <name>.migrated-<date> (docs/UPGRADING.md); its directory is the data directory (:memory: in tests) |
| `MAILMANAGER_CONFIG_DB_PATH` | `<data dir>/config.db` | accounts, rules, webhooks and the work state that commits with them (cursors, progress markers, the webhook outbox): the file to back up |
| `MAILMANAGER_HISTORY_DB_PATH` | `<data dir>/history.db` | what rules did (rule_runs; pruned) |
| `MAILMANAGER_AUDIT_DB_PATH` | `<data dir>/audit.db` | the audit table (pruned; the `audit` log channel is the record) |
| `MAILMANAGER_DIAG_DB_PATH` | `<data dir>/diag.db` | troubleshooting data: log history, error log, IMAP traces, process runs (disposable: delete it while stopped) |
| `MAILMANAGER_RETENTION_DAYS` | `30` | days of rule_runs and audit rows kept (0 = no age bound; the row caps still apply) |
| `MAILMANAGER_AUDIT_MAX_ROWS` | `5000` | newest audit rows kept (0 = no cap); pruned at start, daily and every 500 inserts |
| `MAILMANAGER_AUDIT_MIN_KEEP_HOURS` | `24` | the audit row cap never removes a row younger than this many hours (0 = no floor; 0-8760); the `audit` log channel is the full record |
| `MAILMANAGER_AUDIT_HARD_MAX_ROWS` | `50000` | hard ceiling of the audit table the floor cannot override (default 10 × MAILMANAGER_AUDIT_MAX_ROWS; at least that cap; 0 not allowed); dropping rows inside the floor logs an error |
| `MAILMANAGER_RULE_RUNS_MAX_ROWS` | `5000` | newest rule_runs rows kept (0 = no cap); pruned at start, daily and every 500 inserts |
| `MAILMANAGER_LOG_HISTORY_MAX_LINES` | `20000` | log lines kept in diag.db for GET /api/v1/diagnose/logs/history (0 = no history, the ring only; up to 1000000) |
| `MAILMANAGER_LOG_HISTORY_DAYS` | `7` | days of log history (and IMAP traces) kept in diag.db (1-365) |
| `MAILMANAGER_LOG_HISTORY_MAX_BYTES` | `16777216` | bytes of stored log lines kept in diag.db (1 MiB - 1 GiB) |
| `MAILMANAGER_LOG_RING_SIZE` | `2000` | recent log lines kept in memory for GET /api/v1/diagnose/logs (0 = off; 1-50000, below 100 counts as 100) |
| `MAILMANAGER_OIDC_ISSUER` | — | exact `iss` of the identity provider's access tokens (unset with the JWKS URL = API keys only) |
| `MAILMANAGER_OIDC_JWKS_URL` | — | JWKS URL of the identity provider (https unless loopback) |
| `MAILMANAGER_OIDC_AUDIENCE` | — | expected `aud` of REST access tokens (default: MAILMANAGER_PUBLIC_URL) |
| `MAILMANAGER_OIDC_ALLOWED_ALGS` | `RS256,ES256` | accepted token algorithms (asymmetric only) |
| `MAILMANAGER_OIDC_CLOCK_SKEW_SEC` | `30` | token clock tolerance in seconds |
| `MAILMANAGER_OIDC_REQUIRED_SCOPE` | — | scope every REST access token must carry (empty = none) |
| `MAILMANAGER_GROUP_READ` | — | identity-provider group with role read (unset = every valid token may read) |
| `MAILMANAGER_GROUP_WRITE` | — | identity-provider group with role write (unset = role write is not reachable by token) |
| `MAILMANAGER_GROUP_ADMIN` | — | identity-provider group with role admin (unset = role admin is not reachable by token) |
| `MAILMANAGER_API_KEYS` | — | JSON array of server-to-server keys: [{ "name", "key": "mm_…" (>= 32 chars), "role", "accounts"? }] (secret: docker-secret file supported) |
| `MAILMANAGER_PUBLIC_URL` | — | public base URL, e.g. https://mail.example.test (its host is always an allowed Host) |
| `MAILMANAGER_ALLOWED_HOSTS` | — | extra Host names accepted (comma list; with no public URL and no list, any Host) |
| `MAILMANAGER_BODY_LIMIT` | `256kb` | REST request body limit, read only after the token check (max 16mb) |
| `MAILMANAGER_RATE_LIMIT_PER_MIN` | `300` | REST requests per caller per minute (0 = off) |
| `MAILMANAGER_WRITES_ENABLED` | `false` | allow move / copy / flag / create-folder at all (each account also needs allow_writes) |
| `MAILMANAGER_IMAP_CREDENTIALS` | — | JSON object keyed user@host or user@host:port; value = password, or a file path starting with / (read at connect time) (secret: docker-secret file supported) |
| `MAILMANAGER_ALLOW_INSECURE_TLS` | `false` | permit accounts with tls_verify false (never in production) |
| `MAILMANAGER_MAX_MESSAGE_BYTES` | `26214400` | largest message fetched whole (announced size; over = too_large) |
| `MAILMANAGER_TEXT_CLIP_CHARS` | `20000` | characters of body text returned (a clipped body says text_truncated) |
| `MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS` | `15000` | IMAP connect + login time limit |
| `MAILMANAGER_IMAP_OP_TIMEOUT_MS` | `60000` | time limit of one IMAP operation |
| `MAILMANAGER_IMAP_IDLE_CLOSE_MS` | `300000` | an unused mailbox connection is closed after this long |
| `MAILMANAGER_PGP_ENABLED` | `false` | decrypt received PGP mail on request (off = the PGP library is never loaded and decrypt requests answer 403 pgp_disabled). Once on, anyone with role read on an account can read its encrypted mail |
| `MAILMANAGER_PGP_KEYS` | — | JSON object keyed by account id: { "private_key": armored key or /file, "passphrase"?: value or /file } or an array of those (rotation: every key is tried); files re-read at use time; a key is only ever tried for its own account (secret: docker-secret file supported) |
| `MAILMANAGER_PGP_MAX_DECRYPTED_BYTES` | `26214400` | largest plaintext of one decryption, enforced while decrypting / decompressing (over = too_large) |
| `MAILMANAGER_RULES_ENABLED` | `false` | run the rule poller (rules can be stored and tested either way) |
| `MAILMANAGER_RULES_MIN_POLL_SEC` | `30` | floor of an account's poll_interval_sec |
| `MAILMANAGER_RULES_MAX_PER_POLL` | `200` | messages read per account per poll |
| `MAILMANAGER_MCP_ENABLED` | `false` | serve POST /mcp and the OAuth metadata documents (off = 404) |
| `MAILMANAGER_MCP_RESOURCE_URL` | — | public URL of /mcp (default: MAILMANAGER_PUBLIC_URL + /mcp) |
| `MAILMANAGER_MCP_AUDIENCE` | — | expected `aud` of MCP access tokens; unset = MAILMANAGER_MCP_RESOURCE_URL or the REST audience (MAILMANAGER_OIDC_AUDIENCE), so one token works on /api and /mcp; set = only this value |
| `MAILMANAGER_MCP_REQUIRED_SCOPE` | — | scope every MCP access token must carry (empty = none) |
| `MAILMANAGER_MCP_USER_GROUP` | — | identity-provider group required for any MCP access |
| `MAILMANAGER_MCP_ALLOWED_ORIGINS` | — | allowed browser Origins of /mcp (an absent Origin always passes) |
| `MAILMANAGER_MCP_BODY_LIMIT` | `512kb` | MCP request body limit, read only after the token check (max 16mb) |
| `MAILMANAGER_MCP_RATE_LIMIT_PER_MIN` | `120` | MCP requests per user per minute (0 = off) |
| `MAILMANAGER_MCP_TOOL_TIMEOUT_MS` | `45000` | time limit of one tool call |
| `MAILMANAGER_MCP_REPLY_BUDGET_BYTES` | `25000` | byte budget of one tool reply |
| `MAILMANAGER_UI_ENABLED` | `false` | serve the web UI under /ui (docs/UI.md; off = 404). Reached through Traefik WITH Authentik forward auth |
| `MAILMANAGER_UI_PROXY_SECRET` | — | value Traefik sends as X-MailManager-Proxy-Secret on the UI router only (>= 32 chars); the X-Authentik-* identity headers are trusted only with it. UI enabled without it: /ui answers 503 (secret: docker-secret file supported) |
| `MAILMANAGER_WEBHOOKS_ENABLED` | `false` | run the webhook watcher and sender (webhooks can be stored and inspected either way; an explicit test is always allowed) |
| `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` | — | REQUIRED for delivery: the only destinations a webhook may call, comma list of host (https, 443), host:port (https) or http://host:port; exact, no wildcards or ranges |
| `MAILMANAGER_WEBHOOK_SECRETS` | — | JSON object of signing secrets keyed "<account id>/<webhook name>" or "*" (default); value = secret (>= 32 chars) or a file path starting with /; re-read at every send (secret: docker-secret file supported) |
| `MAILMANAGER_WEBHOOKS_MIN_POLL_SEC` | `30` | floor of an account's poll_interval_sec for the webhook watcher |
| `MAILMANAGER_WEBHOOKS_MAX_PER_POLL` | `200` | messages read per account and folder per webhook poll |
| `MAILMANAGER_WEBHOOK_TIMEOUT_MS` | `10000` | time limit of one webhook request |
| `MAILMANAGER_WEBHOOK_MAX_ATTEMPTS` | `6` | attempts per delivery before it is marked failed (backoff 1 m, 5 m, 15 m, 1 h, 6 h) |
| `MAILMANAGER_WEBHOOK_DELIVERIES_MAX_ROWS` | `5000` | row cap of the delivered / failed rows of webhook_deliveries (oldest pruned; also MAILMANAGER_RETENTION_DAYS); pending / held rows are never pruned |
| `MAILMANAGER_WEBHOOK_MAX_BACKLOG` | `1000` | undelivered (pending + held) deliveries kept per webhook (10-100000); over it the oldest is marked failed (backlog_overflow) - an event is dropped, with a warn line and a diagnose finding |
| `MAILMANAGER_VERSION` | — | build info (set by the image build) |
| `MAILMANAGER_GIT_SHA` | — | build info (set by the image build) |
| `MAILMANAGER_BUILD_DATE` | — | build info (set by the image build) |
| `MAILMANAGER_SOURCE_URL` | — | where users of this service get its source code (AGPL-3.0 section 13), shown by /healthz, /api/v1/status and the UI footer; absolute http(s) URL (default: the repository URL in package.json). Set it to your own repository when you run a modified version |
| `MAILMANAGER_URL` | — | CLI only: base URL of the server (default inside the container http://127.0.0.1:$PORT) |
| `MAILMANAGER_TOKEN` | — | CLI only: API key or access token (a value starting with / is a file) (secret: docker-secret file supported) |
<!-- END GENERATED: environment -->

### MCP tool groups

<!-- BEGIN GENERATED: tool groups -->
| Group | Switch | Default | Kind | Tools |
|---|---|---|---|---|
| `mail` | `MAILMANAGER_MCP_ENABLE_MAIL` | on | read | accounts, folders, message search and reading |
| `rules` | `MAILMANAGER_MCP_ENABLE_RULES` | on | read | rules of an account and what they did (rule runs) |
| `local` | `MAILMANAGER_MCP_ENABLE_LOCAL` | on | read | service status and the audit log (admins) |
| `briefing` | `MAILMANAGER_MCP_ENABLE_BRIEFING` | on | read | documentation topics |
| `move` | `MAILMANAGER_MCP_ENABLE_MOVE` | off | manage, audited | move messages and set flags (changes the mailbox) |
| `downloads` | `MAILMANAGER_MCP_ENABLE_DOWNLOADS` | off | read, audited | attachment and raw-message bytes |
| `decrypt` | `MAILMANAGER_MCP_ENABLE_DECRYPT` | off | read, audited | decrypted PGP mail (needs MAILMANAGER_PGP_ENABLED; signatures not verified) |

Each group also takes `MAILMANAGER_MCP_SCOPE_<GROUP>` (an OAuth scope the token must carry) and `MAILMANAGER_MCP_USER_GROUP_<GROUP>` (an identity-provider group the caller must be in), both optional. Tools of a `manage` group need role `write` and `confirm: true` per call.
<!-- END GENERATED: tool groups -->

## Development

`npm run typecheck` · `npm run lint` · `npm test` (in process, fake mailbox backend, no network) · `npm run build` ·
`npm run gen:env` after changing `src/env-vars.ts` or `src/groups.ts`. Integration tests on a real Dovecot in one
local container: `f=$(scripts/it-up.sh) && env $(cat "$f") npm run test:integration; scripts/it-down.sh`
(docs/TESTING.md). Contributing: CONTRIBUTING.md.

## Licence

Copyright (C) 2026 the MailManager authors

MailManager is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option)
any later version (`AGPL-3.0-or-later`). It is distributed in the hope that it will be useful, but WITHOUT ANY
WARRANTY; see the full text in LICENSE.

Anyone who runs a modified version as a network service must offer its source code to the users of that service.
MailManager helps with that: `GET /healthz`, `GET /api/v1/status` and the web UI footer show a `source` link, the
repository URL by default; set `MAILMANAGER_SOURCE_URL` to your own repository when you run a modified version.

`package.json` keeps `"private": true` only so that the package is never published to the npm registry by
accident; it does not limit the licence. Third-party packages keep their own licences (docs/THIRD-PARTY.md).
