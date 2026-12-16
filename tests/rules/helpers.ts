import type { Db } from '../../src/types.js';

/** Inserts a bare accounts row (the rules tables reference accounts(id)). */
export function insertAccount(db: Db, id: string, over: { enabled?: boolean; poll_interval_sec?: number } = {}): void {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO accounts (id, name, host, port, tls, username, enabled, poll_interval_sec, created_at, updated_at)
    VALUES (?, ?, 'imap.example.test', 993, 'implicit', 'user', ?, ?, ?, ?)`).run(id, id, over.enabled === false ? 0 : 1, over.poll_interval_sec ?? 60, now, now);
}
