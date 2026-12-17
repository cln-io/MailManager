# Known gaps

What MailManager does not do yet, or does only partly, as of this version. Each item says what to expect; the
behaviour itself is specified in docs/SCOPE.md. Reports and fixes are welcome (CONTRIBUTING.md).

## Mail servers

- Tested against **Dovecot 2.4 only** (the integration suite, docs/TESTING.md). Exchange, Gmail and other servers
  have not been exercised; their quirks (special-use folders, search charsets, missing MOVE / UIDPLUS) are handled
  by the code paths Dovecot exercises, not proven on those servers.
- No OAuth (XOAUTH2) mailbox login: password login only, so Microsoft 365 mailboxes that require modern
  authentication are not supported (docs/SCOPE.md §12).
- Very large folders are measured up to a few thousand messages; folders with 100 000+ messages are unmeasured.
- Connections held for hours, and a connection dropped in the middle of a command, are not covered by tests.
- Each write opens the folder read-only to check the message and then read-write to change it (chatty, but safe).
- The `has_attachments` heuristic has not been checked on a large set of real-world mail.

## Rules

- A rule acts at least once per action: in the short window between a mailbox call returning and its progress
  marker being written, a crash can repeat that action (a copy repeats only for a message without a Message-ID;
  docs/SCOPE.md §7). `dry_run` rows can repeat after a retry.
- After a retryable failure of a later rule, earlier rules on the same message run again (the engine does not
  advance past a message it has not fully handled).
- The cap of 30 distinct header fields per account and folder is checked when a rule is saved; rows edited in the
  database directly can exceed it, and the engine then skips that folder's header rules and logs one warning.
- A corrupt `rule_runs` row is skipped when listing, so a page can hold fewer rows than `limit`; paging continues
  past it.
- Webhooks as a rule action are not built (docs/SCOPE.md §12).

## Storage

- No automatic downgrade from the four-file layout to the single file of earlier releases: the old file is kept
  after the split, and going back means using it and losing later changes (docs/UPGRADING.md "Storage").
- A rule-run row is written after the progress marker it reports, in another file: a crash between the two loses
  that one view row (never re-applies an action).
- An account's rows in history.db / diag.db are removed right after the account; if that fails, its id cannot be
  re-created until the retry succeeds (409, retryable; docs/SCOPE.md §9 "Deletes across files").
- The split was measured on local disks only (0.1-0.55 s); network file systems are not tested and SQLite's WAL mode
  does not support them in any case.

## Webhooks

- The host allow list matches the URL's host name, not the address it resolves to: an allow-listed name whose DNS
  is changed to point inside your network is still called (DNS rebinding). Allow only names you control.
- Arrivals are found by polling (no IDLE): a delivery can lag by up to
  `max(poll_interval_sec, MAILMANAGER_WEBHOOKS_MIN_POLL_SEC)` plus a 2-second sender tick. Delivery is
  at-least-once and unordered.
- A renamed folder is not followed: the webhook keeps watching the old name and reports `folder_not_found`.
- The diagnose findings about webhooks consider only the accounts the diagnosing caller may see.
- The "backlog overflow" warning is kept per process: a restart in the middle of an overflow episode logs one more
  warning line.

## PGP decryption

- Signatures are never verified (`signature: "not_checked"`); verifying would need a trusted public-key store.
- The operation time limit ends the request but cannot stop a decryption already running (the OpenPGP library has
  no abort); the work finishes in the background, bounded by the plaintext cap.
- Inline PGP in an HTML-only message is read from the HTML-to-text conversion, which can break the armor's line
  breaks; such a block is then not detected or fails as `decryption_failed`.
- Inline blocks are decoded as UTF-8; an armor `Charset:` header is ignored.
- A PGP/MIME container nested inside another multipart (for example inside `multipart/alternative`) is not
  detected.
- Tested with messages made by OpenPGP.js; output of GnuPG, Thunderbird or Proton has not been tested.
- `unencrypted_parts_omitted` counts a body beside the container once, whatever its alternatives.

## Web UI

- Exercised through its HTTP routes and a local proxy, not driven in a real browser test, and not checked behind a
  real Traefik + Authentik setup (those steps in docs/SETUP.md §11 are marked *unverified*).
- The Traefik label that adds the proxy secret holds it in clear text, readable by anyone who can inspect the
  service definition.
- An expired session is recognised as a redirect or a 401 / 403 from the proxy; this has not been checked against
  a real Authentik outpost.
- No account delete, folder create, copy, subject prefix or visual rule builder in the UI (deliberate; use the API or the CLI).
- Subject prefix: not a rule action and not an MCP tool; refused on a server without UIDPLUS; between its two steps
  the folder briefly holds the original and the changed copy, and a call that fails there leaves both until it is
  repeated (502 `partial_write`); MailManager's own rules and webhooks treat the copy as a new arrival.
- Without `X-Authentik-Uid` the UI identifies a user by a digest of the user name (user names never appear in logs).
- Without `MAILMANAGER_PUBLIC_URL` the UI can only read: every change answers 403 (with a startup warning and a
  diagnose finding).

## MCP and identity provider setup

- The Authentik, LibreChat and LiteLLM steps in docs/SETUP.md are marked *unverified*: they describe the intended
  setup but have not been checked end to end for this project. MCP is tested through in-process JSON-RPC tests.
