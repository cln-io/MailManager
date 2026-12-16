/**
 * A single-file database of the earlier releases, built with the frozen steps of src/storage/legacy.ts and filled
 * with rows in every table (what a live install holds), for the split tests.
 */
import { DatabaseSync } from 'node:sqlite';
import { LEGACY_MIGRATIONS, LEGACY_SCHEMA_VERSION } from '../../src/storage/legacy.js';

export interface LegacyFill {
  /** Rows per table written. */
  rows: Record<string, number>;
}

/** Builds `file` at legacy step `version` (default the last); `fill` = rows in every table (step 5 only). */
export function buildLegacy(file: string, opts: { version?: number; fill?: boolean; audit?: number; runs?: number; keepOpen?: boolean } = {}): { db: DatabaseSync | null; fill: LegacyFill } {
  const version = opts.version ?? LEGACY_SCHEMA_VERSION;
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  for (let v = 1; v <= version; v++) db.exec(LEGACY_MIGRATIONS[v]);
  db.exec(`CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version (version) VALUES (${version});`);
  const rows: Record<string, number> = {};
  if (opts.fill !== false && version === LEGACY_SCHEMA_VERSION) {
    const t = '2026-12-01T00:00:00.000Z';
    db.exec('BEGIN');
    for (const id of ['soc', 'hr']) {
      db.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, created_at, updated_at) VALUES (?, ?, 'imap.example.test', 993, 'implicit', 'u', ?, ?)`).run(id, `Account ${id}`, t, t);
    }
    rows.accounts = 2;
    for (let i = 1; i <= 4; i++) {
      db.prepare(`INSERT INTO rules (account_id, name, folder, match, actions, mode, created_at, updated_at) VALUES ('soc', ?, 'INBOX', '{"mode":"all","conditions":[{"field":"subject","op":"contains","value":"x"}]}', '[{"type":"mark_seen"}]', 'live', ?, ?)`).run(`r${i}`, t, t);
    }
    db.prepare('DELETE FROM rules WHERE id = 4').run(); // a gap: the sequence must survive the move
    rows.rules = 3;
    db.prepare(`INSERT INTO rule_cursors (account_id, folder, uidvalidity, last_uid, updated_at) VALUES ('soc', 'INBOX', 9, 100, ?)`).run(t);
    rows.rule_cursors = 1;
    db.prepare(`INSERT INTO rule_applied (account_id, folder, uidvalidity, uid, rule_id, actions_done, at) VALUES ('soc', 'INBOX', 9, 101, 1, 1, ?)`).run(t);
    rows.rule_applied = 1;
    db.prepare(`INSERT INTO webhooks (account_id, name, url, created_at, updated_at) VALUES ('soc', 'w', 'https://hooks.example.test/x', ?, ?)`).run(t, t);
    rows.webhooks = 1;
    db.prepare(`INSERT INTO webhook_cursors (account_id, folder, uidvalidity, last_uid, updated_at) VALUES ('soc', 'INBOX', 9, 100, ?)`).run(t);
    rows.webhook_cursors = 1;
    const del = db.prepare(`INSERT INTO webhook_deliveries (at, delivery_id, webhook_id, account_id, folder, uidvalidity, uid, status, updated_at) VALUES (?, ?, 1, 'soc', 'INBOX', 9, ?, ?, ?)`);
    for (let i = 0; i < 6; i++) del.run(t, `d-${i}`, 90 + i, i < 3 ? 'pending' : 'delivered', t);
    rows.webhook_deliveries = 6;
    const runs = opts.runs ?? 50;
    const run = db.prepare(`INSERT INTO rule_runs (at, rule_id, account_id, folder, uidvalidity, uid, message_id, subject, outcome, actions, code) VALUES (?, 1, 'soc', 'INBOX', 9, ?, NULL, 's', 'applied', '[]', NULL)`);
    for (let i = 0; i < runs; i++) run.run(t, i);
    rows.rule_runs = runs;
    const audits = opts.audit ?? 50;
    const au = db.prepare(`INSERT INTO audit (at, actor, actor_sub, actor_kind, via, action, account_id, args_digest, outcome, code, ms) VALUES (?, 'a', 'sub', 'user', 'rest', 'rule.update', 'soc', 'd', 'ok', NULL, 3)`);
    for (let i = 0; i < audits; i++) au.run(t);
    rows.audit = audits;
    db.exec('COMMIT');
  }
  if (opts.keepOpen) return { db, fill: { rows } };
  db.close();
  return { db: null, fill: { rows } };
}
