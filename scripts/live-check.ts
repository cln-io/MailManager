/**
 * Manual check of the IMAP backend against a real server (never run by the test suite).
 *
 *   LIVE_IMAP_HOST=imap.example.test LIVE_IMAP_USER=shared@example.test LIVE_IMAP_PASSWORD=/run/secrets/pw \
 *     npm run live-check
 *
 * Variables: LIVE_IMAP_HOST, LIVE_IMAP_USER, LIVE_IMAP_PASSWORD (a value starting with `/` is a file),
 * LIVE_IMAP_PORT (default 993), LIVE_IMAP_TLS (`implicit` default, or `starttls`), LIVE_IMAP_TLS_VERIFY
 * (default true; false also needs LIVE_IMAP_ALLOW_INSECURE_TLS=true), LIVE_IMAP_FOLDER (default INBOX).
 *
 * READ-ONLY: staged connection test, folder list with counts, the 5 newest messages of the folder, one message
 * parsed, and a check that reading it did not set \Seen. Prints counts, codes and timings only — never subjects,
 * addresses, folder names, host or user names.
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { createMailService } from '../src/mail/service.js';
import { imapBackendFactory } from '../src/mail/imap/index.js';
import {
  isMailError,
  type Account, type AccountStore, type AuditLog, type Config, type CredentialResult, type ErrorCode, type Principal,
} from '../src/types.js';

function env(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (def === undefined) { process.stderr.write(`live-check: ${name} is required\n`); process.exit(2); }
    return def;
  }
  return v;
}

function bool(name: string, def: boolean): boolean {
  const v = (process.env[name] ?? '').trim().toLowerCase();
  if (!v) return def;
  return ['1', 'true', 'yes', 'on'].includes(v);
}

const host = env('LIVE_IMAP_HOST');
const username = env('LIVE_IMAP_USER');
const passwordRaw = env('LIVE_IMAP_PASSWORD');
const port = Number(env('LIVE_IMAP_PORT', '993'));
const tls = env('LIVE_IMAP_TLS', 'implicit') === 'starttls' ? 'starttls' : 'implicit';
const folder = env('LIVE_IMAP_FOLDER', 'INBOX');

const resolveCredential = (): CredentialResult => {
  if (!passwordRaw.startsWith('/')) return { status: 'found', password: passwordRaw };
  try { return { status: 'found', password: readFileSync(passwordRaw, 'utf8').trim() }; } catch { return { status: 'unreadable' }; }
};

const now = new Date().toISOString();
const account: Account = {
  id: 'live-check', name: 'live check', host, port, tls, tls_verify: bool('LIVE_IMAP_TLS_VERIFY', true), username,
  auth_type: 'password', enabled: true, allow_writes: false, poll_interval_sec: 60, created_at: now, updated_at: now,
  last_ok_at: null, last_error: null, last_error_at: null,
};

const accounts: AccountStore = {
  list: () => [account],
  get: id => (id === account.id ? account : null),
  create: () => { throw new Error('read-only'); },
  update: () => { throw new Error('read-only'); },
  remove: () => false, sweepTombstones: () => ({ cleaned: 0, pending: 0 }),
  noteOk: () => undefined,
  noteError: () => undefined,
};
const audit: AuditLog = { begin: () => ({ done: () => undefined }), record: () => undefined, list: () => [] };

const config = {
  mail: {
    writesEnabled: false,
    allowInsecureTls: bool('LIVE_IMAP_ALLOW_INSECURE_TLS', false),
    maxMessageBytes: 25 * 1024 * 1024,
    textClipChars: 20_000,
    connectTimeoutMs: 15_000,
    opTimeoutMs: 60_000,
    idleCloseMs: 60_000,
    resolveCredential,
  },
} as unknown as Config;

const admin: Principal = { kind: 'user', name: 'live-check', sub: 'live-check', role: 'admin', groups: [], scopes: [], clientId: 'live-check', accounts: null };

function out(step: string, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ step, ...fields })}\n`);
}

async function main(): Promise<number> {
  const mail = createMailService({ config, accounts, audit, factory: imapBackendFactory });
  try {
    const test = await mail.testAccount(admin, account.id);
    out('test', { ok: test.ok, stage: test.stage, code: test.code, folders: test.folders, capabilities: test.capabilities.length, has_move: test.capabilities.includes('MOVE'), has_uidplus: test.capabilities.includes('UIDPLUS'), ms: test.ms, stages: (test.stages ?? []).map(st => ({ stage: st.stage, ok: st.ok, ms: st.ms })) });
    if (!test.ok) return 1;

    let t0 = Date.now();
    const folders = await mail.listFolders(admin, account.id, { counts: true });
    out('folders', { count: folders.length, selectable: folders.filter(f => f.selectable).length, special_use: folders.filter(f => f.special_use).length, with_counts: folders.filter(f => f.messages !== undefined).length, ms: Date.now() - t0 });

    t0 = Date.now();
    const page = await mail.listMessages(admin, account.id, { folder, limit: 5 });
    out('list', { count: page.messages.length, more: page.next_before_uid !== null, uids_descending: page.messages.every((m, i, a) => i === 0 || a[i - 1].ref.uid > m.ref.uid), ms: Date.now() - t0 });
    const newest = page.messages[0];
    if (!newest) { out('read', { skipped: 'folder is empty' }); return 0; }

    t0 = Date.now();
    const detail = await mail.getMessage(admin, account.id, newest.id, { headers: true });
    out('read', { text_chars: detail.text.length, text_truncated: detail.text_truncated, attachments: detail.attachments.length, header_names: Object.keys(detail.headers ?? {}).length, has_message_id: detail.message_id !== null, ms: Date.now() - t0 });

    const again = await mail.listMessages(admin, account.id, { folder, limit: 1 });
    const same = again.messages.find(m => m.ref.uid === newest.ref.uid);
    out('read_only', { seen_before: newest.seen, seen_after: same?.seen ?? null, unchanged: same ? same.seen === newest.seen : null });

    if (page.messages.length > 0) {
      const p2 = page.next_before_uid !== null ? await mail.listMessages(admin, account.id, { folder, limit: 5, before_uid: page.next_before_uid }) : null;
      out('page2', { count: p2?.messages.length ?? 0, below_cursor: p2 ? p2.messages.every(m => m.ref.uid < page.next_before_uid!) : true });
    }
    return same && same.seen !== newest.seen ? 1 : 0;
  } catch (e) {
    const code: ErrorCode | 'unknown' = isMailError(e) ? e.code : 'unknown';
    out('error', { code });
    return 1;
  } finally {
    await mail.close();
  }
}

process.exitCode = await main();
