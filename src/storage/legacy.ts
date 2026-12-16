/**
 * The single-file layout of the first releases (one SQLite file, `MAILMANAGER_DB_PATH`, schema 1..5), FROZEN.
 *
 * This file is history: a deployed single-file database has run exactly these statements, so they are never edited.
 * They are used for two things only:
 *   - the boot-time split (src/storage/split.ts): a legacy file still below LEGACY_SCHEMA_VERSION is brought to it on a
 *     COPY (never in place) before its rows are copied into the per-concern files;
 *   - tests, which build a real legacy file with them (tests/storage/).
 * Nothing else opens a legacy file. docs/UPGRADING.md describes the move.
 */

/** The last schema version of the single-file layout. */
export const LEGACY_SCHEMA_VERSION = 5;

/** The tables of the single-file layout (besides schema_version). */
export const LEGACY_TABLES = ['accounts', 'rules', 'rule_cursors', 'rule_runs', 'audit', 'webhooks', 'webhook_cursors', 'webhook_deliveries', 'rule_applied'] as const;

export const LEGACY_MIGRATIONS: Readonly<Record<number, string>> = {
  1: `
    CREATE TABLE IF NOT EXISTS accounts (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      host              TEXT NOT NULL,
      port              INTEGER NOT NULL,
      tls               TEXT NOT NULL,
      tls_verify        INTEGER NOT NULL DEFAULT 1,
      username          TEXT NOT NULL,
      auth_type         TEXT NOT NULL DEFAULT 'password',
      enabled           INTEGER NOT NULL DEFAULT 1,
      allow_writes      INTEGER NOT NULL DEFAULT 0,
      poll_interval_sec INTEGER NOT NULL DEFAULT 60,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL,
      last_ok_at        TEXT,
      last_error        TEXT,
      last_error_at     TEXT
    );

    CREATE TABLE IF NOT EXISTS rules (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      enabled    INTEGER NOT NULL DEFAULT 1,
      priority   INTEGER NOT NULL DEFAULT 100,
      folder     TEXT NOT NULL DEFAULT 'INBOX',
      match      TEXT NOT NULL,
      actions    TEXT NOT NULL,
      stop       INTEGER NOT NULL DEFAULT 0,
      mode       TEXT NOT NULL DEFAULT 'dry_run',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rules_account ON rules(account_id, priority, id);

    CREATE TABLE IF NOT EXISTS rule_cursors (
      account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder      TEXT NOT NULL,
      uidvalidity INTEGER NOT NULL,
      last_uid    INTEGER NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (account_id, folder)
    );

    CREATE TABLE IF NOT EXISTS rule_runs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      at         TEXT NOT NULL,
      rule_id    INTEGER NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder     TEXT NOT NULL,
      uid        INTEGER NOT NULL,
      message_id TEXT,
      subject    TEXT NOT NULL,
      outcome    TEXT NOT NULL,
      actions    TEXT NOT NULL,
      code       TEXT
    );
    CREATE INDEX IF NOT EXISTS rule_runs_account ON rule_runs(account_id, id);
    CREATE INDEX IF NOT EXISTS rule_runs_rule ON rule_runs(rule_id, id);
    CREATE INDEX IF NOT EXISTS rule_runs_at ON rule_runs(at);

    CREATE TABLE IF NOT EXISTS audit (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      actor       TEXT NOT NULL,
      actor_sub   TEXT NOT NULL,
      actor_kind  TEXT NOT NULL,
      via         TEXT NOT NULL,
      action      TEXT NOT NULL,
      account_id  TEXT,
      args_digest TEXT NOT NULL,
      outcome     TEXT NOT NULL,
      code        TEXT,
      ms          INTEGER
    );
    CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
    CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor, id);
    CREATE INDEX IF NOT EXISTS audit_action ON audit(action, id);
    CREATE INDEX IF NOT EXISTS audit_account ON audit(account_id, id);
  `,
  // rule_runs.uidvalidity: with (account, folder, uid) it names the message, so the engine can skip a rule that
  // was already APPLIED to it (after a retryable failure the next poll re-reads that message). Rows written
  // before this step keep NULL (they never match the lookup).
  2: `
    ALTER TABLE rule_runs ADD COLUMN uidvalidity INTEGER;
    CREATE INDEX IF NOT EXISTS rule_runs_applied ON rule_runs(account_id, folder, uidvalidity, uid, rule_id) WHERE outcome = 'applied';
  `,
  // Webhooks (docs/WEBHOOKS.md). webhooks: at most MAX_WEBHOOKS_PER_ACCOUNT per account (src/webhooks/store.ts);
  // webhook_cursors: one row per (account, folder) of a webhook; webhook_deliveries: the outbox, `at` = created
  // (pruned by age and row cap like rule_runs / audit). No mail content: ids, size, arrival time, codes.
  3: `
    CREATE TABLE IF NOT EXISTS webhooks (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id           TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name                 TEXT NOT NULL,
      folder               TEXT NOT NULL DEFAULT 'INBOX',
      url                  TEXT NOT NULL,
      enabled              INTEGER NOT NULL DEFAULT 1,
      payload              TEXT NOT NULL DEFAULT 'ids',
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      last_delivery_at     TEXT,
      last_status_code     INTEGER,
      last_error           TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      UNIQUE (account_id, name)
    );

    CREATE TABLE IF NOT EXISTS webhook_cursors (
      account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder      TEXT NOT NULL,
      uidvalidity INTEGER NOT NULL,
      last_uid    INTEGER NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (account_id, folder)
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      at               TEXT NOT NULL,
      delivery_id      TEXT NOT NULL UNIQUE,
      webhook_id       INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      account_id       TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder           TEXT NOT NULL,
      uidvalidity      INTEGER NOT NULL,
      uid              INTEGER NOT NULL,
      received_at      TEXT,
      size             INTEGER NOT NULL DEFAULT 0,
      status           TEXT NOT NULL,
      attempts         INTEGER NOT NULL DEFAULT 0,
      last_status_code INTEGER,
      last_error       TEXT,
      next_attempt_at  TEXT,
      updated_at       TEXT NOT NULL,
      delivered_at     TEXT,
      UNIQUE (webhook_id, folder, uidvalidity, uid)
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at, id);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_account ON webhook_deliveries(account_id, id);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook ON webhook_deliveries(webhook_id, status);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_at ON webhook_deliveries(at);
  `,
  // (1) rule_applied: the engine's idempotency marker leaves the pruned log. One row per live rule in progress or
  // done on a message the cursor has not passed yet; `actions_done` = how many of the rule's effective actions
  // completed. Applied markers of step 2 for messages still above their cursor are carried over (full = all
  // actions done). The rule_runs lookup index goes (nothing else reads it).
  // (2) audit.count / audit.last_at: events of one caller are folded per 60 s (src/store/audit.ts);
  // audit_fold serves the fold lookup (same sub + action within the window).
  4: `
    CREATE TABLE IF NOT EXISTS rule_applied (
      account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      folder       TEXT NOT NULL,
      uidvalidity  INTEGER NOT NULL,
      uid          INTEGER NOT NULL,
      rule_id      INTEGER NOT NULL REFERENCES rules(id) ON DELETE CASCADE,
      actions_done INTEGER NOT NULL DEFAULT 0,
      at           TEXT NOT NULL,
      PRIMARY KEY (account_id, folder, uidvalidity, uid, rule_id)
    );
    CREATE INDEX IF NOT EXISTS rule_applied_rule ON rule_applied(rule_id);
    INSERT OR IGNORE INTO rule_applied (account_id, folder, uidvalidity, uid, rule_id, actions_done, at)
      SELECT r.account_id, r.folder, r.uidvalidity, r.uid, r.rule_id,
             CASE WHEN json_valid(ru.actions) THEN json_array_length(ru.actions) ELSE 0 END, r.at
      FROM rule_runs r
      JOIN rule_cursors c ON c.account_id = r.account_id AND c.folder = r.folder AND c.uidvalidity = r.uidvalidity
      JOIN rules ru ON ru.id = r.rule_id AND ru.account_id = r.account_id
      WHERE r.outcome = 'applied' AND r.uid > c.last_uid;
    DROP INDEX IF EXISTS rule_runs_applied;

    ALTER TABLE audit ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE audit ADD COLUMN last_at TEXT;
    CREATE INDEX IF NOT EXISTS audit_fold ON audit(actor_sub, action, at);
  `,
  // The webhook outbox's work state leaves the prune: pending / held rows are never removed by the age or cap prune
  // (only delivered / failed are; age = updated_at, the time the row became terminal), and are bounded per webhook
  // by MAILMANAGER_WEBHOOK_MAX_BACKLOG (src/webhooks/store.ts). webhook_deliveries_open serves the per-webhook
  // backlog count and its oldest-first overflow; the two terminal indexes serve the cap's cut-off and the age prune.
  5: `
    CREATE INDEX IF NOT EXISTS webhook_deliveries_open ON webhook_deliveries(webhook_id, id) WHERE status IN ('pending', 'held');
    CREATE INDEX IF NOT EXISTS webhook_deliveries_terminal ON webhook_deliveries(id) WHERE status IN ('delivered', 'failed');
    CREATE INDEX IF NOT EXISTS webhook_deliveries_terminal_age ON webhook_deliveries(updated_at) WHERE status IN ('delivered', 'failed');
  `,
};
