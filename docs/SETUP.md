# Setup: from nothing to a working MailManager

Step by step for the operator. All names are placeholders: replace `mail.example.test` (MailManager),
`auth.example.test` (Authentik), `imap.example.test` (the mail server), `chat.example.test` (LibreChat),
`litellm.example.test`. Never put real host names, keys or passwords in a repository.

Behaviour and defaults are defined in docs/SCOPE.md; where this guide and SCOPE differ, SCOPE wins.

There are three kinds of secret in this setup (four with the optional web UI). Do not mix them up:

| Secret | Made in | Used by | Where it lives |
|---|---|---|---|
| **MailManager API key** (`mm_…`) | you (`openssl rand`) | a machine caller, e.g. an ingestion service | secret `MAILMANAGER_API_KEYS` + the caller's own secret store |
| **IMAP password** | the mail server | MailManager only | secret `MAILMANAGER_IMAP_CREDENTIALS` |
| **OAuth client secret** | Authentik (the provider) | the chat client / a client-credentials caller | the client's config, never MailManager |
| **UI proxy secret** (web UI only, §11) | you (`openssl rand`) | Traefik (adds it on the UI router) + MailManager | secret `MAILMANAGER_UI_PROXY_SECRET` + the deploy shell |

MailManager never sees the OAuth client secret. No caller ever sees an IMAP password.

Parts marked *unverified* were carried over from other services' setup notes and have not yet been checked against
this project.

---

## 1. Authentik: provider, application, scope, groups

Needed for people (and chat clients) calling with OAuth access tokens. If only API keys will call MailManager, skip
to step 2: with `MAILMANAGER_OIDC_ISSUER` and `MAILMANAGER_OIDC_JWKS_URL` unset, only API keys authenticate.

MailManager is an OAuth **resource server**: it validates access tokens locally against the provider's JWKS (issuer,
signature, audience, expiry, scope, groups). It never asks Authentik anything else.

### 1.1 Scope mapping

Customization → Property Mappings → **New** → *Scope Mapping*:

| Field | Value |
|---|---|
| Name | `mailmanager scope` |
| Scope name | `mailmanager` (becomes `MAILMANAGER_OIDC_REQUIRED_SCOPE`; optional, empty = no scope required) |
| Expression | `return {}` (the scope adds no claims; MailManager only checks it was granted) |

### 1.2 Groups

Directory → Groups: three groups, one per role (names are yours; they become the variables):

| Group (example) | Variable | Role |
|---|---|---|
| `mailmanager-read` | `MAILMANAGER_GROUP_READ` | read |
| `mailmanager-write` | `MAILMANAGER_GROUP_WRITE` | write |
| `mailmanager-admin` | `MAILMANAGER_GROUP_ADMIN` | admin |

The highest matching group wins (admin > write > read). A token in none of the configured groups is refused (403).
An unset write or admin variable: that role cannot be reached by token. **An unset read variable: every valid token
of the provider may read** — set it.

The token must carry the group **names** in its `groups` claim (Authentik's default `profile` mapping does this;
*unverified* for this project: check it in the Preview tab, 1.5).

### 1.3 Provider

Applications → Providers → **New** → *OAuth2/OpenID Provider*:

| Setting | Value |
|---|---|
| Name | `Provider for MailManager` |
| Authorization flow | `default-provider-authorization-implicit-consent` |
| Client type | Confidential |
| Client ID | **exactly the audience MailManager expects**: `https://mail.example.test` (= `MAILMANAGER_PUBLIC_URL`, the default of `MAILMANAGER_OIDC_AUDIENCE`). Authentik puts the client ID in the token's `aud`. No trailing slash |
| Client secret | the generated one; it goes to the chat client (step 9) or a client-credentials caller (2b), never to MailManager |
| Grant types | *Authorization Code* and *Refresh token*. Add *Client credentials* only if a machine caller will use path 2b |
| Redirect URIs | the chat client's callback, if any (step 9): `https://chat.example.test/api/mcp/MailManager/oauth/callback`, mode *Strict* |
| Signing key | an RSA certificate (e.g. `authentik Self-signed Certificate`). **Without a signing key Authentik signs HS256 with the client secret and MailManager refuses every token** (only RS256 / ES256 are accepted) |
| Access token validity | `minutes=5` (default) for direct callers; see 9.3 before choosing LiteLLM |
| Refresh token validity | `days=30` (default) |
| Scopes | `openid`, `email`, `profile`, `offline_access`, plus `mailmanager scope` from 1.1 |
| Issuer mode | *Each provider has a different issuer*: the issuer becomes `https://auth.example.test/application/o/mailmanager/` |

### 1.4 Application

Applications → Applications → **New Application ▾ → with Existing Provider**:

| Field | Value |
|---|---|
| Name | `MailManager` |
| Slug | `mailmanager` (part of the issuer and JWKS paths) |
| Provider | `Provider for MailManager` |

On the application's *Policy / Group / User Bindings* tab, bind the three groups of 1.2 so nobody else can complete a
sign-in. MailManager checks the `groups` claim itself either way.

### 1.5 Check a token

The provider's *Preview* tab (pick a user in one of the groups) shows the access token. MailManager needs:

- `iss` = `https://auth.example.test/application/o/mailmanager/` → `MAILMANAGER_OIDC_ISSUER`, copied exactly
- `aud` = `https://mail.example.test` (the client ID)
- `alg` RS256 or ES256 in the header
- `exp`, a non-empty `sub`
- `scope` containing `mailmanager` (when `MAILMANAGER_OIDC_REQUIRED_SCOPE` is set)
- `groups` with the group names of 1.2

`preferred_username` becomes the actor name in the audit log.

### 1.6 MailManager settings

```
MAILMANAGER_PUBLIC_URL=https://mail.example.test
MAILMANAGER_OIDC_ISSUER=https://auth.example.test/application/o/mailmanager/
MAILMANAGER_OIDC_JWKS_URL=https://auth.example.test/application/o/mailmanager/jwks/
MAILMANAGER_OIDC_REQUIRED_SCOPE=mailmanager
MAILMANAGER_GROUP_READ=mailmanager-read
MAILMANAGER_GROUP_WRITE=mailmanager-write
MAILMANAGER_GROUP_ADMIN=mailmanager-admin
# MAILMANAGER_OIDC_AUDIENCE=       only if the client ID differs from MAILMANAGER_PUBLIC_URL
```

`MAILMANAGER_OIDC_JWKS_URL` must be https (plain http only to loopback). The container must reach it: with a proxy,
put the Authentik host in `NO_PROXY` if it is internal; with a private CA, `NODE_EXTRA_CA_CERTS`.

---

## 2. A machine caller (e.g. an ingestion service)

Two ways. Use **2a** unless you have a reason not to.

### 2a. API key (recommended)

A key is `mm_` + random, at least 32 characters, with a role and optionally the accounts it may touch. It lives in
the secret `MAILMANAGER_API_KEYS`, a JSON array:

```json
[
  { "name": "ingest-prod", "key": "mm_<64 hex>", "role": "write", "accounts": ["soc"] },
  { "name": "ops-admin",    "key": "mm_<64 hex>", "role": "admin" }
]
```

```bash
KEY="mm_$(openssl rand -hex 32)"; echo "$KEY"     # hand it to the caller over a safe channel
```

- `name` appears in the audit log (`actor`) and in `whoami`. One entry per caller, so you can revoke one.
- `role`: give a caller the lowest that works. Moving mail needs `write`; only operators need `admin`.
- `accounts`: absent = every account. List them for a caller that should only see its own mailbox.
- MailManager keeps only the SHA-256 of each key and compares in constant time. A bearer value starting with `mm_` is
  only ever checked as an API key.
- API keys work on `/api` only, never on `/mcp`.

Creating and rotating the secret on Swarm: deploy/swarm/mailmanager.md. Using it from the calling service: docs/INTEGRATING.md.

### 2b. Authentik client credentials (service account) — *unverified*

The caller gets its own access token from Authentik and sends it like a person's token; its role comes from its
groups. Steps (Authentik's client-credentials flow with a service account; *unverified* for this project):

1. Directory → Users → *Create Service account* (e.g. `svc-ingest`); note the app password token it creates.
2. Put the service account in `mailmanager-write` (or `-read`).
3. Tick *Client credentials* on the provider of 1.3.
4. The caller fetches a token:

   ```bash
   curl -s https://auth.example.test/application/o/token/ \
     -d grant_type=client_credentials \
     -d client_id=https://mail.example.test \
     -d username=svc-ingest \
     --data-urlencode password@/path/to/app-password-file \
     -d scope="mailmanager"
   ```

5. Check in the reply's `access_token`: `aud`, `scope`, `groups` as in 1.5.

Costs of this path: the caller must refresh tokens before they expire, and a Authentik outage stops it. An API key
has neither problem.

---

## 3. Traefik

The machine paths check the bearer themselves, so `/api`, `/mcp`, `/.well-known/oauth-protected-resource*` and
`/healthz` are routed **without** the Authentik forward-auth middleware (a machine caller cannot pass an interactive
login). A header middleware blanks `X-Authentik-*`, `x-litellm-api-key` and `X-MailManager-Proxy-Secret`; the app
strips them on every path outside `/ui` too, so a forged header never yields an identity. The optional web UI
(`/ui`) is the one path routed **with** forward auth: §11.

The labels are in `deploy/swarm/mailmanager.yml` (one host, `mail.example.test`; every other path has no router and
gets Traefik's 404). If you route MailManager through a router that has forward auth, API calls will receive an
Authentik login page instead of JSON.

Deploy: deploy/swarm/mailmanager.md. For a quick local run: `docker-compose.example.yml` (README).

Check from outside:

```bash
curl -s https://mail.example.test/healthz                     # 200, build info and switches, nothing private
curl -si https://mail.example.test/api/v1/status | head -n 1   # 401: the app answered, not an Authentik page
```

---

## 4. The first account

An account is an IMAP mailbox: `id` (slug, `^[a-z0-9][a-z0-9-]{1,39}$`), `name`, `host`, `port`, `tls` (`implicit` or
`starttls`; plaintext IMAP is not supported), `username`. Passwords are never sent to the API.

1. **Credential entry.** Add the password to the secret `MAILMANAGER_IMAP_CREDENTIALS` (JSON object):

   ```json
   { "svc-soc@imap.example.test": "the-password" }
   ```

   The key is the account's `username` + `@` + `host` (or `user@host:port` for a specific port), exactly as you will
   store them. A value starting with `/` is read as a file at connect time. Redeploy so the container gets the new
   secret (deploy/swarm/mailmanager.md, "Rotate").

2. **Create the account** (role admin):

   ```bash
   curl -s -X POST https://mail.example.test/api/v1/accounts \
     -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
     -d '{"id":"soc","name":"SOC shared mailbox","host":"imap.example.test","username":"svc-soc"}'
   ```

   `port`, `tls`, `tls_verify`, `enabled`, `allow_writes` (`false`) and `poll_interval_sec` take their defaults when
   omitted (docs/API.md). `GET /api/v1/accounts/soc` shows `credential: found` or `missing`.

3. **Test it** (credential, connect, TLS, log in, list folders; reports the stage that failed and each stage's
   time. The reply's `stages` list has three entries on success — `credential`, `login`, `list` — because connect,
   TLS and log in are one step of the IMAP client: it is named `login` when it succeeds and `connect`, `tls` or
   `login` after the stage that failed; it also runs on a disabled account, so you can create it with `"enabled": false` and enable it after a
   good test; `mailmanager accounts test soc` prints the same and exits 0 even when the test fails):

   ```bash
   curl -s -X POST https://mail.example.test/api/v1/accounts/soc/test -H "Authorization: Bearer $ADMIN_KEY"
   ```

| `stage` / `code` | Meaning | Fix |
|---|---|---|
| `credential` / `no_credential` | no entry for `username@host` | add it with exactly the stored username and host; redeploy |
| `connect` / `mailbox_unavailable`, `timeout` | host, port or network | port 993 for `implicit`, 143 for `starttls`; firewall from the node |
| `tls` | certificate not trusted | `NODE_EXTRA_CA_CERTS` with the internal CA; `tls_verify: false` only with `MAILMANAGER_ALLOW_INSECURE_TLS=true`, never in production |
| `login` / `mailbox_auth_failed` | wrong password or the mailbox refuses the login method | check the password; the account must allow IMAP password login (no XOAUTH2 in v1) |

Changing `username`, `host` or `port` later makes the credential lookup miss until the secret has the new key:
nothing is sent to the new destination with the old password.

---

## 5. Test it with the CLI

The CLI is a client of the REST API: what it shows is what production answers (docs/CLI.md). Inside the container:

```bash
C=$(docker ps -q -f name=mailmanager_app)
docker exec -e MAILMANAGER_TOKEN="$ADMIN_KEY" "$C" mailmanager whoami
docker exec -e MAILMANAGER_TOKEN="$ADMIN_KEY" "$C" mailmanager status
docker exec -e MAILMANAGER_TOKEN="$ADMIN_KEY" "$C" mailmanager folders soc --counts
docker exec -e MAILMANAGER_TOKEN="$ADMIN_KEY" "$C" mailmanager messages list soc --unseen --limit 5
docker exec -e MAILMANAGER_TOKEN="$ADMIN_KEY" "$C" mailmanager diagnose
```

From a workstation: `mailmanager --url https://mail.example.test --token /path/to/key-file status`
(`npm run cli -- …` in a checkout).

---

## 6. Turning writes on

Writes (move, copy, flags, create folder) need all three:

1. `MAILMANAGER_WRITES_ENABLED=true` in the stack, redeploy.
2. The account: `curl -s -X PATCH …/api/v1/accounts/soc -H "Authorization: Bearer $ADMIN_KEY"
   -H 'Content-Type: application/json' -d '{"allow_writes":true}'`
3. A caller with role `write` (an API key with `"role":"write"`, or a token in `MAILMANAGER_GROUP_WRITE`).

Missing one answers 403 `writes_disabled`, `account_writes_disabled` or `forbidden`. There is no delete and no send; a subject prefix (docs/API.md) replaces a message by a changed copy and needs a mail server with UIDPLUS.
Every write leaves an audit row (`mailmanager audit`). Try one move by hand (`mailmanager messages move soc <mid>
<folder>`) before letting a service do it.

---

## 7. Enabling rules

1. Create a rule (role admin). It starts as `mode: dry_run`:

   ```bash
   curl -s -X POST https://mail.example.test/api/v1/accounts/soc/rules \
     -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{
       "name": "vendor alerts to folder",
       "match": { "mode": "all", "conditions": [ { "field": "from", "op": "domain_is", "value": "alerts.example.test" } ] },
       "actions": [ { "type": "move", "folder": "Vendor alerts" } ]
     }'
   ```

2. Test it against the newest messages of its folder (never acts): `POST …/rules/<rid>/test`.
3. `MAILMANAGER_RULES_ENABLED=true`, redeploy. The poller only looks at mail that arrives **after** it first sees the
   folder; it never acts on mail that was already there.
4. Watch `mailmanager rule-runs soc` for a while: outcome `dry_run` shows what it would have done.
5. Switch the rule to live: `PATCH …/rules/<rid>` with `{"mode":"live"}`. Live actions still pass every write gate
   of step 6; a gated action is recorded as `skipped_writes_off`. A live rule never applies twice to the same
   message (an `applied` row for that rule and message makes the engine skip it).

The enabled rules of one folder may read at most 30 distinct `header:<name>` fields together; a create or change
that goes over is refused with 400 `invalid_argument`.

Conditions, actions and the engine: docs/SCOPE.md §7, docs/API.md.

### 7a. Webhooks instead of polling (optional)

A receiver (your analysis pipeline, a SOAR) can be told when mail arrives instead of polling: docs/WEBHOOKS.md.

1. Allow the receiver's host and give a signing secret (a Docker secret file):

   ```bash
   MAILMANAGER_WEBHOOK_ALLOWED_HOSTS=hooks.example.test          # host, host:port or http://host:port; nothing else is ever contacted
   MAILMANAGER_WEBHOOK_SECRETS=/run/secrets/mailmanager_webhook_secrets
   # the file: { "soc/pipeline": "<at least 32 random characters>" }   (openssl rand -hex 32)
   ```

2. Create the webhook (an admin key WITHOUT an `accounts` list) and send a test ping — it works before the switch:

   ```bash
   mailmanager webhooks create soc pipeline --hook-url https://hooks.example.test/mailmanager
   mailmanager webhooks test soc 1
   ```

3. `MAILMANAGER_WEBHOOKS_ENABLED=true`, redeploy. Only mail that arrives after that fires. Watch
   `mailmanager webhook-deliveries soc --status failed` and the diagnose findings `webhook_*`.

If the container reaches the receiver through a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` / `NO_PROXY`.

---

## 8. Enabling MCP

`MAILMANAGER_MCP_ENABLED=true` serves `POST /mcp` and `/.well-known/oauth-protected-resource*`. MCP accepts OAuth
access tokens only (never API keys); the caller's role is derived as for REST.

```
MAILMANAGER_MCP_ENABLED=true
# MAILMANAGER_MCP_RESOURCE_URL defaults to MAILMANAGER_PUBLIC_URL + /mcp = https://mail.example.test/mcp
# MAILMANAGER_MCP_AUDIENCE                              # see below: leave unset with one provider
MAILMANAGER_MCP_REQUIRED_SCOPE=mailmanager
# MAILMANAGER_MCP_USER_GROUP=mailmanager-read            # optional: group required for any MCP access
```

**Audience.** MCP uses the same issuer and JWKS as REST. While `MAILMANAGER_MCP_AUDIENCE` is unset, `/mcp`
accepts a token whose `aud` holds either the resource URL (`…/mcp`) or the REST audience
(`MAILMANAGER_OIDC_AUDIENCE`, default `MAILMANAGER_PUBLIC_URL`). Authentik puts the provider's client ID
(`https://mail.example.test`) in `aud`, so with the single provider of step 1 one token works on `/api` and on
`/mcp` and nothing needs setting. Set `MAILMANAGER_MCP_AUDIENCE` only to narrow `/mcp` to one audience (then only
that value is accepted). (A second provider with client ID `…/mcp` would, with per-provider issuers, have a
different `iss`, which MailManager does not accept on `/mcp`.)

Tool groups: `mail`, `rules`, `local`, `briefing` are on; `move` and `downloads` are off until
`MAILMANAGER_MCP_ENABLE_MOVE=true` / `MAILMANAGER_MCP_ENABLE_DOWNLOADS=true` (README, "MCP tool groups"). The download tools
return bytes only up to the reply budget (`MAILMANAGER_MCP_REPLY_BUDGET_BYTES`, default 25000); a bigger attachment
or message is refused with `too_large` (fetch it over REST). Every
non-read tool needs `confirm: true`; `move` tools also need role write and both write switches. Mail text reaches
the model wrapped as untrusted content.

Check:

| Request | Answer | Meaning |
|---|---|---|
| `curl -si -X POST https://mail.example.test/mcp` | 404 | MCP is off |
| | 401 with `WWW-Authenticate: Bearer resource_metadata="…"` | endpoint on, token gate answers |
| | 503 | MCP configuration incomplete: the startup line names it |
| `curl -s https://mail.example.test/.well-known/oauth-protected-resource` | JSON with `resource`, `authorization_servers` | metadata served |
| either of the above returns an Authentik login page | | the request went through a router with forward auth (step 3) |

---

## 9. Connecting LibreChat

All of 9.x is *unverified* for this project (carried over from another MCP service behind the same kind of
Authentik / LibreChat / LiteLLM setup).

### 9.1 LibreChat directly (recommended)

`librechat.yaml`, under `mcpServers`:

```yaml
  MailManager:                                   # = the segment in the redirect URI of 1.3, same capitals
    type: streamable-http
    url: "https://mail.example.test/mcp"
    startup: false                               # no connection before the user has signed in
    requiresOAuth: true
    oauth:
      authorization_url: "https://auth.example.test/application/o/authorize/"
      token_url: "https://auth.example.test/application/o/token/"
      client_id: "https://mail.example.test"
      client_secret: "${MAILMANAGER_OAUTH_CLIENT_SECRET}"
      scope: "openid email profile offline_access mailmanager"
      redirect_uri: "https://chat.example.test/api/mcp/MailManager/oauth/callback"
      token_exchange_method: default_post
```

- `authorization_url` and `token_url` are Authentik's global endpoints, not under the slug.
- `token_exchange_method: default_post` sends the client ID in the body: a URL as client ID does not survive HTTP
  Basic auth cleanly.
- `offline_access` gets a refresh token; LibreChat refreshes when MailManager answers 401.
- The LibreChat backend (not the browser) makes the MCP calls: it must reach `https://mail.example.test`.
- LibreChat reads the file at start: restart it afterwards.

### 9.2 Through LiteLLM

LiteLLM `config.yaml`:

```yaml
mcp_servers:
  mailmanager:
    url: "http://mailmanager_app:3000/mcp"   # internal name: add it to MAILMANAGER_ALLOWED_HOSTS
    transport: "http"
    auth_type: "oauth_delegate"            # pass the caller's Authorization header through
```

LibreChat then points at LiteLLM (`url: "https://litellm.example.test/mailmanager/mcp"`) with the same `oauth:` block
and `headers: { x-litellm-api-key: "${LITELLM_MCP_KEY}" }`. LiteLLM forwards the user's `Authorization` only when its
own key travels in `x-litellm-api-key`; MailManager drops that header unread. The path LiteLLM serves a server under
differs between versions (`/<server>/mcp` or `/mcp/<server>`).

### 9.3 Token refresh behind LiteLLM

With `oauth_delegate`, LiteLLM has been observed answering an upstream 401 on a tool call as HTTP 200 with an error
result, dropping `WWW-Authenticate`. LibreChat then does not refresh, and tool calls fail one access-token lifetime
(5 minutes by default) after connecting; a reconnect fixes it until the next expiry. MailManager's log shows the
token as expired for those calls. Options, in order:

1. Connect LibreChat directly (9.1): the 401 reaches LibreChat and it refreshes.
2. As a stopgap, a longer *Access token validity* on the provider (e.g. `hours=8`). Trade-off: a user removed from a
   group keeps the old role until the token expires; MailManager checks the token's `groups` claim as issued and does
   not ask Authentik about revocation.

---

## 10. Hand-over checklist

- [ ] `/healthz` 200 through Traefik; `/api/v1/status` without a token answers 401 JSON (not a login page)
- [ ] Startup line without configuration errors (`mailmanager diagnose` has no error findings)
- [ ] Each machine caller has its own API key entry, lowest role, `accounts` limited where possible
- [ ] Every account: `credential: found`, `accounts test` ok
- [ ] Writes: switched on only where needed (global + per account); one move tried by hand
- [ ] Rules: tested, watched in `dry_run`, then switched to `live` one by one
- [ ] MCP: off unless used; when on, `move` / `downloads` groups only if needed
- [ ] Webhooks: off unless used; when on, only the receiver hosts in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS`, one secret per webhook (no `"*"`), test ping ok
- [ ] Web UI: off unless used; when on, the proxy secret only in the Docker secret and the deploy shell, `MAILMANAGER_PUBLIC_URL` set, `MAILMANAGER_GROUP_READ` set

---

## 11. Enabling the web UI (optional)

The UI (docs/UI.md) is for people, so unlike the machine paths it goes through Authentik forward auth. The app
believes the forward-auth headers only together with a shared secret that Traefik adds on the UI router.

1. **Authentik**: the forward-auth (proxy) provider your outpost already uses for other apps, *unverified* for this
   project: an application for `https://mail.example.test/ui` in "Forward auth (single application)" mode, bound to
   the groups that may use MailManager. It must send `X-Authentik-Username`, `X-Authentik-Groups` and
   `X-Authentik-Uid` (Authentik's default forward-auth headers) and the Traefik middleware (`authentik-auth@swarm` in
   the stack file) must pass them on (`authResponseHeaders`).
2. **Secret**: `openssl rand -hex 32 | tr -d '\n' | docker secret create MAILMANAGER_UI_PROXY_SECRET -` and keep the
   value for step 3 (or read it back from where you generated it).
3. **Stack file**: uncomment the `mailmanager-ui` router + `mailmanager-ui-secret` middleware labels, the secret entry
   and `MAILMANAGER_UI_ENABLED: "true"`; deploy with the value in the shell:
   `MAILMANAGER_UI_PROXY_SECRET_VALUE=<value> docker stack deploy -c deploy/swarm/mailmanager.yml mailmanager`.
   `MAILMANAGER_PUBLIC_URL` must be the address the UI is opened at (the cross-site check compares the browser's
   Origin with it).
4. **Groups**: the same `MAILMANAGER_GROUP_READ|WRITE|ADMIN` as for tokens decide the role. A UI user is never
   restricted to some accounts.
5. **Check**:

```bash
curl -s https://mail.example.test/healthz | grep -o '"ui_enabled":[a-z]*'      # true
curl -si https://mail.example.test/ui/ | head -n 1        # a redirect to the Authentik login (not signed in)
mailmanager diagnose                                       # no ui_config_errors / ui_no_public_url finding
```

Then open `https://mail.example.test/ui/` in a browser. Rotation and what the UI does not do: docs/UI.md.

## 12. Enabling PGP decryption (optional)

Read docs/PGP.md first — especially "Blast radius": once on, anyone with role `read` on an account that has a key can
read that account's encrypted mail.

1. **Secrets**: export the account's private key (and its passphrase) and create `MAILMANAGER_PGP_KEYS` — JSON keyed
   by account id, values pointing at the key / passphrase secret files (docs/PGP.md "Provisioning the key").
2. **Stack file**: uncomment the PGP secret entries and set `MAILMANAGER_PGP_ENABLED: "true"`; deploy.
3. **MCP** (optional): `MAILMANAGER_MCP_ENABLE_DECRYPT: "true"` registers `get_message_decrypted` (audited); gate it
   with `MAILMANAGER_MCP_SCOPE_DECRYPT` / `MAILMANAGER_MCP_USER_GROUP_DECRYPT` if only some callers may use it.
4. **Check**:

```bash
mailmanager accounts pgp soc                              # every key usable: yes
mailmanager diagnose                                      # pgp: on; no pgp_* finding
mailmanager messages get soc <id of an encrypted message> # pgp: encrypted (mime); can decrypt: use --decrypt
```
