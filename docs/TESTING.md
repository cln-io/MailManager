# Testing

MailManager has three test layers. Each proves something the others do not; none proves everything.

| Layer | Command | Runs against | Where |
|---|---|---|---|
| 1. Unit | `npm test` | the in-memory fake mailboxes + a stub of the imapflow client | every push (CI `check`) |
| 2. Integration | `npm run test:integration` (with the env file, below) | a real Dovecot 2.4 in one local container | every push to main (CI `integration`), and locally on demand |
| 3. Live check | `npm run live-check` | a real mailbox you choose (read-only) | by hand (docs/LIVE-CHECK.md) |

## 1. Unit tests (`npm test`)

In process, no network: the REST app, MCP, CLI and rule engine run through ONE harness, `startHarness`
(`tests/helpers/app.ts`), on `createFakeMail` (`tests/helpers/fake-mail.ts`). The IMAP backend
(`src/mail/imap/`) is tested on a stub of the imapflow client (`tests/mail/imap-backend.test.ts`).

**Does not prove**: that imapflow, TLS, and a real server behave like the fake and the stub. The fake's semantics are
kept equal to what the integration suite observes on Dovecot (a bug found there gets a unit test on the fake or the
stub as well), but a fake can only copy behaviour someone has seen.

## 2. Integration tests on Dovecot (`npm run test:integration`)

The real stack — `MailService`, the imapflow backend, the rule engine, the REST app (the same harness with the real
backend factory) and the CLI — against a real Dovecot. Every test checks the server's state through a SECOND, raw
IMAP connection (`tests/integration/helpers/raw.ts`), not through the code under test. Seeding APPENDs messages over
IMAP (`helpers/mail.ts`): plain, multipart with attachments, non-ASCII, near and over the byte cap.

### Running it locally

Docker must already be running (the script never starts it).

```sh
f=$(scripts/it-up.sh) && env $(cat "$f") npm run test:integration; scripts/it-down.sh
```

- `scripts/it-up.sh` starts ONE container, `mailmanager-it-dovecot` (image pinned by digest), and prints the path
  of an env file as its only output line. Keep the container up between runs: `env $(cat "$f") npm run
  test:integration -- tests/integration/read.itest.ts` runs one suite.
- `scripts/it-down.sh` removes the container and the temporary directory.
- Without the `MM_IT_*` variables every suite is skipped with one line; `npm test` never picks these files up
  (they are `*.itest.ts`, matched only by `jest.integration.config.js`: in band, 120 s per test).
- Host ports 39993 (IMAPS), 39143 (STARTTLS), 39994 (poor profile), 39995 (untrusted cert); `MM_IT_PORT_BASE`
  moves them.

### What is in the container

`tests/integration/dovecot/`: three throwaway users (`alice@`, `bob@`, `carol@it.example.test`; the passwords in
`users` are committed on purpose and protect nothing), a tmpfs maildir, "." as the separator, the special-use
folders. Three Dovecot instances:

| Profile | Config | For |
|---|---|---|
| main | `dovecot.conf` | IMAPS + STARTTLS, MOVE + UIDPLUS |
| poor | `poor.conf` | the same users without MOVE and UIDPLUS (moves must be refused cleanly) |
| untrusted | `untrusted.conf` | a certificate from an unrelated CA (must fail at stage `tls`) |

### TLS and the throwaway CA

`tls_verify` stays **true** in every test. The tests trust the throwaway CA through `NODE_EXTRA_CA_CERTS`, so the
CA is handled so that nothing outside the test process can use it:

- The CA and server certificates are made INSIDE the container at start (`gen-certs.sh`), in its tmpfs, under
  `umask 077`. The CA private keys exist only in shell variables of that script, handed to openssl on a file
  descriptor; they are never written to disk, so no key exists after the certificates are signed. The server keys
  are mode 0600, owned by the container's user, and never leave the container.
- Only the CA **certificate** is read out, into a fresh `mktemp -d` directory (mode 0700). `MM_IT_DIR` may name the
  directory instead; it is refused unless it does not exist, or is an empty directory (not a symlink) owned by you.
- The trust is scoped to ONE process: `it-up.sh` writes `it.env` (the `MM_IT_*` variables and
  `NODE_EXTRA_CA_CERTS`) and you pass it with `env $(cat "$f") …`. **Never `export NODE_EXTRA_CA_CERTS` in your
  shell.** The suite refuses to run when `NODE_EXTRA_CA_CERTS` is not the CA file it was given.
- CI puts only the env file's PATH into the job environment; the variables are applied on the test step alone.
- `it-down.sh` removes the container, the CA certificate, the env file and the directory.

### Privacy

Every log line of the whole run is captured at debug level and scanned in `globalTeardown` for the seeded subjects,
folder names, addresses, attachment names, users, passwords and host (`tests/integration/privacy-terms.json` + the
environment). A hit fails the run, printing only the term's index and the log channel. `privacy.itest.ts` adds a
counted check with planted canaries over a mixed workload of successes and failures.

### Areas

| Suite | What it covers |
|---|---|
| `connect` | staged account test: implicit TLS, STARTTLS, wrong password, unknown CA, refused port, missing credential |
| `folders` | folder list + counts, special-use, nested paths, create (incl. non-ASCII), counts of an open folder |
| `list-search` | newest-first listing, keyset paging, every filter incl. non-ASCII, a 3000-message folder (timed) |
| `pull-flow` | the pull flow over HTTP: `folder-status` = server STATUS, `after_uid` oldest-first paging, mail appended later picked up from the cursor, raw bytes, move with `expect_message_id`, `folder_not_found` on both routes |
| `read` | parsed text, html + headers, attachments + sha256, raw bytes, text clip, no `\Seen` set, byte cap |
| `writes` | move / copy / flags, subject prefix (bytes, flags, arrival time, a foreign `\Deleted` message survives, half-done change finished, refused without UIDPLUS), `expect_message_id`, stale ids, concurrent deletes, writes off, the poor profile |
| `lifecycle` | idle close, reuse, server kick before a read / write, stalled write not retried, accounts isolated, serialisation |
| `rules` | engine end to end: live move, consecutive polls, dry run, header conditions, writes off, cursor restart, recreated folder, partial apply resumes after the last completed action (one copy) |
| `rest-cli` | an HTTP walk and a CLI walk: test → folders → list → get → move |
| `privacy` | no seeded data in log lines |

The large-folder test seeds 3000 messages by APPEND (about 12–30 s) and prints its timings: the first page of 200,
a narrow search and the full keyset walk each take well under a second on a laptop and on a CI runner.

**Does not prove**: behaviour of Exchange, Gmail or any other server; XOAUTH2 (not supported); connections held for
hours; real-world MIME variety (the seeded mail is built by the test helper); folders of 100 000+ messages; network
conditions beyond a refused port, a black-holed connect, a server kick and a paused container.

### In CI

Job `integration` in `.github/workflows/ci.yml` (pushes to main by the repository owner): `it-up.sh` → the suite with the env file on
the test step only → on failure the last 400 lines of the Dovecot log → `it-down.sh` always.

## 3. Live check (`npm run live-check`)

A read-only run of the real IMAP path against a mailbox you choose; prints counts, codes and timings only. See
docs/LIVE-CHECK.md. It is the only layer that touches a production-like server.

**Does not prove**: any write (it makes none), and only what that one server does.
