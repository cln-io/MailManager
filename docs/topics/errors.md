# Errors

> Every error code a tool can answer and what to do about it.

A failed call answers `{ "error": "<code>", "message": "<sentence>", "retryable": true|false }`.

| Code | Meaning | What to do |
|---|---|---|
| `invalid_argument` | an argument is wrong; the message names it | fix it, never retry unchanged |
| `confirmation_required` | a write without `confirm: true` | ask the user, then call again with `confirm: true` |
| `unauthorized`, `forbidden` | you may not do this (role, account, admin-only tool) | tell the user |
| `writes_disabled` | the service-wide write switch is off | an operator must enable writes |
| `account_writes_disabled` | this account does not allow writes | an operator must allow it |
| `account_disabled` | the account is switched off | tell the user |
| `account_not_found`, `folder_not_found`, `message_not_found`, `rule_not_found`, `not_found` | it does not exist (any more) | check the id; search again |
| `stale_message_id` | the folder was reset; the id is from before | search again for fresh ids |
| `message_changed` | `expect_message_id` did not match | read the message again; do not retry blindly |
| `conflict` | the change collides with the current state | read again |
| `pgp_disabled` | PGP decryption is off on this service | an operator must enable it (`MAILMANAGER_PGP_ENABLED`) |
| `not_encrypted` | asked to decrypt something that is not PGP-encrypted | read it normally |
| `decryption_failed` | the configured key could not open the message (wrong passphrase, wrong key, damaged message) | tell the user; never retry unchanged |
| `no_pgp_key` | no configured key of this account matches the message (or it is encrypted to a passphrase only) | an operator must add the key; tell the user |
| `too_large` | over a size limit (message, attachment, reply budget) | ask for less, or use the REST API |
| `rate_limited` | too many calls | wait, then retry |
| `mailbox_auth_failed`, `mailbox_refused` | the mail server refused this service | an operator must look |
| `partial_write` | a subject prefix (REST only) stored its changed copy but did not remove the original | the caller repeats the same call |
| `no_credential`, `not_configured` | the service lacks a setting | an operator must fix it |
| `mailbox_unavailable`, `timeout` | the mail server did not answer in time | retry shortly (`retryable: true`) |
| `internal` | a bug in this service | not retryable; tell the operator |
