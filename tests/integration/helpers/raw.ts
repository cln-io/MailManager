/**
 * The integration suite's OWN view of the server: a second, raw imapflow connection that seeds mail (APPEND) and
 * reads server state back for assertions — never through the code under test. imapflow is imported here and in
 * src/mail/ only (the rule of CONTRIBUTING.md, widened for this checker by docs/TESTING.md).
 *
 * TLS is verified (the throwaway CA comes from NODE_EXTRA_CA_CERTS), never `rejectUnauthorized: false`.
 */
import { ImapFlow, type FetchMessageObject } from 'imapflow';
import { env, type ItUser } from '../env.js';

export async function rawConnect(u: ItUser, port: number = env().port): Promise<ImapFlow> {
  const c = new ImapFlow({
    host: env().host,
    port,
    secure: true,
    auth: { user: u.user, pass: u.password },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    connectionTimeout: 15_000,
  });
  c.on('error', () => { /* a kicked checker connection is closed below by the caller */ });
  await c.connect();
  return c;
}

export async function withRaw<T>(u: ItUser, fn: (c: ImapFlow) => Promise<T>, port?: number): Promise<T> {
  const c = await rawConnect(u, port);
  try {
    return await fn(c);
  } finally {
    await c.logout().catch(() => c.close());
  }
}

/** STATUS of a folder (throws when the server refuses it). */
export async function status(c: ImapFlow, folder: string): Promise<{ messages: number; unseen: number; uidNext: number; uidValidity: number }> {
  const st = await c.status(folder, { messages: true, unseen: true, uidNext: true, uidValidity: true });
  if (!st) throw new Error('status refused');
  return { messages: st.messages ?? 0, unseen: st.unseen ?? 0, uidNext: st.uidNext ?? 0, uidValidity: Number(st.uidValidity) };
}

/** APPENDs one message; returns its UID (APPENDUID, else UIDNEXT read before the append) and the folder's UIDVALIDITY. */
export async function append(c: ImapFlow, folder: string, raw: Buffer, opts: { flags?: string[]; date?: Date } = {}): Promise<{ uid: number; uidvalidity: number }> {
  const before = await status(c, folder);
  const res = await c.append(folder, raw, opts.flags ?? [], opts.date);
  if (!res) throw new Error('append refused');
  const uid = typeof res.uid === 'number' ? res.uid : before.uidNext;
  const uidvalidity = Number(res.uidValidity ?? before.uidValidity);
  return { uid, uidvalidity };
}

export interface RawMessage { uid: number; flags: string[]; messageId: string | null; size: number }

/** Every message of a folder (read-only open: never changes \Seen), ascending UID. */
export async function folderMessages(c: ImapFlow, folder: string): Promise<RawMessage[]> {
  const mb = await c.mailboxOpen(folder, { readOnly: true });
  if (mb.exists === 0) return [];
  const all: FetchMessageObject[] = await c.fetchAll('1:*', { uid: true, flags: true, envelope: true, size: true });
  return all
    // \Recent is per session (whoever opens first), not stored state: left out.
    .map(m => ({ uid: m.uid, flags: [...(m.flags ?? [])].filter(f => f !== '\\Recent').sort(), messageId: m.envelope?.messageId ?? null, size: m.size ?? 0 }))
    .sort((a, b) => a.uid - b.uid);
}

export async function flagsOf(c: ImapFlow, folder: string, uid: number): Promise<string[]> {
  const found = (await folderMessages(c, folder)).find(m => m.uid === uid);
  if (!found) throw new Error(`no message with uid ${uid}`);
  return found.flags;
}

/** The exact bytes the server stores for one message (BODY.PEEK[], read-only open). */
export async function rawSource(c: ImapFlow, folder: string, uid: number): Promise<Buffer> {
  await c.mailboxOpen(folder, { readOnly: true });
  const m = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
  if (!m || !m.source) throw new Error(`no source for uid ${uid}`);
  return m.source;
}

/** Deletes one message by UID (as another mail client would): STORE \Deleted + UID EXPUNGE. */
export async function expungeUid(c: ImapFlow, folder: string, uid: number): Promise<void> {
  await c.mailboxOpen(folder);
  await c.messageDelete(String(uid), { uid: true });
}

export async function uidValidity(c: ImapFlow, folder: string): Promise<number> {
  return (await status(c, folder)).uidValidity;
}

/**
 * Brings a test user back to a known state: every folder that is not INBOX or special-use is deleted (children
 * first), INBOX and the special-use folders are emptied.
 */
export async function resetUser(u: ItUser, port?: number): Promise<void> {
  await withRaw(u, async c => {
    const listed = await c.list();
    const keep = listed.filter(l => l.path.toUpperCase() === 'INBOX' || !!l.specialUse);
    const drop = listed.filter(l => !keep.includes(l)).sort((a, b) => b.path.length - a.path.length);
    for (const l of drop) await c.mailboxDelete(l.path).catch(() => { /* already gone with a parent */ });
    for (const l of keep) {
      const mb = await c.mailboxOpen(l.path);
      if (mb.exists > 0) await c.messageDelete('1:*');
    }
    await c.mailboxClose().catch(() => undefined);
  }, port);
}
