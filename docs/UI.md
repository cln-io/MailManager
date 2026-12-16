# The web UI

A small browser UI for people who look after the shared mailboxes: account state and connection tests, reading
mail, moving and flagging it (when writes are on), rules, rule runs, the audit log and the diagnose report. It is a
second door to the **same** REST API — every page calls the `/api/v1` handlers, with the same roles, write switches
and audit — so it can do nothing the API cannot. Contract: docs/SCOPE.md §16.

Off by default. `MAILMANAGER_UI_ENABLED=false` → every `/ui` path answers 404 and nothing is mounted.

## What it is

| Path | What |
|---|---|
| `GET /ui/` | the one HTML page (hash routes: `#/accounts`, `#/mail/<account>?folder=…`, `#/mail/<account>/<mid>`, `#/rules/<account>`, `#/runs/<account>`, `#/webhooks/<account>`, `#/audit`, `#/diagnose`; a pasted link opens the same view) |
| `GET /ui/assets/<file>` | the scripts, the stylesheet and the icons (favicons, header mark; built by `npm run logo`), from a fixed list (`UI_ASSETS`, `src/ui/routes.ts`) |
| `GET /ui/me` | the signed-in user's own name and role (the header line) |
| `ALL /ui/api/v1/*` | the `/api/v1` router mounted a second time with the forward-auth authenticator (docs/API.md "The /ui/api mirror") |

Plain ES modules and one CSS file in `src/ui/public` (the build copies them to `dist/ui/public`), no framework, no
build step, no CDN, no external font. Light and dark follow the browser (`prefers-color-scheme`).

## How identity works

The UI is reached through Traefik **with** the Authentik forward-auth middleware. Authentik signs the person in and
adds three headers to every request: `X-Authentik-Username`, `X-Authentik-Groups` (group names joined with `|`) and
`X-Authentik-Uid`. The app turns them into a caller (`Principal`):

- kind `user`, name = the username (stored in audit rows as `actor`, like a token's `preferred_username`);
- sub = `ui:<uid>` — the identity of rate limits, audit `actor_sub` and **every log line** (a user name is never
  logged; without a usable uid the sub is `ui:user-<16 hex of SHA-256(username)>`);
- role from the groups, exactly as for access tokens: `MAILMANAGER_GROUP_ADMIN` > `MAILMANAGER_GROUP_WRITE` >
  `MAILMANAGER_GROUP_READ`; a user in none of the configured groups gets 403 (unset `MAILMANAGER_GROUP_READ` = every
  signed-in user may read — set it);
- **no account restriction**: account allow lists exist only for API keys. A UI user with role admin is an
  unrestricted admin (accounts, rules, audit, diagnose).

Bearer tokens are not accepted on `/ui/api` (the header is removed and never read), and the forward-auth headers
still grant nothing on `/api` and `/mcp`: there they are stripped before anything reads them.

## Why the proxy secret exists

The X-Authentik-* headers are just text: anyone who can reach the container without going through Traefik + Authentik
(another router on the same host name, a container on the overlay network, a published port) could send
`X-Authentik-Groups: mailmanager-admin`. So the app believes those headers **only** when the request also carries
`X-MailManager-Proxy-Secret` with the value of `MAILMANAGER_UI_PROXY_SECRET`:

- Traefik adds that header with a `customrequestheaders` middleware on the UI router only (after Authentik), and
  blanks it on every other router (`deploy/swarm/mailmanager.yml`);
- the app compares SHA-256 digests in constant time, then removes the secret, the identity headers and any
  `Authorization` header from the request, so nothing behind the gate sees them;
- every `/ui` path needs it, the page and the assets included (401 "did not come through the sign-in proxy"
  otherwise);
- the secret is a secret variable (a value starting with `/` is a file; unset = `/run/secrets/MAILMANAGER_UI_PROXY_SECRET`),
  at least 32 characters, never logged, never in a reply (only its digest is kept in memory). UI enabled without it:
  `/ui` answers 503 and the diagnose report shows `ui_config_errors`; `/api` and `/mcp` keep working.

Generate one with `openssl rand -hex 32`.

### Rotating the secret

The value lives in two places: the Docker secret the app reads, and the Traefik label (filled from the deploy shell's
`MAILMANAGER_UI_PROXY_SECRET_VALUE`). Both change in one deploy:

```bash
NEW=$(openssl rand -hex 32)
printf '%s' "$NEW" | docker secret create MAILMANAGER_UI_PROXY_SECRET_2 -
# stack file: the app's secret entry gets `source: MAILMANAGER_UI_PROXY_SECRET_2` (target unchanged)
MAILMANAGER_UI_PROXY_SECRET_VALUE="$NEW" docker stack deploy -c deploy/swarm/mailmanager.yml mailmanager
docker secret rm MAILMANAGER_UI_PROXY_SECRET   # once the new task runs
```

Between Traefik picking up the new label and the new task starting, UI requests answer 401 and the page says
"Session expired — reload"; `/api` and `/mcp` are not affected. Rotate when someone who could read the service's
labels or secrets leaves, or when the value may have been seen.

## Cross-site requests and browser hardening

- Every `/ui/api` request other than GET / HEAD needs `X-Requested-With: mailmanager-ui` AND an `Origin` (absent: a
  `Referer`) whose origin equals `MAILMANAGER_PUBLIC_URL`; anything else is 403 `forbidden`. Without
  `MAILMANAGER_PUBLIC_URL` every change is refused (startup warning, diagnose finding `ui_no_public_url`): set it to
  the address the UI is opened at.
- Every `/ui` response: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src
  'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`; `Cache-Control: no-store` on the page and the
  API replies.
- An expired Authentik session shows up as a redirect or a 401 / 403 from the proxy; the page then says "Session
  expired — reload".

## Mail content is attacker-controlled

Subjects, names, addresses, bodies and file names come from whoever sent the mail. The UI puts them into text nodes
only (`textContent`): it never uses `innerHTML`, never renders an HTML body (the text body is shown in a `<pre>`;
"HTML source" shows the HTML part as text), never turns a URL into a link and never loads a remote image.
Attachments and the raw message are downloaded through the existing routes, which always answer
`Content-Disposition: attachment` with `application/octet-stream` / `message/rfc822` and `nosniff`.
`tests/ui/static.test.ts` fails the build on `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`,
`eval(` or `new Function` in `src/ui/public/*.js`.

## PGP-encrypted mail (docs/PGP.md)

An encrypted message shows an "Encrypted (PGP)" badge. A "Decrypt" button appears only when this account has a
matching key (`pgp.can_decrypt`); it reloads the view with `decrypt=true` (audited, `Cache-Control: no-store`; nothing
is kept in browser storage). Decrypted content sits in a green box labelled "Decrypted … — signature not verified";
text that was NOT encrypted (around an inline block) sits in a separate dashed box labelled "NOT ENCRYPTED — anyone
could have written it"; the unencrypted HTML part is not shown. A partially encrypted message never gets a bare
"Decrypted" badge. Signatures are never verified. `tests/ui/pgp.test.ts` holds these rules.

## Changes from the UI

Move to folder, mark seen / unseen and flag / unflag appear only when the user has role write AND
`MAILMANAGER_WRITES_ENABLED` is true AND the account has `allow_writes` (otherwise one line says which is missing).
Each asks for confirmation in an in-page dialog and sends `expect_message_id`, so a message that changed in the
meantime is not touched (409 `message_changed`). Accounts (create / edit, never a password — the form shows the
`MAILMANAGER_IMAP_CREDENTIALS` key the operator must add and whether it is found) and rules (a JSON textarea; the
server's validation message is shown) need role admin. Webhooks (`#/webhooks/<account>`, docs/WEBHOOKS.md): any
role sees the list with its state badge, the last delivery result and the delivery outbox; the URL is shown as the
server returns it (`<origin>/…` unless the user is an unrestricted admin — UI admins have no account restriction, so
they see it whole). Create / edit (name, folder picker, URL, payload), Send test, Delete and Retry need an admin;
Turn off is shown to every admin. Every change is audited like the same REST call, with `actor_sub` = the UI sub.

## What it deliberately does not do

- render HTML mail, show remote images, or make links clickable;
- delete accounts, create folders, copy messages, bulk actions, a visual rule builder;
- its own login, sessions or sign-out (Authentik owns them; sign out through the Authentik outpost);
- account allow lists for UI users (a UI admin is unrestricted);
- any switch that trusts the headers without the secret — not even for development.

## Local viewing

There is no dev switch. `scripts/ui-dev-proxy.ts` plays Traefik + Authentik on your machine: it listens on
127.0.0.1, removes identity headers the browser sent, adds the proxy secret and a fake user, and forwards to a
MailManager on loopback.

```bash
export MAILMANAGER_UI_PROXY_SECRET=$(openssl rand -hex 32)
# terminal 1: the server, with its public URL = the dev proxy's address (the cross-site check compares Origins)
MAILMANAGER_UI_ENABLED=true MAILMANAGER_PUBLIC_URL=http://127.0.0.1:3001 MAILMANAGER_DB_PATH=/tmp/mm-dev.db \
  MAILMANAGER_GROUP_READ=mm-read MAILMANAGER_GROUP_WRITE=mm-write MAILMANAGER_GROUP_ADMIN=mm-admin \
  MAILMANAGER_API_KEYS='[{"name":"dev","key":"mm_dev_0123456789abcdefghijklmnopqrstuv","role":"admin"}]' \
  npm run dev
# terminal 2: the proxy (defaults: --target http://127.0.0.1:3000 --port 3001 --user dev-admin --groups mm-admin)
npx tsx scripts/ui-dev-proxy.ts --groups mm-write
# browser: http://127.0.0.1:3001/ui/
```

Or with curl, sending the headers yourself:

```bash
curl -s -H "X-MailManager-Proxy-Secret: $MAILMANAGER_UI_PROXY_SECRET" -H 'X-Authentik-Username: dev-admin' \
  -H 'X-Authentik-Uid: dev-admin-1' -H 'X-Authentik-Groups: mm-admin' http://127.0.0.1:3000/ui/api/v1/status
```
