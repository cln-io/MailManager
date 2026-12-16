# Upgrading: Node, npm packages, actions, base image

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
