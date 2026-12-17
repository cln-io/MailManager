# Upgrading

Two kinds of upgrade: [the stored data](#storage-one-file--four) when a release changes how it is stored, and
[the toolchain](#toolchain-node-npm-packages-actions-base-image) (Node, npm packages, actions, base image).

## Storage: one file → four

Earlier releases kept everything in ONE SQLite file, `MAILMANAGER_DB_PATH` (default `/data/mailmanager.db`). This
release keeps four files in the same directory (docs/SCOPE.md §9 says what is in each and why):

| File | Holds |
|------|-------|
| `config.db` | accounts, rules, webhooks and their work state (cursors, progress markers, the webhook outbox) — back this up |
| `history.db` | what rules did (`rule_runs`) |
| `audit.db` | the audit table |
| `diag.db` | log history, error log, IMAP traces, process runs — disposable |

**Nothing to do.** At the first start the old file is copied into the four files and kept. Needs: the data volume
writable by the container user (it already is — the old file is there) and about twice the old file's size free.
`MAILMANAGER_DB_PATH` keeps its meaning (the old file, and its directory is where the new files go); set
`MAILMANAGER_CONFIG_DB_PATH` / `_HISTORY_` / `_AUDIT_` / `_DIAG_DB_PATH` only to put a file elsewhere.

What the first start logs (channel `db`):
```
legacy database split into config.db, history.db, audit.db and diag.db   {from_schema, rows:{accounts:…,audit:…}, ms, kept_as}
database opened {db:"config", file:"config.db", schema:1, state:"migrated"}   (one line per file)
legacy database kept: delete it when satisfied with the upgrade   {file:"mailmanager.db.migrated-YYYYMMDD", bytes}
```
How long: one pass over the rows plus a checksum pass on each side. Measured on an SSD: 0.1 s with 5 000 audit and
5 000 rule-run rows (the default caps), 0.55 s with `audit` at its 50 000-row hard ceiling; slow or network disks
take longer.
`/healthz` answers only once storage is ready.

How it is made safe:
- the old file is opened read-only after its WAL is checkpointed (its rows do not change; an older schema is
  brought up to date on a temporary copy, never in place);
- each table is copied in one transaction together with a marker (row count + checksum); a kill or crash at any
  point resumes at the next start without copying anything twice;
- everything is counted and checksummed again before the split is recorded as complete, and only then is the old
  file renamed to `mailmanager.db.migrated-<YYYYMMDD>` (with its `-wal` / `-shm`, if any). It is never deleted.

If it fails, nothing is renamed or changed: the service starts in the `config error` state (`/api` answers 503 with
`not_configured`, `/healthz` still answers), on empty in-memory databases, and the startup line and
`GET /api/v1/diagnose` (finding `storage_split_failed`) name the code:

| Code | Meaning | Do |
|------|---------|----|
| `no_space` | less than 2 × the old file + 16 MiB free | free space on the data volume, restart |
| `path_conflict` | a `*_DB_PATH` names the old file or another file twice | give every file its own path |
| `not_legacy` / `legacy_unreadable` | `MAILMANAGER_DB_PATH` is not a MailManager database / cannot be read | check the volume and the path |
| `legacy_too_new` | the old file has a newer schema than this build | run the newer build |
| `copy_failed` / `verify_failed` | a copy did not complete / does not match | restart (it resumes); if it repeats, keep the files and report it |
| `both_layouts` | the old file AND new files holding data | move one layout aside (see below) |
| `legacy_changed` | the old file was put back after the split and differs from what was copied | move one layout aside (see below) |
| `open_failed` | a new file cannot be created or opened | check permissions of the data directory |

Once satisfied, delete `mailmanager.db.migrated-<date>` from the volume: `GET /api/v1/diagnose` reports it
(`storage_legacy_kept`, with its size) until you do.

**There is no automatic downgrade.** To go back to an earlier release:
1. stop the service;
2. move `config.db`, `history.db`, `audit.db`, `diag.db` (and their `-wal` / `-shm`) aside;
3. rename `mailmanager.db.migrated-<date>` back to `mailmanager.db`;
4. start the earlier release.
Changes made since the upgrade (accounts, rules, webhooks, cursors) are not in the old file. Starting this release
again later with both the old file and the moved-aside files back in place is refused (`both_layouts`): keep one
layout. With only the old file back it is split again.

**Going back one release within the four-file layout.** Schema steps only go forward, and a build refuses to open a
file whose schema is newer than its own (the API is not served and nothing on disk changes; `mailmanager doctor`
reports it as `db_newer`). So a downgrade is a RESTORE, by design: copy the data files before an upgrade (stopped: the four `.db`
files; running: the backup route below for `config.db`), and to go back stop the service, put that copy in place,
remove the `-wal` / `-shm` files and start the earlier release. `history.db`, `audit.db` and `diag.db` may instead
be moved aside (they are recreated empty; the audit trail of that period then lives only in the `audit` log
channel). An updater that copies the data files before pulling a new image and restores them on rollback is the
intended handling.

**Backup and restore.** While running: `POST /api/v1/diagnose/storage/config/backup` writes a consistent copy
`config.backup-<UTC>.db` next to the file (`VACUUM INTO`; at most five kept, then 409 — delete old ones). Offline
(service stopped): copy `config.db` (no `-wal` remains after a clean stop). To restore: stop, put the copy in place
as `config.db`, remove its `-wal` / `-shm`, start. `history.db`, `audit.db` and `diag.db` may be left out of a backup
or deleted while stopped; they are recreated empty.

**diag.db schema 2 (the error log).** The first start of a release with diag.db schema 2 drops and recreates the
two error-log tables (`error_groups`, `error_samples`): from schema 2 on, one error group belongs to exactly one
account (or to none: an instance-level error), so groups of schema 1 that may mix accounts are not carried over.
The error log starts empty; the log history, restart markers and traces in diag.db are kept. diag.db holds no state
any decision depends on, so nothing else changes.

**If the upgraded service does not start.** Run the offline check against the data volume (read-only; it never
migrates or writes, and it works next to a running or crash-looping container):
`docker run --rm -v <data volume>:/data:ro --env-file <the service's env> <image> mailmanager doctor --data-dir /data`.
It names a file it cannot open, a schema newer than the image (`db_newer`: run the newer release or restore the
backup), an unfinished split, configuration and secret-file problems, and how the last runs ended. `--bundle -o
bundle.json` writes a paste-safe file for a ticket (docs/DIAGNOSE.md).

**Per-install token key.** The first start of this release writes one row `diag_token_key` into the `settings` table
of config.db: the key of the diagnose tokens (`host-…`, `acct-…`). It never leaves the server (the bundle scrub
removes it); deleting the row only makes later tokens differ from earlier ones.

# Toolchain: Node, npm packages, actions, base image

State on 2026-12-16: Node **26.15.0** (the 26 line is the current LTS, "Lithium"; Node 27 exists only as an alpha),
every npm package on its latest release except the ones under [Held back](#held-back), `npm audit` 0
vulnerabilities, `npm audit signatures` clean.

## How versions are pinned

| What | Where | Pinned how |
|------|-------|------------|
| Node (local) | `.nvmrc` | one exact release, e.g. `26.15.0` (`nvm use`, `fnm use`) |
| Node (floor) | `package.json` `engines.node` | `>=<major>.0.0`; `.npmrc` `engine-strict=true` makes `npm ci` refuse an older Node. The floor stays at the major so a developer one patch behind can still install |
| Node (image) | `Dockerfile`, both `FROM` lines | `node:<x.y.z>-alpine@sha256:<digest of the multi-arch index>` — tag for humans, digest is what is pulled |
| Node (CI) | `.github/workflows/ci.yml` `setup-node` | `node-version-file: .nvmrc` |
| TypeScript output | `tsconfig.json` `target` / `lib` | the newest ES level both TypeScript and the Node line support (today `ES2025`) |
| npm packages | `package.json` + `package-lock.json` | `^` ranges, exact versions in the lockfile; CI installs with `npm ci` |
| Transitive fixes | `package.json` `overrides` | `^x.y.z` floors only, never an exact version; remove one when `npm audit` stays at 0 without it |
| Actions | every `uses:` | a 40-hex commit SHA plus a `# vX.Y.Z` comment |

`tests/toolchain.test.ts` fails when these drift: the Node major in `engines`, `.nvmrc`, every Dockerfile `FROM` and
every `setup-node` step must agree (`FROM` must equal `.nvmrc` exactly and carry a digest), and every `uses:` in
`.github/workflows/` — commented-out steps included — must be a commit SHA with a version comment.

Supply chain settings that stay: `.npmrc` `ignore-scripts=true` (no install scripts run, locally or in the image) and
`engine-strict=true`; CI runs `npm audit signatures` and `npm audit --audit-level=high` after `npm ci`.

## Dependabot and the cooldown

`.github/dependabot.yml` watches three ecosystems weekly: `npm`, `github-actions` and `docker` (the Dockerfile base).
Each has a **7-day cooldown**: a new release is proposed only once it has been public for a week, the usual window
in which a hijacked publish is found and pulled. Minor and patch updates arrive as one grouped PR per ecosystem;
each major is its own PR. Major updates of `typescript` are ignored while it is held back (below).

CI does not run on pull requests (it runs on `main` pushes and manual dispatch only), so a Dependabot PR is checked
locally — `npm ci && npm run verify && npm run build && npx tsx scripts/gen-env.ts --check` on its branch — or by
`gh workflow run ci.yml --ref <branch>`, before it is merged.

A Dependabot `docker` PR changes the Dockerfile only; `tests/toolchain.test.ts` then fails until `.nvmrc` names the
same release. Update `.nvmrc` on that branch (and `engines` / `@types/node` on a new major) before merging.

## Checklist for the next Node bump

1. Find the release: `curl -s https://nodejs.org/dist/index.json` (first entry per major; `lts` is the codename or
   `false`). Prefer the newest **released** line (not an alpha/rc) that the toolchain below accepts.
2. Get the image digest of the multi-arch index (no docker needed):
   ```bash
   TOK=$(curl -s "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" | jq -r .token)
   curl -sI -H "Authorization: Bearer $TOK" \
     -H 'Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json' \
     https://registry-1.docker.io/v2/library/node/manifests/<x.y.z>-alpine | grep -i docker-content-digest
   ```
3. Edit, in one commit: `.nvmrc`; both `FROM` lines in `Dockerfile`; on a new major also `package.json`
   `engines.node` and `@types/node` (`npm install -D @types/node@<major>`); `tsconfig.json` `target`/`lib` if a newer
   ES level is supported by both TypeScript and the new V8; the stack lines in `README.md`, `CONTRIBUTING.md`,
   `docs/SCOPE.md` and the state line at the top of this file.
4. Check the toolchain on the new Node: `npm ci`, `npm run verify` (Jest runs native ESM through
   `--experimental-vm-modules`; `node:sqlite` must load without a flag), `npm run build`,
   `npx tsx scripts/gen-env.ts --check`, `npm run cli -- --help` (tsx). imapflow and the MCP SDK are exercised by the
   test suite.
5. Push; CI builds the image on the new base. If the newest line breaks something, stay one line behind and add a
   row to the table below with the failing command and its error line.

## Held back

| Package | Held at | Latest | Why | Lifted when |
|---------|---------|--------|-----|-------------|
| `typescript` | `~6.0.3` | 7.0.2 | `typescript-eslint` 8.76.0 (latest, canary too) declares peer `typescript >=4.8.4 <6.1.0`, and `ts-jest` 29.4.15 (latest) declares `typescript >=4.3 <7`; npm refuses the install (ERESOLVE) and typescript-eslint reports "does not support TS 7.0". TypeScript 7 (tsgo) also has no classic compiler API for ts-jest to call. | typescript-eslint ships a release accepting TS 7 (tracking: typescript-eslint/typescript-eslint#10940 and the native-backend issues) **and** ts-jest does (kulshekhar/ts-jest#5366). Then remove the `ignore` entry in `.github/dependabot.yml`. |
| Node 27 | 26.15.0 | 27.0.0-alpha | 27 is an alpha, not a release | Node 27.0.0 is released and the checklist above passes |
