# Identifiers

> Account ids, opaque message ids, Message-ID headers and UIDs: which to pass where.

- **Account id** (`soc`, `abuse-desk`): lower-case slug from `list_accounts`. Every mail tool takes it as `account`.
- **Message id** (`m_…`): the opaque `id` that `search_messages` returns. Pass it unchanged as `message_id` to
  `get_message`, `move_message`, `set_message_flags` and the download tools. It is only valid inside the account it
  came from. It encodes folder + UIDVALIDITY + UID, so:
  - after a move the old id no longer points at the message; use `new_id` from the move reply (or search the
    destination when `new_id` is null);
  - when the server reset the folder's UIDVALIDITY the id is stale (`stale_message_id`): search again.
- **Message-ID header** (`<abc@mail.example.test>`): written by the sender, shown as `untrusted.message_id`. Use it as
  `expect_message_id` on writes (a safety check) or as the `message_id` filter of `search_messages`. It is not
  unique and not trustworthy as an identity.
- **UID**: the server's per-folder number; it appears only as `before_uid` / `next_before_uid` for paging and `uid`
  in rule runs.
- **Rule id / rule-run id**: numbers from `list_rules` / `list_rule_runs`.
