# MailManager on Docker Swarm

REST API (`/api/v1`) and an optional MCP endpoint (`/mcp`) over several IMAP mailboxes. Stack file:
`deploy/swarm/mailmanager.yml`. Behaviour and defaults: docs/SCOPE.md. First-time setup (Authentik, first account,
testing): docs/SETUP.md.

Accessible at: `https://mail.example.test` — `/api/v1/…`, `/mcp`, `/.well-known/oauth-protected-resource*`,
`/healthz`. Every other path has no Traefik router (404).

Authentication: done by the app on every path (bearer: OAuth access token from Authentik, or an `mm_…` API key).
These paths are routed **without** the Authentik forward-auth middleware; the router's middleware blanks the
`X-Authentik-*` and `x-litellm-api-key` headers, and the app strips them again. `GET /healthz` is public and says
nothing private.

Ports:
```
HOST-EXPOSED   none
INTERNAL-ONLY  3000   mailmanager_app (through Traefik / the traefik-int overlay)
```

Service: `mailmanager_app` — 1 replica, pinned to `SWARM-NODE-1.EXAMPLE.TEST` (SQLite on a node-local volume;
one process owns the database and the mailbox connections, docs/SCOPE.md §12). `update_config.order: stop-first`
so two tasks never share the file.

Volume: `mailmanager-data` (external) → `/data`, four SQLite files (docs/SCOPE.md §9): `config.db` (accounts, rules,
webhooks, cursors and progress markers — back this one up), `history.db` (rule runs), `audit.db`, `diag.db`
(troubleshooting data, disposable). No mail content except rule-run subjects clipped to 200 characters. An install
from an earlier release still has `mailmanager.db`: it is split into the four files at the first start and kept as
`mailmanager.db.migrated-<date>` (docs/UPGRADING.md "Storage"); the volume needs about twice its size free once.

Audit record: the `audit` table is a capped view. The full record is the container log channel `audit` (one JSON
line per event on stdout, never dropped by `LOG_LEVEL`) — ship the service's logs to your log store
(docs/SCOPE.md §10).

## Prerequisites

- External network `traefik-int` (the Traefik stack), Traefik entrypoints `web` and `websecure`.
- Outbound from the node to the IMAP servers (993 for `implicit`, 143 for `starttls`) and, with OAuth, to the
  identity provider's JWKS URL.
- The image where the node can pull it. CI pushes `ghcr.io/<owner>/mailmanager` (`:latest`, `:main`,
  `:sha-<short>`; a private package; linux/amd64 and linux/arm64) after the checks and the real-IMAP tests pass on main. Either let the node pull
  from there (`docker login ghcr.io` with a token that has `read:packages`, deploy with `--with-registry-auth`) or
  mirror it into your own registry (`registry.example.test/mailmanager:latest` in the stack file). For production
  pin a `:sha-<short>` tag rather than `:latest`.

## Secrets

Two Swarm secrets, named like the variables. The variables stay unset in the stack, so the server reads
`/run/secrets/MAILMANAGER_API_KEYS` and `/run/secrets/MAILMANAGER_IMAP_CREDENTIALS` (`SECRETS_DIR`, default
`/run/secrets`). Both are mounted with `uid`/`gid` 1000 (the image's user `node`) and mode 0400.

**`MAILMANAGER_API_KEYS`** — JSON array of server-to-server keys. A key is `mm_` + random, at least 32 characters
in total; `accounts` is optional (absent = all accounts); `role` is `read`, `write` or `admin`.

```bash
# one key, generated on the manager; printed once so you can hand it to the caller over a safe channel
KEY="mm_$(openssl rand -hex 32)"; echo "$KEY"
printf '[{"name":"ingest-prod","key":"%s","role":"write","accounts":["soc"]}]' "$KEY" \
  | sudo docker secret create MAILMANAGER_API_KEYS -
unset KEY
```

Add an `admin` key for yourself (to create accounts with the CLI) as a second entry of the same array.

**`MAILMANAGER_IMAP_CREDENTIALS`** — JSON object, key `user@host` or `user@host:port` (the account's stored
username and host, exactly), value the password. The command reads the password from the prompt, so it does not
land in the shell history:

```bash
read -rs -p "IMAP password: " P && \
  printf '{"svc-soc@imap.example.test":"%s"}' "$P" | sudo docker secret create MAILMANAGER_IMAP_CREDENTIALS - && unset P
```

A password containing `"` or `\` must be JSON-escaped. A value starting with `/` is read as a file at connect time
(so a password can live in its own secret, mounted under another name, and the JSON only points at it).

Editing an account's username, host or port makes the lookup miss: the account then has no credential and nothing
is sent anywhere until the JSON has the new key.

**`MAILMANAGER_UI_PROXY_SECRET`** — only for the optional web UI (docs/UI.md): a random value (>= 32 characters)
that Traefik adds as `X-MailManager-Proxy-Secret` on the UI router; the app believes the Authentik forward-auth
headers only with it. Keep the value for the deploy command (the label reads `${MAILMANAGER_UI_PROXY_SECRET_VALUE}`):

```bash
V=$(openssl rand -hex 32); printf '%s' "$V" | sudo docker secret create MAILMANAGER_UI_PROXY_SECRET -
# uncomment the mailmanager-ui labels, the secret entry and MAILMANAGER_UI_ENABLED in the stack file, then:
sudo MAILMANAGER_UI_PROXY_SECRET_VALUE="$V" docker stack deploy -c mailmanager.yml mailmanager; unset V
```

Every later `docker stack deploy` needs `MAILMANAGER_UI_PROXY_SECRET_VALUE` again (an empty value makes Traefik send
an empty header: every UI request answers 401). Rotation: docs/UI.md.

## Start

```bash
sudo docker volume create mailmanager-data
# the two secrets above
sudo docker stack deploy -c mailmanager.yml mailmanager
sudo docker service logs mailmanager_app 2>&1 | head -n 20      # one startup line; problems are named there
curl -s https://mail.example.test/healthz
```

A configuration with errors does not stop the process: `/healthz` answers, `/api` and `/mcp` answer 503, and the
startup line names every problem.

## Check from inside the container

```bash
C=$(sudo docker ps -q -f name=mailmanager_app)
sudo docker exec -e MAILMANAGER_TOKEN="<an admin API key>" "$C" mailmanager status
sudo docker exec -e MAILMANAGER_TOKEN="<an admin API key>" "$C" mailmanager diagnose
```

The CLI talks to `http://127.0.0.1:$PORT` inside the container and needs a token like any other caller
(docs/CLI.md). Passing the key with `-e` puts it in the process list of the host for that moment; on a shared host
use a file instead (`MAILMANAGER_TOKEN=/path/to/file`).

## Rotate

A Docker secret cannot be changed. Create a new one, point `source` at it, redeploy, remove the old one. The task
restarts with the update, which also re-reads the secrets.

**An API key, without downtime for the caller:**

1. Make a new array with the OLD entry and a NEW entry (another `name`, e.g. `ingest-prod-2`, a fresh key):
   `… | sudo docker secret create MAILMANAGER_API_KEYS_V2 -`
2. In the stack file: `source: MAILMANAGER_API_KEYS_V2` (keep `target: MAILMANAGER_API_KEYS`), and the new name under
   the top-level `secrets:` (`external: true`). `sudo docker stack deploy -c mailmanager.yml mailmanager`.
3. Switch the caller to the new key; check the audit (`mailmanager audit --actor ingest-prod-2`).
4. Secret `MAILMANAGER_API_KEYS_V3` without the old entry, deploy again, then
   `sudo docker secret rm MAILMANAGER_API_KEYS MAILMANAGER_API_KEYS_V2`.

**An IMAP password:** change it on the mail server, create `MAILMANAGER_IMAP_CREDENTIALS_V2` with the new value,
point `source` at it, deploy, `mailmanager accounts test <id>`, remove the old secret. The service has no
credential cache, but the secret file only changes with a redeploy.

## Stop / update

```bash
sudo docker stack rm mailmanager                     # stop (the volume and the secrets stay)
sudo docker service update --force mailmanager_app   # restart on the pulled :latest
```

## Notes

- Keep replicas at 1. A second process would poll the same rules twice and write the same SQLite file.
- The external volume is empty when created; Docker copies the image's `/data` (owned by `node`) into it on the
  first mount. A volume created or filled otherwise must be writable by uid 1000.
- Every safety switch in the stack file is at its safe default with a comment saying what `true` does. Turn on one
  at a time (docs/SETUP.md).
- Timeouts: an IMAP operation stops at `MAILMANAGER_IMAP_OP_TIMEOUT_MS` (60 s), an MCP tool call at
  `MAILMANAGER_MCP_TOOL_TIMEOUT_MS` (45 s). If long calls are cut off with no answer, check Traefik's entrypoint
  and service timeouts and those of the caller (*unverified* for this project; carried over from another service
  where the websecure entrypoint had a 60 s `readTimeout`).
