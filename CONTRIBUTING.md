# Contributing to MailManager

Thank you for helping. This file is the project's working rules: how the code is laid out, what must never
change by accident, and how to check a change. Read it before opening a pull request.

## Ground rules

- **docs/SCOPE.md is the contract.** A behaviour change updates SCOPE (and the user docs it touches) in the same
  commit. Where SCOPE and `src/types.ts` disagree, `src/types.ts` wins and SCOPE is fixed.
- Keep changes small and in scope; every behaviour change comes with a test.
- Security problems are not reported in issues or pull requests: see SECURITY.md.
- By contributing you agree that your contribution is licensed under the project's licence,
  AGPL-3.0-or-later (LICENSE).

## Overview

REST API (`/api/v1`) + optional MCP endpoint over several IMAP mailboxes. TypeScript ESM, Node 26 LTS (26.15.0 in `.nvmrc`/image/CI; docs/UPGRADING.md), TypeScript 6.0, Express 5,
MCP SDK v2, zod 4, jose, `node:sqlite`, imapflow, mailparser, and a small optional web UI (docs/UI.md). The contract (behaviour,
routes, env vars, defaults) is docs/SCOPE.md.

## Layout
- `src/types.ts` shared types + the closed error vocabulary (`ERROR_STATUS`, `MailError`). A load-time leaf.
- `src/env-vars.ts` THE env table; `src/groups.ts` THE MCP tool-group table. README and `.env.example` blocks are
  generated from both: `npm run gen:env` (`scripts/gen-env.ts`; `--check` fails on drift).
- `src/config.ts` (`readConfig`), `src/secrets.ts`, `src/auth/` (JWT check, API keys, principal, rate limit),
  `src/store/` (accounts, audit), `src/api/` (REST routes, `http.ts` helpers), `src/app.ts`, `src/index.ts`.
- `src/mail/service.ts` is THE only door to a mailbox (access, write gates, per-account serialisation, ids, parsing,
  audit). `imapflow` / `mailparser` are imported only under `src/mail/` (and `tests/integration/`, the raw checker). Message ids: `src/mail/message-id.ts`.
  `src/mail/pgp/` PGP decryption (SCOPE §17, docs/PGP.md): `lib.ts` is the ONLY loader of `openpgp` (dynamic import,
  reached only while `MAILMANAGER_PGP_ENABLED` is on); `packets.ts` + `detect.ts` detect without the library;
  `keys.ts`, `decrypt.ts`, `index.ts`. Key config: `src/pgp-config.ts`. Source rules: `tests/pgp/source-scan.test.ts`.
- `src/rules/` (schema = the one validator, matcher, store, engine, routes). `src/mcp/` + `src/tools/` (MCP);
  `docs/topics/` documentation tool topics (shipped in the image). `src/ui/` the web UI (SCOPE §16, docs/UI.md):
  `routes.ts` (registerUi, static allow list `UI_ASSETS`, CSRF gate), `gate.ts` (forward-auth identity behind the
  proxy secret), `public/` (plain ES modules + one CSS file, copied to dist by `scripts/copy-ui-assets.mjs`).
  `src/webhooks/` (SCOPE §18, docs/WEBHOOKS.md): `url.ts` (allow list, URL rules, masking), `secrets.ts`, `state.ts`,
  `store.ts` (webhooks + cursors + the `webhook_deliveries` outbox), `watcher.ts` (arrival detection), `sender.ts`
  (signed POST, retries), `routes.ts`, `index.ts` (runtime). `src/diagnose/`, `src/cli/` (docs/DIAGNOSE.md,
  docs/CLI.md). Storage is four SQLite files (SCOPE §9: `config.db`, `history.db`, `audit.db`, `diag.db`), each with
  its own numbered migrations in `DB_SCHEMAS` (`src/db.ts`): after a release never edit one, add a new one. Tables
  written in one transaction or read together in a decision live in ONE file (no atomic commit across files). The
  single-file layout of earlier releases is frozen in `src/storage/legacy.ts` (never edit it) and split at boot by
  `src/storage/split.ts`. The files are small, hard-bounded logs: **no table without a row cap; never store mail
  content.** A new table is listed in `CONFIG_BOUNDED_TABLES` or pruned through `pruneOld` + `PRUNED_TABLES`
  (age + row cap) — `tests/db-size.test.ts` fails otherwise; stored text is clipped (byte bound per row).
  **An idempotency or cursor marker never lives in a pruned table; request volume never decides how long audit
  evidence survives** (rule_applied, not rule_runs; audit fold + floor + hard ceiling + the `audit` log channel as
  the record — SCOPE §7/§9/§10). A new audit action goes into `AUDIT_ACTIONS` (src/store/audit.ts) with
  `{ changes }`; foldability is derived from it (tests/store/audit-actions.test.ts scans src/). A new reader of a PRUNED_TABLES table fails the guard in `tests/db-size.test.ts` unless it is a
  listing / reporting / prune function on its exact-match allow list, or a `webhook_deliveries` read whose statement
  selects open rows only (`${WEBHOOK_OPEN_SQL}` / `status = 'pending'|'held'`): the prune removes terminal rows only
  (`PRUNE_SCOPE`), open rows are bounded per webhook by `MAILMANAGER_WEBHOOK_MAX_BACKLOG`.
- Ship: `Dockerfile`, `docker-compose.example.yml`, `deploy/swarm/` (stack + runbook), `.github/workflows/ci.yml`.

## Rules
- No real hostnames, IPs, keys, company names: `mail.example.test`, `auth.example.test`, `imap.example.test`.
- Never log tokens, API keys, passwords, subjects, addresses, bodies, file names or mailbox folder names. Log
  account ids, counts, UIDs, codes, durations. `MailError` messages are fixed text, never input or server replies.
  A caller is named in a log line only through `callerLogId(principal)` (`sub` / `key:<name>`), never by name /
  email; an unverified token's claims are never logged.
- Safe defaults stay off: writes, account `allow_writes`, rules engine, rule `mode` `dry_run`, MCP, MCP groups
  `move` / `downloads` / `decrypt`, PGP decryption (`MAILMANAGER_PGP_ENABLED`), webhooks (`MAILMANAGER_WEBHOOKS_ENABLED`, empty allow list). A write needs both switches AND role `write`. No delete, no send (SCOPE §12); the subject prefix (SCOPE §4) is the one write that expunges, and only the original of the copy it stored — by UID, never a plain EXPUNGE.
- PGP: off by default; private keys only from `MAILMANAGER_PGP_KEYS` (keyed by account id, a key never tried for
  another account), never in the API / DB / UI / a log; never commit a private key, not even a test one (tests
  generate keys at run time; the source scan fails on an armored private key block). Never log key material,
  passphrases, plaintext, key ids, fingerprints or the library's error text; diagnose shows counts and reason codes
  only. **Never present content that did not come out of decryption as decrypted** — no splicing of plaintext into
  cleartext; decrypt replies carry `pgp.coverage`, `blocks`, `cleartext_outside`, per-attachment `decrypted`, and every
  surface (CLI, UI, MCP) shows the unencrypted part apart and labelled. Signatures are never verified: never say
  "verified". Every decryption goes through MailService (audited `message.decrypt`, plaintext cap enforced while
  decompressing).
- Passwords only from `MAILMANAGER_IMAP_CREDENTIALS`, looked up by the account's stored user@host(:port); never
  accepted, stored or returned by the API.
- Listing is keyset (`before_uid`, `before_id`), never OFFSET. Bounds are enforced, over = `too_large`, never cut.
- Rules match envelope + headers + size + structure only; no regular expressions.
- New env var → `src/env-vars.ts`; new group → `src/groups.ts`; then `npm run gen:env`. An unknown
  `MAILMANAGER_*` variable is a configuration error (503), by design.
- Tests are in process on the fake mailboxes (`createFakeMail`, `tests/helpers/fake-mail.ts`) through ONE harness,
  `startHarness` (`tests/helpers/app.ts`; MCP: `tests/helpers/mcp.ts`); no network. The CLI is tested end to end
  against it (`tests/cli/e2e.test.ts`: every command). Account allow lists: `tests/api/account-scope.test.ts`.
- An account allow list (`Principal.accounts`) is enforced by MailService for mail and by `assertAccountAccess` /
  `requireUnrestrictedAdmin` on the account routes (SCOPE §2); a new route or tool taking an account must too.
- The CLI reads the server's reply shapes exactly; a route's reply change updates `src/cli/commands.ts`.
- Web UI: `createApiRouter(deps, { authenticate })` is mounted twice (`/api/v1` bearer, `/ui/api/v1` forward auth) —
  never duplicate route code for the UI. `stripIdentityHeaders` skips `/ui/*` only; the UI gate reads the headers
  behind `X-MailManager-Proxy-Secret`, then removes them. UI scripts put mail content into text nodes only:
  `tests/ui/static.test.ts` fails on `innerHTML` & co; a new file in `src/ui/public` goes into `UI_ASSETS`. Local
  viewing: `scripts/ui-dev-proxy.ts` (there is no dev switch). Harness: `startHarness({ ui: true })` + `uiHeaders(role)`.
- Webhooks: outbound HTTP only to hosts in `MAILMANAGER_WEBHOOK_ALLOWED_HOSTS` (env-only, exact match), never a
  redirect; signing secrets only from `MAILMANAGER_WEBHOOK_SECRETS`, never in the API / DB / logs. The whole URL after
  the origin is secret: never logged, never in diagnose, masked (`<origin>/…`) for all but an unrestricted admin.
  Every webhook change except `enabled: false` needs an unrestricted admin. Payloads never carry a body or an
  attachment. Log account id, webhook id, delivery id, UIDs, attempt, status code, error code, ms — nothing else.
  Tests: a loopback receiver (`tests/helpers/webhook-receiver.ts`), `tests/webhooks/`.
- Real-server behaviour: `npm run test:integration` on a local Dovecot (docs/TESTING.md; CI job `integration`),
  every test checks server state through a second raw connection; plus `npm run live-check` by hand
  (docs/LIVE-CHECK.md). A bug found there gets a unit test on the fake / stub too; keep the fake equal to Dovecot.
- Licence: AGPL-3.0-or-later. `/healthz`, `GET /api/v1/status` and the web UI footer carry `source` (where users
  of a running instance get its source code, `MAILMANAGER_SOURCE_URL`, AGPL section 13); keep it. No per-file
  licence headers. `tests/public-tree.test.ts` keeps the tree free of local paths and private names.
- Docs: placeholders only; Authentik / LibreChat / LiteLLM steps not checked on this project are marked *unverified*.

## Checks before a pull request

```bash
npm ci
npm run verify          # typecheck + lint + unit tests + the third-party licence check
npm run build
npm run gen:env -- --check     # or: npx tsx scripts/gen-env.ts --check
```

- Integration suite on a throwaway Dovecot container (docs/TESTING.md):
  `f=$(scripts/it-up.sh) && env $(cat "$f") npm run test:integration; scripts/it-down.sh` (never export
  `NODE_EXTRA_CA_CERTS` in your shell).
- A new or updated production dependency: `npm run third-party` regenerates docs/THIRD-PARTY.md; its licence must be
  compatible with AGPL-3.0-or-later (the check names the package otherwise).
- `npm run cli -- <cmd>` runs the CLI from source; `docker build -t mailmanager .` builds the image (then
  `docker exec <c> mailmanager status` with `MAILMANAGER_TOKEN`).
- Commit only the files you mean to change (no blanket `git add -A`).
