# Diagnosis

How to find out what is wrong — remotely through the API, offline from the data directory, or from the container log
— without a shell on the host and without anything private leaving the installation. Every answer below is
**paste-safe**: it can go into a ticket or a chat. Code: `src/diagnose/`. Log lines: docs/LOGGING.md. CLI:
docs/CLI.md.

## Start here: by symptom

Each row names the first thing to run; most answers end in a `next_step` / `fix` that names the second.

| Symptom | Run first | What tells you the cause |
|---|---|---|
| **Login to a mailbox fails** | `mailmanager accounts test <id>` (`POST /diagnose/accounts/:id/test`) | `stage` (credential / connect / tls / login / list) and `code`; `verdict` says whether it is the network (`dns-failed`, `refused`, `blocked`, `tls-error`) or the account. `account_no_credential` / `account_credential_unreadable` in `mailmanager diagnose` = the password entry or its file. Then `mailmanager diagnose network` for DNS / TCP / TLS / greeting per server, with the text of a firewall request |
| **Mail does not show up for the caller** | `mailmanager diagnose state` | per account: connection (consecutive failures, last error code and time, last success), per folder the poll lag; a restricted caller sees only its accounts. For the exact mailbox calls: `mailmanager accounts trace <id> --minutes 10`, reproduce, then `--show` (op, ok, code, ms, bytes, folder as a token) |
| **A rule did nothing** | `mailmanager rule-runs <account>` and `mailmanager diagnose state` (rules section) | the run list says matched / acted / skipped and why (writes off, allow_writes false, already moved); state shows the engine's last poll per account and its code; findings `writes_off_live_rule`, `rules_engine_off`, `rule_poll_failed` |
| **A webhook was not delivered** | `mailmanager webhook-deliveries <account> --status failed` | the delivery's status, attempts, last status code / error code; the report's `webhooks` block per account (`by_state`: blocked_host / no_secret / engine_off; failing; dropped); `mailmanager webhooks test <account> <id>` sends one ping now |
| **The service restarted** | `mailmanager diagnose state` (process section) or `mailmanager doctor` | the process runs: each start, how the previous run ended (`stopped` with the signal, `crashed` with the reason, `unclean` = killed: OOM, host restart), uptime; the error group `process crashing`; the log lines before the last heartbeat (`mailmanager logs history --until <time>`) |
| **The API is down / answers 503** | `mailmanager doctor --data-dir /data` on the host or a copy of the volume | static checks (unknown variables, configuration errors by variable name, secret files missing / unreadable / not JSON, CA file, disk full, data directory not writable, clock), the database files (unreadable, newer schema, damaged), the last runs, the recent warn+ lines; exit code 1 = problems found |
| **Something else failed, with a request id** | `mailmanager logs history --request-id <id>` | every line of that request; the id is in the error body, the CLI error line, the UI error toast and the `X-Request-Id` header |
| **Need to hand it to someone** | `mailmanager diagnose bundle -o bundle.json` (or `mailmanager doctor --bundle -o bundle.json`) | one file with everything above, private values replaced by keyed tokens; you keep `mailmanager diagnose legend` to read the tokens back |

## Who may call what

"Unrestricted admin" = role admin and no account allow list (`Principal.accounts === null`). A restricted caller
never gets a line, row or section without an account id, nor one of another account; instance-level data (configuration,
process, lines without an account) goes to unrestricted admins only.

| Route | Who | Restricted admin | Audited |
|---|---|---|---|
| `GET /diagnose/whoami` | any authenticated caller | own facts | no |
| `GET /diagnose` (report) | unrestricted admin | 403 | no |
| `GET /diagnose/state` | admin | its accounts only; instance sections `null`, `scoped: true` | no |
| `GET /diagnose/network` | admin | the IMAP servers of its accounts only | no (logged: `network check`, counts) |
| `POST /diagnose/accounts/:id/test` | admin (and read/write callers through `/accounts/:id/test`) | its accounts | no |
| `POST\|GET\|DELETE /diagnose/accounts/:id/trace` | unrestricted admin | 403 | start / stop (`trace.start`, `trace.stop`) |
| `GET /diagnose/logs` (ring) | unrestricted admin | 403 | no |
| `GET /diagnose/logs/history` | unrestricted admin | 403 | no |
| `GET /diagnose/errors`, `/errors/:id` | admin | groups of its accounts only (never `''` instance groups) | no |
| `PATCH /diagnose/errors/:id`, `DELETE /diagnose/errors` | admin | its groups only | yes (`errors.state` / `errors.purge`) |
| `GET /diagnose/errors/export` | admin | its groups only | yes (`errors.export`) |
| `GET /diagnose/storage` | unrestricted admin | 403 | no |
| `POST /diagnose/storage/:db/vacuum\|checkpoint\|backup` | unrestricted admin | 403 | yes (`storage.*`) |
| `GET /diagnose/bundle` | unrestricted admin | 403 | yes (`diagnose.bundle`) |
| `GET /diagnose/bundle/legend` | unrestricted admin | 403 | yes (`diagnose.legend`) |
| `POST /ui/api/v1/client-errors` | a UI session (proxy secret) | — | no (an error group, quota-limited) |
| `mailmanager doctor` (offline) | whoever can read the data volume | — | no (writes nothing) |

`tests/api/account-scope.test.ts` holds every route of this table against a restricted admin.

## Remote: state, network, trace

**`GET /diagnose/state`** — what the server is doing now: per account the connection (`connected`,
`consecutive_failures`, `last_error_code` / `last_error_at`, `last_ok_at`), the folders it watches with their poll
lag, the trace if one runs; the rule engine and webhook watcher / sender progress; the process (uptime, event loop
delay, memory, the previous run's end); the diagnostics stores. Every section has a `summary` and a `next_step`.

**`GET /diagnose/network`** — for every IMAP server of the accounts (and the OIDC issuer / JWKS, webhook hosts):
DNS, TCP, TLS (certificate trusted? names match? expiry), the IMAP greeting, STARTTLS where configured. A `verdict`
per target (`reachable`, `dns-failed`, `refused`, `blocked` = timed out, `tls-error`, `unknown`) and, when blocked,
the text of a firewall request (destination token, port). One check at a time (`409 conflict`), at most one per
10 s (`429 rate_limited`). Hosts appear as `host-<8 hex>` tokens.

**Mailbox trace** — `POST /diagnose/accounts/:id/trace {"minutes": 1-30}` records every mailbox call of that
account (op, ok, code, ms, bytes in, the folder as a token; never a subject, address or body) until it expires or
`DELETE` stops it; `GET` reads the latest trace and its events (`after_id` pages). At most 5,000 events per trace,
200 traces, 20,000 events in total; a running trace survives a restart.

## Remote: logs and errors

**`GET /diagnose/logs/history`** — the persisted copy of the log lines in `diag.db` (`MAILMANAGER_LOG_HISTORY_*`,
bounded by lines and bytes): filters `level`, `ch`, `account`, `request_id`, `run_id`, `since`, `until`, `grep`
(message text), keyset paging `before_id`; `format=ndjson`. The lines are those of the container log (docs/LOGGING.md).

**Error log** — `GET /diagnose/errors`: every warn/error line grouped by cause (fingerprint of channel, code and
message template) per account scope, with count, first / last seen, state (`open` / `acknowledged` / `resolved`; a
resolved group reopens when it happens again) and up to five samples (fields, request / run id). `PATCH` changes the
state, `DELETE ?state=` purges, `/export` gives NDJSON. The UI's Errors panel and `mailmanager errors …` read the same.
UI script errors arrive through `POST /ui/api/v1/client-errors` (quota-limited, fixed fields).

## Remote: the bundle and its legend

`GET /diagnose/bundle` (CLI `mailmanager diagnose bundle -o file`) is one JSON document (`format:
mailmanager-diagnostic-bundle/1`) with: build, configuration variables (name, set / unset, secret — never a value),
findings sorted errors first with their next step, the report, state, storage, the last network check
(`?network=1` runs a fresh one), error groups, recent log lines (warn and above; `?logs=all&since=<iso>` for all),
process runs, audit counts of the last 7 days by action / outcome / actor kind, schema versions.

Private values are replaced by **keyed tokens**: `acct-`, `host-`, `user-`, `folder-`, `caller-`, `hook-`, `pgp-`,
`text-` + 8 hex, an HMAC-SHA256 with a per-install key kept in `config.db`, so the same value always gives the same
token on this installation (two bundles can be compared) and a token cannot be reversed or looked up against a list
without the key. Known values of the installation (account ids, names, hosts, user names, rule and webhook folders,
webhook URLs, callers in the audit log, API key names) are replaced wherever they appear; then generic shapes: URLs
(host token, path `[path]`), e-mail and IP addresses, domain names, PGP key ids; then the secret scrub below.
`GET /diagnose/bundle/legend` (CLI `mailmanager diagnose legend`) maps each token back to its value. It is never part
of a bundle; keep it to yourself and read the tokens of a bundle someone sends back.

## Offline: `mailmanager doctor`

For a server that does not start, crashes in a loop, or cannot be reached: run the image's CLI against the data
volume (the container's own, or a copy).

```sh
docker run --rm -v mailmanager_data:/data:ro --env-file mailmanager.env <image> mailmanager doctor --data-dir /data
docker run --rm -v mailmanager_data:/data:ro --env-file mailmanager.env <image> mailmanager doctor --data-dir /data --bundle > bundle.json
```

It opens every database file read-only (a file with a write-ahead log through a read-only connection, so it reads
next to a running server; otherwise as `immutable`, so not even a `-shm` file is created). It never migrates and
never writes: it works on a read-only volume, a read-only root filesystem and a `chmod 0444` copy. With the
server's environment (`--env-file`) it also checks the configuration: unknown or misspelled variable names, the
configuration errors (by variable name), each secret file present, readable and parseable (never its content), the
CA file, the data directory writable and its free space, and the clock against the newest stored time.
`--quick-check` runs `PRAGMA quick_check` on every file. `--bundle [-o file]` writes the same bundle format
(`source: doctor`; report and network are absent, state is the doctor's view). Exit codes: `0` no problem found, `1`
at least one error finding, `2` usage, `4` no database file could be read.

## What each route returns

### `GET /api/v1/diagnose` — the report

| Field | Content |
|---|---|
| `generated_at` | ISO time |
| `build` | version, git sha, build date (from the image's build arguments), Node version, uptime, platform |
| `config` | `ok`, the number of errors / warnings / MCP errors / UI errors, and the **variable names** mentioned in those problem lines (the lines themselves can quote values and are not shown) |
| `env` | one row per server variable of `src/env-vars.ts` (and the per-group MCP variables): `name`, `state` (`set` / `unset`), `secret`; for secrets also `source` (`inline`, `file`, `secrets_dir`, `none`) and, for a file, `file_readable`. CLI-only variables are left out |
| `unknown_variables` | names of `MAILMANAGER_*` variables the server does not know (a configuration error) |
| `switches` | writes, rules, MCP, web UI, webhooks, PGP decryption, insecure TLS allowed, OIDC configured, number of API keys, which role groups are configured (yes/no), public URL set (yes/no), number of allowed hosts, MCP groups on/off |
| `limits` | message size cap, text clip, rate limit, retention days, rule poll floor and batch size |
| `db` | readable, writable (a lock is taken and released; nothing is written), schema version, `size_bytes` (pages in use), `file_bytes` and `wal_bytes` (on disk; null in memory), row count per table (`tables`), `bounds` (`retention_days`, `audit_max_rows`, `rule_runs_max_rows`, `audit_min_keep_hours` = the floor under the audit cap; 0 = off; `audit_hard_max_rows` = the ceiling the floor cannot override), `audit_floor_breach` (since the process started: rows younger than the floor the hard ceiling dropped — `rows`, `total_rows`, id range, `at`; null = none), `oldest_at` of `audit` / `rule_runs`, `audit_top_subs_last_hour` (the five actor `sub`s — never names — with the most audit rows in the last hour: `rows`, `events` = folded total) (docs/SCOPE.md §9) |
| `accounts[]` | per account: `id`, enabled, allow_writes, `host` as a token `host-<8 hex>`, port, TLS mode, tls_verify, `credential` (`found` / `missing` / `unreadable`), connected, last used, last ok, `last_error` (an error code), poll interval, rule counts (total / enabled / live with actions), the engine's last poll and code |
| `rule_engine` | enabled, running, accounts with enabled rules |
| `webhooks` | `enabled`, `watcher_running`, `allowed_hosts` (count); per account with webhooks: `by_state` (active / disabled / blocked_host / no_secret / engine_off), `hosts` (destination hosts as tokens `host-<8 hex>`; never a URL, path, query or folder), `deliveries` by status, `oldest_pending_age_sec`, `failing` (webhook id, consecutive failures, last error code), `dropped` (per webhook: events dropped without a delivery — `backlog_overflow`, `expired_held`, `last_at`) — docs/WEBHOOKS.md |
| `pgp` | `enabled`, `max_decrypted_bytes`, and per visible account `pgp_keys` (configured), `usable` (can decrypt now; null while PGP is off — the key check needs the PGP library, never loaded then), `reasons` (unusable keys by code: `unreadable`, `bad_passphrase`, `expired`, `no_encryption_subkey`), `expiring_soon` (within 30 days). **Never a fingerprint or key id** (they identify people) — `mailmanager accounts pgp <id>` shows those to an admin |
| `log_ring` | lines held, bytes, limits, lines dropped |
| `findings[]` | `{ level: error\|warn\|info, code, message, fix, account? }`, errors first |

Findings (fixed text, except the caller `sub`s in `db_cap_audit`; `account` is an account id when the finding is about one):

| Code | Level | When |
|---|---|---|
| `config_errors` | error | the configuration has errors (`/api` and `/mcp` answer 503) |
| `config_warnings` | info | the configuration has warnings |
| `mcp_config_errors` | error | MCP enabled with errors in its block |
| `ui_config_errors` | error | web UI enabled with errors in its block (e.g. no `MAILMANAGER_UI_PROXY_SECRET`): `/ui` answers 503 |
| `ui_no_public_url` | warn | web UI enabled without `MAILMANAGER_PUBLIC_URL`: every change from the UI is refused |
| `no_login_path` | error | no OIDC and no API key: nobody can log in |
| `no_admin_path` | warn | OIDC without an admin group and no API key |
| `db_not_writable` / `db_unreadable` | error | the database file / volume is read-only, or tables cannot be read |
| `db_audit_floor_breached` | error | the audit table reached `MAILMANAGER_AUDIT_HARD_MAX_ROWS` and the hard ceiling dropped rows younger than the keep floor (count, id range): the `audit` log channel is the record of them (in-process state: cleared by a restart; the error line stays in the log) |
| `db_cap_audit` | warn | with the floor (`MAILMANAGER_AUDIT_MIN_KEEP_HOURS` > 0): the audit table holds MORE rows than its cap and its oldest row is inside the floor — the floor is what keeps them, request volume is high; without a floor: at the cap with an oldest row under 24 h (the cap cuts fresh history). The message names the top actor `sub`s of the last hour (rows, events) — the only finding whose text is not fixed; look them up in the `audit` log channel, the full record |
| `db_cap_rule_runs` | warn | rule_runs at its row cap AND its oldest row is less than 24 h old: the cap is cutting into fresh history (raise `MAILMANAGER_RULE_RUNS_MAX_ROWS`) |
| `account_no_credential` | error | enabled account with no entry in `MAILMANAGER_IMAP_CREDENTIALS` |
| `account_credential_unreadable` | error | its credential entry names a file that cannot be read |
| `account_last_error` | warn | the last mailbox operation failed (newer than the last success) |
| `account_tls_verify_off` | warn | `tls_verify: false` (allowed by `MAILMANAGER_ALLOW_INSECURE_TLS`) |
| `account_tls_verify_refused` | error | `tls_verify: false` without `MAILMANAGER_ALLOW_INSECURE_TLS=true` |
| `writes_off_live_rule` | warn | a live rule with actions while `MAILMANAGER_WRITES_ENABLED` is false |
| `account_writes_off_live_rule` | warn | a live rule with actions on an account with `allow_writes: false` |
| `rules_on_disabled_account` | info | enabled rules on a disabled account |
| `rule_poll_failed` | warn | the engine's last poll of the account failed |
| `rules_engine_off` | warn | enabled rules exist but `MAILMANAGER_RULES_ENABLED` is false |
| `rules_engine_not_running` | warn | the engine is enabled but not running |
| `webhooks_engine_off` | warn | enabled webhooks exist but `MAILMANAGER_WEBHOOKS_ENABLED` is false |
| `webhook_blocked_host` | warn | a webhook's host is not in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS`: never contacted, deliveries held |
| `webhook_no_secret` | warn | an enabled webhook has no signing secret: nothing sent, deliveries held |
| `webhook_failing` | warn | a webhook failed its last 5 or more attempts in a row |
| `webhook_allow_list_empty` | warn | webhooks exist but `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` is empty |
| `webhook_backlog_overflow` | warn | undelivered events were dropped: a webhook reached `MAILMANAGER_WEBHOOK_MAX_BACKLOG` and its oldest deliveries failed with `backlog_overflow` (names the webhook id and count; while those rows are in the history) |
| `webhook_held_expired` | warn | held deliveries of a webhook that stayed disabled / blocked / without a secret expired after `MAILMANAGER_RETENTION_DAYS` (`expired_held`; names the webhook id and count) |
| `webhook_shared_secret` | info | two or more enabled webhooks sign with the same secret (e.g. the `"*"` default); per-webhook secrets recommended (digests are compared in memory, never shown) |
| `pgp_no_keys` | warn | PGP decryption enabled but `MAILMANAGER_PGP_KEYS` has no key for any account |
| `pgp_key_unusable` | error | a configured key cannot be read or unlocked (`unreadable` / `bad_passphrase`) |
| `pgp_account_no_usable_key` | error | no configured key of the account can decrypt now |
| `pgp_key_expired` | warn | a configured key has expired |
| `pgp_key_no_encryption` | warn | a configured key has no usable encryption subkey (revoked, signing-only) |
| `pgp_key_expiring` | info | a usable key expires within 30 days |

### `POST /api/v1/diagnose/accounts/:id/test`

The staged connection test (credential → connect → TLS → login → list folders; `stages` reports connect + TLS +
login as ONE entry, named `login` on success and after the failing stage otherwise, so a good test lists
`credential`, `login`, `list`):
`{ account, ok, stage, code, folders, capabilities, ms, stages }`. `stage` is the stage that failed, `code` an error
code. `capabilities` passes a fixed allow list of IMAP capability names (anything else the server sends is
dropped). `stages` lists the steps run, in order, as `{ stage, ms, ok }`: `credential` (TLS mode + password lookup, no
network), then the connection — one step of the IMAP client covering connect + TLS + login, named `login` when it
succeeds and by the stage that failed otherwise — then `list`. Steps after a failure are absent.

### `GET /api/v1/diagnose/logs`

The in-memory ring of recent log lines (`MAILMANAGER_LOG_RING_SIZE`, default 2000; `0` = off; also bounded by bytes).
Query: `level` (minimum), `ch` (channel), `since` (ISO time, inclusive), `after` (sequence number, for following),
`limit` (1–1000, default 200; without `after` the newest lines, with `after` the oldest after it).
Reply: `{ ring, lines: [ { seq, t, level, ch, msg, … } ], last_seq, truncated }`. Lines are returned as they were
logged; the logging rule (SCOPE §10) keeps tokens, passwords, addresses, subjects, bodies and folder names out of
every line in the first place. A caller is named in a line only by its `sub` (`caller`; `key:<name>` for an API
key, the identity provider's subject id for a user — never a user name or e-mail address), and a token whose
signature did not verify names nobody. To follow, pass the reply's `last_seq` as `after` next time.

### `GET /api/v1/diagnose/whoami`

`{ kind, role, role_source, api_key_name, groups, scopes, accounts }` — how the server authenticated this caller.
`role_source` is the rule that gave the role: `group_admin`, `group_write`, `group_read`, `read_open` (no read group
configured: every valid token may read) or `api_key`. `api_key_name` is the key's configured name (API keys only);
a user's name is never returned.

### `GET /api/v1/diagnose/storage` — the database files

One entry per file (`config`, `history`, `audit`, `diag`; docs/SCOPE.md §9): `file` (basename only, never a
directory), `schema_version` / `schema_current`, `page_size`, `page_count`, `freelist_count` (free pages a vacuum
would give back), `size_bytes` (pages in use), `file_bytes`, `wal_bytes`, `quick_check` (`ok` / `problems found` /
`could not run`; `?quick_check=false` skips it — it reads every page), `tables` (rows; for pruned tables also
`oldest_at`, `newest_at`, `cap`, `cap_used_pct`) and `backups` (backup files of that database in the data directory,
name + bytes). Top level: `state` (`fresh` / `current` / `migrated` / `error`), `legacy` (the kept single-file
database of an earlier release: name, bytes, when it was split), `last_prune` (time, ms, rows removed per table) and
`findings`:

| Code | Level | Means |
|------|-------|-------|
| `storage_quick_check` | error | `PRAGMA quick_check` found a problem in that file: restore it from a backup (diag.db / audit.db may simply be deleted while stopped) |
| `storage_free_pages` | info | more than 32 MiB and half the file are free pages: `POST …/storage/<db>/vacuum` |
| `storage_over_cap` | warn | a pruned table is over 110 % of its cap: the prune is not keeping up or failing (channel `db`) |
| `storage_backups_full` | info | five backups of that file are in the data directory: new ones are refused until old ones go |
| `storage_account_cleanup_pending` | warn | deleted accounts still have rows in history.db / diag.db; their ids cannot be created again until the retry succeeds (channel `db` names the failing file) |
| `storage_legacy_kept` | info | legacy database kept — delete when satisfied (docs/UPGRADING.md) |
| `storage_split_failed` | error | the one-time split of the legacy database failed; the code says why (docs/UPGRADING.md) |

`POST /api/v1/diagnose/storage/:db/vacuum` rebuilds the file (`VACUUM`; the file is locked meanwhile), `…/checkpoint`
moves the WAL into the file and truncates it, `…/backup` writes `<db>.backup-<YYYYMMDDTHHMMSSZ>.db` next to it
(`VACUUM INTO`, a consistent copy while the service runs; at most five, then `409 conflict`). Each answers the file
name, timings and byte counts; `409 conflict` while that file is busy (another maintenance call, an open
transaction, a lock held elsewhere), `400 invalid_argument` for another name.

## What these routes never return

Host names (only `host-<8 hex>` tokens: an HMAC with the per-install key in `config.db`, so equal hosts give equal
tokens on this installation and the token cannot be looked up against a list of host names without the key), IMAP user
names, passwords, API keys or tokens, any environment variable's value, mail addresses, subjects, bodies, folder
names, URLs, free-text problem lines, PGP key material, passphrases, fingerprints or key ids. Each reply is built field by field from allow-listed values (ids, booleans,
counts, error codes, ISO times, variable names); nothing is spread from a database row or a config object, so a field
added later cannot leak by accident. `tests/diagnose/` plants canary values (host, user name, password, API key,
subject, folder name, issuer URL) and checks that none appears in any reply or captured log line;
`tests/diagnose/harness.test.ts` does the same on the real app with a token carrying a planted user name, e-mail
address and display name (signed, wrong audience, unsigned, unknown API key, over REST and MCP).

### The secret scrub (every diagnose answer, the bundle and doctor)

As a second layer behind the field-by-field construction, every answer under `/api/v1/diagnose` (the report, state,
network, the log ring and history, the error log and its NDJSON export, the trace), the bundle and the offline
`doctor --bundle` pass a secret scrub (`src/diagnose/secret-scrub.ts`). Its list is the configured secrets RESOLVED
the way the server reads them (`src/secrets.ts`): the inline value, a variable holding a file path, or the variable
unset and a file named after it in `SECRETS_DIR`, plus every file a JSON secret names. It holds every API key value,
IMAP password, webhook signing secret, the UI proxy secret, PGP private-key material and passphrases, the diagnose
token key and any other secret-kind variable. Each value is removed as written and in its base64 (standard and
URL-safe), hex and URL-encoded forms, so a secret quoted inside an encoded error message is still removed. The list
is resolved per answer, kept in memory only for that answer, and never logged or counted. Secret-shaped text is
removed whatever its value: `mm_…` API keys, PEM / armored blocks, and any opaque run of 32 or more key characters
(32 is the shortest secret the service accepts). `doctor` reads the same files; a secret file it cannot read is
named in the bundle's `secrets_not_readable_here` (and as a failed check), and the pattern rules still apply.
`tests/diagnose/bundle-secrets.test.ts` provisions every secret in all three ways, plants each value in a log line,
an error sample, a finding text and a config warning — plain and encoded — and checks that no form appears in the
API bundle, the doctor bundle or the other answers.
