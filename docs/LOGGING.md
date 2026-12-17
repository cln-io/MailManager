# Logging

MailManager writes one JSON object per line: `debug` and `info` on stdout, `warn` and `error` on stderr. The container
log (`docker logs`, `docker service logs`, your log shipper) is the primary record; the server also keeps a bounded
copy of the lines in `diag.db` (`GET /api/v1/diagnose/logs/history`, docs/DIAGNOSE.md) and an error log grouped by
cause (`GET /api/v1/diagnose/errors`).

## Schema

Every line starts with the same four keys, then the fields of that line:

| key | meaning |
|-----|---------|
| `t` | ISO 8601 time, UTC, milliseconds |
| `level` | `debug`, `info`, `warn`, `error` |
| `ch` | channel: `app` (startup, config, shutdown), `api` (REST access line, refusals), `mcp`, `tool`, `mail` (mailbox calls), `rules`, `audit`, `auth`, `db`, `webhooks` |
| `msg` | fixed text (never caller-supplied text); grep on it |
| `request_id` | `req-<16 hex>` on every line written while serving an HTTP request; the same id is in the `X-Request-Id` response header, the error body and the audit row |
| `run_id` | `run-<12 hex>` on every line of one rule poll or webhook pass |
| `account` | account id, where the line concerns one account |
| `code` | the error code (`mailbox_auth_failed`, `mailbox_unavailable`, …) on a failure |
| `ms` | duration of the operation |

Other common fields: `op` (mailbox operation), `cause` (the lower-level cause code), `status` and `route` (the API
access line: the route TEMPLATE, never path values or query), `caller` (`key:<name>` or the token's `sub`, never a
name or address), `uid`, `rule`, `webhook`, `delivery`, `attempt`, `rows`, `slow`.

Never in a line: tokens, API keys, passwords, the Authorization header, subjects, addresses, bodies, file names,
folder names, upstream error text, PGP key material, the part of a webhook URL after the origin.

## Examples

```json
{"t":"2026-12-17T10:11:12.345Z","level":"info","ch":"app","msg":"mailmanager listening","port":3000,"version":"0.1.0","configured":true,"accounts":2,"log_level":"info","log_format":"json","slow_op_ms":5000,"config_warnings":0,"config_errors":0}
{"t":"2026-12-17T10:11:20.001Z","level":"info","ch":"api","msg":"request","request_id":"req-3f2a9c0d1e4b5a6c","method":"GET","route":"/api/v1/accounts/:id/messages","status":200,"ms":84,"caller":"key:soc-automation","kind":"api_key"}
{"t":"2026-12-17T10:12:00.410Z","level":"warn","ch":"mail","msg":"mailbox call failed","run_id":"run-0a1b2c3d4e5f","account":"soc","op":"listSince","code":"mailbox_auth_failed","cause":"auth","ms":231}
{"t":"2026-12-17T10:12:05.002Z","level":"warn","ch":"mail","msg":"slow mailbox call","account":"soc","op":"fetchRaw","ms":7311,"slow":true}
{"t":"2026-12-17T10:20:00.000Z","level":"info","ch":"app","msg":"shutting down","signal":"SIGTERM"}
{"t":"2026-12-17T10:20:00.412Z","level":"info","ch":"app","msg":"shutdown complete","signal":"SIGTERM","uptime_s":3600}
```

## Lifecycle lines

- Start: `process started` (build, the previous run's end), one `database opened` per file, a warn line per
  configuration warning, an error line with `problems` when the configuration has errors (`/api` then answers 503),
  then `mailmanager listening` — the summary: port, build, switches, secret SOURCES (env / file / secrets_dir /
  unset, never values), account count, log settings, warning / error counts.
- A run that did not stop cleanly: `the previous run did not stop cleanly` (warn) at the next start.
- Stop: `shutting down` (signal), `shutdown complete` (uptime), or `shutdown timed out; exiting` (error) after 10 s.
- Crash: `process crashing` (error) from the uncaught-exception hook, then the process exits.

## Settings

| variable | default | |
|----------|---------|-|
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `LOG_LEVEL_<CHANNEL>` | `LOG_LEVEL` | one channel only, in both directions: `LOG_LEVEL_MAIL=debug` shows every mailbox call (`mailbox call`, op and ms) without the rest at debug; `LOG_LEVEL_API=warn` drops the access lines of successful requests. Channels: `APP API MCP TOOL MAIL RULES AUTH DB WEBHOOKS` |
| `LOG_FORMAT` | `json` | `pretty` prints `HH:MM:SS.mmm LEVEL channel msg  key=value …` — only when stdout is a terminal (`docker run -it`, `npm run dev`); otherwise JSON is written and a warn line says so |
| `MAILMANAGER_SLOW_OP_MS` | `5000` | a request or mailbox call that takes at least this long is a `warn` line with `slow: true` (`request` / `slow mailbox call`); `0` = off |

The `audit` channel is the audit record: no level setting drops it. A request that ends with a 5xx status is a
`warn` access line, so `LOG_LEVEL=warn` still shows it.

## Grep recipes

With `jq` (or `grep` on the fixed `msg` text):

```sh
# everything about one request (the id is in the error toast, the CLI error line and the X-Request-Id header)
docker logs mailmanager 2>&1 | grep '"req-3f2a9c0d1e4b5a6c"'
# every failure of one account, with its code
docker logs mailmanager 2>&1 | jq -c 'select(.account=="soc" and (.level=="warn" or .level=="error")) | {t,msg,op,code,cause}'
# slow operations
docker logs mailmanager 2>&1 | jq -c 'select(.slow==true) | {t,ch,op,route,ms}'
# restarts and how each run ended
docker logs mailmanager 2>&1 | jq -c 'select(.msg|test("process started|shutting down|shutdown complete|did not stop cleanly|process crashing"))'
# what one rule poll did
docker logs mailmanager 2>&1 | grep '"run-0a1b2c3d4e5f"'
# error codes by count
docker logs mailmanager 2>&1 | jq -r 'select(.code) | .code' | sort | uniq -c | sort -rn
# who changed what (the audit channel)
docker logs mailmanager 2>&1 | jq -c 'select(.ch=="audit") | {t,action,actor_sub,account_id,outcome}'
```

Without access to the container log, the same lines are in `diag.db`: `mailmanager logs history --level warn
--account soc`, `--request-id`, `--run-id`, `--since` (docs/CLI.md), or offline with `mailmanager doctor`.
