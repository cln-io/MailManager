# Searching

> Filters of search_messages, paging with before_uid, and the reply budget.

`search_messages { account, folder? }` lists one folder (default `INBOX`), newest first. Filters combine with AND:

| Filter | Meaning |
|---|---|
| `unseen` | `true` only unread, `false` only read |
| `flagged` | `true` only flagged, `false` only unflagged |
| `from`, `to`, `subject` | substring of that header (server-side, case-insensitive on most servers) |
| `text` | substring of the body (slow on large folders) |
| `since`, `before` | ISO date; IMAP compares by day |
| `message_id` | the exact Message-ID header |

**Paging**: `limit` 1-200 (default 50). When `next_before_uid` is not null there are older messages: call again with
`before_uid` set to it (the literal call is in `next`). There is no offset paging.

**Reply budget**: a reply has a byte budget. A page that would be bigger is cut to fewer messages
(`trimmed_to_reply_budget: true`) and `next_before_uid` continues right after the last message shown. `get_message`
clips the body instead (`text_truncated: true`, `text_clipped_for` says why); headers are dropped first when asked
for (`headers_omitted`).

Search replies carry envelopes only. Read a body with `get_message`.
