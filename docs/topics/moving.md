# Moving and flagging

> The switches a write needs, confirm, expect_message_id, and what new_id means.

`move_message` and `set_message_flags` change the mailbox. A call succeeds only when ALL of these hold:

1. The operator enabled the `move` tool group (otherwise the tools are not listed at all).
2. Your role is `write` or `admin` (else `forbidden`).
3. You pass `confirm: true`, after asking the user (else `confirmation_required`).
4. The service-wide write switch is on (else `writes_disabled`).
5. The account allows writes (else `account_writes_disabled`).

There is no delete and no send. Moving to a Trash folder is a move like any other.

**expect_message_id**: pass the Message-ID you saw (`untrusted.message_id` of `get_message`). If the message under
that id is a different one now, the call answers `message_changed` and nothing is done.

**new_id**: after a move the message has a new id in the destination. When the server reports it, `new_id` carries
it; when it is null, find the message with `search_messages { folder: <destination>, message_id: … }`.

Flags: `\Seen` (read), `\Flagged`, `\Answered`, `\Draft`, or a keyword of letters, digits, `_ $ . -`. `\Deleted` is
not accepted. Every write is recorded in the audit log.
