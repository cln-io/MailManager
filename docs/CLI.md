# `mailmanager` — the command-line client

A thin client of the REST API (`/api/v1`). It has no logic of its own and never opens a mailbox or the database, so
what it shows is what the server answers. It needs only Node (no extra packages).

## Running it

```sh
# from a checkout (development)
npx tsx src/cli/index.ts status          # or: npm run cli -- status

# inside the container (defaults to http://127.0.0.1:$PORT; still needs a token)
docker exec -e MAILMANAGER_TOKEN=/run/secrets/mm_cli_token mailmanager mailmanager status

# standalone, against a remote server
export MAILMANAGER_URL=https://mail.example.test
export MAILMANAGER_TOKEN=~/.config/mailmanager/token     # a value starting with / is read from that file
mailmanager diagnose
```

Target and credentials:

| Option | Variable | Meaning |
|---|---|---|
| `--url <url>` | `MAILMANAGER_URL` | server base URL; a trailing `/api/v1` is accepted. Default `http://127.0.0.1:$PORT` (PORT default 3000) |
| `--token <t>` | `MAILMANAGER_TOKEN` | an API key (`mm_…`) or an OAuth access token; a value starting with `/` is a file holding it |
| `--json` | | print the server's JSON reply instead of a table |
| `--yes`, `-y` | | do not ask before a change |
| `--help`, `-h` | | help for the command |

The token is sent only in the `Authorization` header. It is never echoed, never part of an error, and the CLI masks
it in every line it writes. `NO_COLOR` (any value) turns colour off; colour is used only on a terminal.

Exit codes: `0` ok, `1` API error (`error: <code> — <message>`, plus `hint: retryable …` when the server says the same
request may succeed later), `2` usage (bad arguments, missing token, a change without `--yes` off a terminal),
`3` cannot reach the server (the message names only the URL's origin).

Commands that change something (`accounts create|update|delete`, `messages move|copy|flag|subject-prefix`, `rules
create|update|delete`) ask `[y/N]` on a terminal; without a terminal they refuse unless `--yes` is given.

`mailmanager help` lists every command; `mailmanager help <command>` shows its options and an example.

## Commands

| Command | Example |
|---|---|
| `status` | `mailmanager status` |
| `whoami` | `mailmanager whoami` |
| `diagnose` | `mailmanager diagnose` |
| `logs [--level L] [--ch C] [--since T] [--request-id ID] [--run-id ID] [--limit N] [--follow]` | `mailmanager logs --level warn --follow` |
| `diagnose state` | `mailmanager diagnose state` |
| `diagnose network` | `mailmanager diagnose network` |
| `diagnose bundle [-o file] [--network] [--logs warn\|all] [--since T]` | `mailmanager diagnose bundle -o bundle.json` |
| `diagnose legend` | `mailmanager diagnose legend` |
| `doctor [--data-dir dir] [--bundle [-o file]] [--quick-check]` (offline, read-only; exit 0 ok, 1 problems, 4 nothing readable) | `mailmanager doctor --data-dir /data` |
| `accounts trace <id> --minutes N \| --show [--after-id] \| --stop` | `mailmanager accounts trace soc --minutes 10` |
| `logs history [--level] [--ch] [--account] [--request-id] [--run-id] [--since] [--until] [--grep TEXT] [--limit] [--before-id]` | `mailmanager logs history --request-id req-0123456789abcdef` |
| `errors list [--state] [--ch] [--account] [--since] [--limit] [--before-id]` | `mailmanager errors list --state open` |
| `errors show <id>` | `mailmanager errors show 12` |
| `errors ack <id>` / `errors resolve <id>` | `mailmanager errors resolve 12` |
| `errors export [-o file]` | `mailmanager errors export -o errors.ndjson` |
| `accounts list` | `mailmanager accounts list` |
| `accounts get <id>` | `mailmanager accounts get soc` |
| `accounts pgp <id>` | `mailmanager accounts pgp soc` |
| `accounts create <id> --host H --user U [--name] [--port] [--tls] [--no-tls-verify] [--allow-writes] [--no-enabled] [--poll-interval]` | `mailmanager accounts create soc --host imap.example.test --user soc@example.test --name "SOC box"` |
| `accounts update <id> [same options]` | `mailmanager accounts update soc --allow-writes --poll-interval 120` |
| `accounts delete <id>` | `mailmanager accounts delete old-box --yes` |
| `accounts test <id>` | `mailmanager accounts test soc` |
| `folders <account> [--counts]` | `mailmanager folders soc --counts` |
| `messages list <account> [--folder] [--unseen] [--flagged] [--from] [--to] [--subject] [--text] [--since] [--before] [--message-id] [--limit] [--before-uid]` | `mailmanager messages list soc --unseen --from example.test --limit 20` |
| `messages get <account> <mid> [--html] [--headers] [--decrypt]` | `mailmanager messages get soc m_WyJJTkJPWCIsMSw0Ml0 --headers` |
| `messages decrypted <account> <mid> [-o file] [--block n]` | `mailmanager messages decrypted soc m_WyJJTkJPWCIsMSw0Ml0 -o decrypted.eml` |
| `messages raw <account> <mid> [-o file]` | `mailmanager messages raw soc m_WyJJTkJPWCIsMSw0Ml0 -o message.eml` |
| `messages move <account> <mid> <folder> [--expect-message-id]` | `mailmanager messages move soc m_WyJJTkJPWCIsMSw0Ml0 Archive/2026` |
| `messages copy <account> <mid> <folder> [--expect-message-id]` | `mailmanager messages copy soc m_WyJJTkJPWCIsMSw0Ml0 Evidence` |
| `messages flag <account> <mid> [--add F]… [--remove F]…` | `mailmanager messages flag soc m_WyJJTkJPWCIsMSw0Ml0 --add '\Seen' --remove '\Flagged'` |
| `messages subject-prefix <account> <mid> <prefix> [--dry-run] [--expect-sha256 hex] [--expect-message-id]` | `mailmanager messages subject-prefix soc m_WyJJTkJPWCIsMSw0Ml0 '[PHISHING]' --dry-run` |
| `rules list <account>` | `mailmanager rules list soc` |
| `rules get <account> <rid>` | `mailmanager rules get soc 3 > rule.json` |
| `rules create <account> [--file rule.json]` | `mailmanager rules create soc --file rule.json` |
| `rules update <account> <rid> [--file rule.json]` | `mailmanager rules update soc 3 --file rule.json` |
| `rules delete <account> <rid>` | `mailmanager rules delete soc 3 --yes` |
| `rules test <account> <rid> [--limit N]` | `mailmanager rules test soc 3 --limit 50` |
| `rule-runs <account> [--rule R] [--limit N] [--before-id I]` | `mailmanager rule-runs soc --limit 20` |
| `webhooks list <account>` | `mailmanager webhooks list soc` |
| `webhooks get <account> <wid>` | `mailmanager webhooks get soc 1` |
| `webhooks create <account> <name> --hook-url U [--folder] [--payload ids\|envelope] [--no-enabled]` | `mailmanager webhooks create soc pipeline --hook-url https://hooks.example.test/mailmanager` |
| `webhooks update <account> <wid> [--name] [--hook-url] [--folder] [--payload] [--enabled\|--no-enabled]` | `mailmanager webhooks update soc 1 --no-enabled` |
| `webhooks delete <account> <wid>` | `mailmanager webhooks delete soc 1 --yes` |
| `webhooks test <account> <wid>` | `mailmanager webhooks test soc 1` |
| `webhook-deliveries <account> [--status S] [--webhook W] [--limit N] [--before-id I]` | `mailmanager webhook-deliveries soc --status failed` |
| `webhook-deliveries retry <account> <did>` | `mailmanager webhook-deliveries retry soc 42` |
| `audit [--actor] [--action] [--account] [--limit] [--before-id]` | `mailmanager audit --action message.move` |

Notes:

- Tables show times as the server gave them; long subjects are cut to the terminal width (`…`). Message ids are never
  cut, so they can be copied. Text from mail (subjects, bodies, header values) has control characters replaced by
  `?`, so a message cannot move the cursor or recolour the terminal.
- Webhooks (docs/WEBHOOKS.md): the receiver URL is `--hook-url` because `--url` is the MailManager server. Only an
  admin without an account restriction sees the full receiver URL; everyone else sees `<origin>/…`. `webhooks test`
  exits non-zero when the ping failed.
- `messages list` prints `next page: --before-uid N`; `audit`, `rule-runs` and `webhook-deliveries` print `older: --before-id N` (the
  server's `next_before_id`; nothing when it is null).
- The CLI reads the server's reply shapes exactly (docs/API.md): a reply without the expected field (another server
  version) is an error, exit code 1, `unexpected reply from the server: …`, never an empty table.
  tests/cli/e2e.test.ts runs every command against the real app.
- Limits follow the server: `messages list` and `rule-runs` 1-200, `audit` 1-500, `rules test` 1-100 (default 25),
  `logs` 1-1000.
- `messages get --decrypt` (PGP, docs/PGP.md) shows only decrypted content as decrypted; when the message also
  carries text that was not encrypted it prints `PARTIALLY ENCRYPTED — text outside the PGP block was not encrypted`
  and that text under its own `NOT ENCRYPTED` heading. Signatures are never verified. `messages decrypted` writes only
  decrypted bytes (like `messages raw`, never to a terminal); an inline message with several blocks needs `--block`.
- `messages raw` writes bytes: with `-o` to the file (mode 0600), without `-o` to a pipe; it refuses to write to a
  terminal.
- `rules create` / `update` read JSON from `--file` or from stdin (`mailmanager rules create soc < rule.json`).
  `rules get` prints JSON in the same shape, so `get → edit → update --file` round-trips.
- `accounts test` uses `POST /api/v1/diagnose/accounts/:id/test` (the staged test; it prints
  `stages: credential ok 2 ms, login FAILED 228 ms, …`). A failed connection test is a successful API call: exit code 0, `FAILED at stage …` printed;
  use `--json` and read `ok` in scripts.
- `logs --follow` polls `GET /api/v1/diagnose/logs` every 2 s with `since` (the time of the last line) and `after`
  (its sequence number), so no line is shown twice; Ctrl-C stops it.

## Remote debugging recipe

Someone reports "MailManager does nothing". With an admin token (an admin API key without an account restriction —
the report and the log ring refuse a restricted one):

```sh
mailmanager whoami                 # 1. is the token accepted, which role, and why (role_source)?
mailmanager status                 # 2. switches, accounts and their connection state
mailmanager diagnose               # 3. findings first: config errors, missing credentials, writes off, engine off
mailmanager accounts test soc      # 4. which stage fails for the account: credential, connect, tls, login, list
mailmanager logs --level warn      # 5. what the server logged recently (add --ch mail, or --follow)
```

`diagnose`, `whoami` and `logs` output is paste-safe (docs/DIAGNOSE.md): hosts appear as `host-<8 hex>`, never
names, users, addresses, subjects or secrets. Paste them into the ticket as they are.
