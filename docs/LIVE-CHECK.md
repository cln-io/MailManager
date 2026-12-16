# Checking against a real mailbox (`npm run live-check`)

The unit tests run on the in-memory fake (`tests/helpers/fake-mail.ts`); the integration suite runs the real stack
against a local Dovecot (docs/TESTING.md). `scripts/live-check.ts` is the one manual check of the real IMAP path (`src/mail/imap/`, imapflow) against a real
server. It is **read-only** and prints counts, codes and timings only.

## Running it

Use a test mailbox, or a shared mailbox you may read. From a checkout (`npm ci` done):

```sh
LIVE_IMAP_HOST=imap.example.test \
LIVE_IMAP_USER=shared@example.test \
LIVE_IMAP_PASSWORD=/path/to/password-file \
  npm run live-check
```

| Variable | Default | Meaning |
|---|---|---|
| `LIVE_IMAP_HOST` | required | IMAP server host name |
| `LIVE_IMAP_USER` | required | IMAP user name |
| `LIVE_IMAP_PASSWORD` | required | the password, or a file holding it (a value starting with `/`). Prefer the file: a password on the command line ends up in the shell history |
| `LIVE_IMAP_PORT` | `993` | port |
| `LIVE_IMAP_TLS` | `implicit` | `implicit` or `starttls` |
| `LIVE_IMAP_TLS_VERIFY` | `true` | `false` also needs `LIVE_IMAP_ALLOW_INSECURE_TLS=true` (a lab server only) |
| `LIVE_IMAP_FOLDER` | `INBOX` | the folder whose newest messages are read |

An internal CA: `NODE_EXTRA_CA_CERTS=/path/to/ca.pem npm run live-check`.

## What it does

It builds the real `MailService` with the IMAP backend, writes switched off, and runs, printing one JSON line per
step:

| Step | Checks |
|---|---|
| `test` | the staged connection test (`ok`, failed `stage`, `code`, folder count, number of capabilities, MOVE and UIDPLUS present, total time, `stages` with per-stage times) |
| `folders` | folder list with counts: how many, how many selectable, how many with a special use, how many answered STATUS |
| `list` | the 5 newest messages of the folder: count, more pages, UIDs descending |
| `read` | the newest message parsed with headers: text length, clipped or not, attachment count, header count, has a Message-ID |
| `read_only` | listing again: the message's `\Seen` flag did not change by reading it |
| `page2` | the next page (`before_uid`): every UID below the cursor |
| `error` | the error code, when a step failed |

Exit code `0` when everything passed, `1` when the test failed, a step threw, or reading changed `\Seen`; `2` when a
required variable is missing. It never prints a subject, address, folder name, host or user name, so the output can
be pasted into a ticket.

It does **not** move, copy, flag or create anything. To try a write against a real server, run the service with a
test mailbox, both write switches on, and use `mailmanager messages move|copy|flag` by hand (docs/SETUP.md §6).

## Verified against Dovecot, not against other servers

The integration suite (docs/TESTING.md, `tests/integration/`) checks on Dovecot 2.4: the staged test's stages
(connect, tls, login, credential), LIST special-use attributes, nested folders with the server's delimiter,
non-ASCII SEARCH terms, a server without MOVE + UIDPLUS (moves refused cleanly, copies work), paging a
3000-message folder, `has_attachments` on the seeded multipart mail, encoded words kept raw in header values,
idle close / reuse / a server-side disconnect before a call, and the rule engine end to end.

Not verified against Exchange, Gmail or any other real server, and not on Dovecot either:

- How other servers report special-use folders, charsets in SEARCH, and MOVE / UIDPLUS.
- Very large folders: SEARCH returns every matching UID and paging is done client-side; speed and memory on a folder
  with hundreds of thousands of messages are unmeasured (3000 messages: first page ~60 ms, full walk 0.5–0.9 s on CI).
- `has_attachments` comes from BODYSTRUCTURE by a heuristic (an attachment disposition, a nested message, or a named
  part that is not inline text); real-world mail may disagree with what a mail client shows.
- Each write opens the folder twice (EXAMINE for the summary, SELECT for the write): correct, but chatty for the rule
  engine on a busy mailbox.
- Connections held for hours, a server restart under load, and a drop in the MIDDLE of a command (the tests drop
  the session between calls).
- XOAUTH2 / OAuth login to the mailbox: not supported in v1 (password login only).
