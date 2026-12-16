# Rules

> How rules work, dry run versus live, and how to read rule runs.

A rule belongs to one account and one folder. Rules run in `priority` order (low first). Each has a `match`
(`all` or `any` of conditions) and a list of `actions`; `stop: true` means no later rule looks at that message.

- Conditions: `{ field, op, value }` on `from`, `to`, `cc`, `subject`, `message_id`, `header:<name>`, `size`,
  `has_attachment`, `age_minutes`. Text ops: `contains`, `equals`, `starts_with`, `ends_with`, `domain_is` (the part
  after the last `@`), case-insensitive. Number ops: `gt`, `lt`. No regular expressions.
- Actions: `move { folder }`, `copy { folder }`, `add_flags`, `remove_flags`, `mark_seen`. A move ends the list.
- `mode: dry_run` (the default) only records what it would do; `live` acts.
- Rules see envelopes, headers, size and structure; never bodies. They only act on mail that arrived after the
  rule engine first looked at the folder.

The engine runs only when the operator turned it on (`get_status` → `switches.rules_enabled`). Rules are created
and changed by an admin over the REST API, not through these tools.

`list_rule_runs` shows one row per (rule, message) match, newest first: `outcome` is `applied`, `dry_run`,
`skipped_writes_off` (a write switch was off) or `failed` (with `code`). The subject in a run row is clipped to 200
characters and is untrusted.
