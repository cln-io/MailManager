/**
 * ImapBackend: one authenticated imapflow connection to one account (docs/SCOPE.md §5).
 *
 * Construction: imapflow's own logger off (it prints envelopes),
 * no auto-IDLE, STARTTLS required when configured (a server without it is a downgrade, not a fallback), the
 * byte cap enforced by imapflow's parser on the ANNOUNCED literal size (maxLiteralSize), an RFC 2971 ID.
 *
 * Every call re-opens its folder (a recreated folder is noticed). Reads open it read-only (EXAMINE) and fetch with BODY.PEEK (imapflow's `source` / `headers` items), so
 * they never set \Seen. Writes re-open the folder read-write (SELECT). imapflow answers some refusals with
 * `false` instead of throwing (MOVE / COPY / STORE / SEARCH); those become `mailbox_refused` with fixed text.
 * Every error leaving this module is a MailError (classifyImapError).
 */
import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import {
  MailError,
  type Account, type Address, type BackendRaw, type BackendSummary, type FolderInfo, type MailBackend,
  type MailBackendFactory, type MailConfig, type MessageQuery, type MessageRef,
} from '../../types.js';
import { buildInfo } from '../../build-info.js';
import { log } from '../../log.js';
import { causeCode, StagedMailError } from '../errors.js';
import { parseHeaderBlock } from '../parse.js';
import { normalizeMessageId } from '../validate.js';
import { classifyImapError } from './errors.js';

/** Framing headroom above the message cap for one assembled IMAP response. */
const RESPONSE_FRAMING_BYTES = 64 * 1024;
/** At most this many folders are listed. */
export const MAX_FOLDERS = 1000;
/** UIDs fetched per FETCH command when listing. */
const FETCH_CHUNK = 200;
/** Messages compared byte for byte when looking for a copy an earlier replace left behind. */
const REPLACE_COPY_CANDIDATES = 5;
/** How long close() waits for LOGOUT before dropping the socket. */
const LOGOUT_WAIT_MS = 2_000;

const SPECIAL_USE = new Set(['\\Inbox', '\\Sent', '\\Trash', '\\Junk', '\\Drafts', '\\Archive', '\\All', '\\Flagged']);

function toNum(v: unknown): number | null {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function iso(v: Date | string | undefined | null): string | null {
  if (v === undefined || v === null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function addresses(list: MessageAddressObject[] | undefined): Address[] {
  return (list ?? []).slice(0, 500).map(a => ({ name: typeof a.name === 'string' ? a.name : '', address: typeof a.address === 'string' ? a.address : '' }));
}

/** true when the BODYSTRUCTURE has a part that is an attachment (disposition attachment, a file name, or a nested message). */
export function structureHasAttachment(node: MessageStructureObject | undefined, depth = 0): boolean | null {
  if (!node) return null;
  if (depth > 50) return false;
  if (node.childNodes && node.childNodes.length > 0) return node.childNodes.some(c => structureHasAttachment(c, depth + 1) === true);
  const disposition = (node.disposition ?? '').toLowerCase();
  if (disposition === 'attachment') return true;
  if (node.type?.toLowerCase() === 'message/rfc822') return true;
  // A named part counts (mailparser lists it as an attachment too), except an inline text part.
  const named = !!(node.dispositionParameters?.filename || node.parameters?.name);
  return named && !(disposition === 'inline' && (node.type ?? '').toLowerCase().startsWith('text/'));
}

function flagsOf(m: FetchMessageObject): string[] {
  return m.flags ? [...m.flags].slice(0, 100) : [];
}

function summaryOf(m: FetchMessageObject, folder: string, uidvalidity: number): BackendSummary {
  const env = m.envelope ?? {};
  const flags = flagsOf(m);
  return {
    ref: { folder, uidvalidity, uid: m.uid },
    message_id: typeof env.messageId === 'string' && env.messageId.trim() ? env.messageId.trim() : null,
    subject: typeof env.subject === 'string' ? env.subject : '',
    from: addresses(env.from),
    to: addresses(env.to),
    cc: addresses(env.cc),
    date: iso(env.date),
    received_at: iso(m.internalDate),
    size: typeof m.size === 'number' ? m.size : 0,
    flags,
    seen: flags.includes('\\Seen'),
    flagged: flags.includes('\\Flagged'),
    has_attachments: structureHasAttachment(m.bodyStructure),
  };
}

const SUMMARY_QUERY = { uid: true, envelope: true, flags: true, size: true, internalDate: true, bodyStructure: true } as const;

export class ImapBackend implements MailBackend {
  dead = false;
  /**
   * Set by the client's 'error' event when imapflow refused a literal / response over the cap. imapflow then
   * fails the whole connection and the pending command rejects with a generic connection error, so this flag is
   * what tells a too-large message apart from a dropped connection.
   */
  literalRefused = false;
  private closed = false;

  constructor(private readonly client: ImapFlow) {}

  capabilities(): string[] {
    return [...this.client.capabilities.keys()].map(String).slice(0, 200);
  }

  usable(): boolean {
    return !this.closed && !this.dead && this.client.usable === true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.client.usable) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          this.client.logout().catch(() => { /* closing anyway */ }),
          new Promise<void>(r => { timer = setTimeout(r, LOGOUT_WAIT_MS); timer.unref(); }),
        ]);
        if (timer) clearTimeout(timer);
      }
    } finally {
      try { this.client.close(); } catch { /* already closed */ }
    }
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.usable()) throw new MailError('mailbox_unavailable', 'The connection to the mailbox server is closed.');
    this.literalRefused = false;
    try {
      return await fn();
    } catch (e) {
      if (this.literalRefused) {
        this.dead = true;
        throw new MailError('too_large', 'The mailbox server sent more bytes than the configured limit; the message was not read.', { cause: e });
      }
      const err = classifyImapError(e);
      if (err.code === 'mailbox_unavailable' || err.code === 'timeout' || err.code === 'too_large') {
        // imapflow tears the connection down on these (a too-large literal fails the connection by design).
        if (!this.client.usable) this.dead = true;
      }
      throw err;
    }
  }

  /** EXAMINE (read-only) `folder`. */
  private async openRead(folder: string): Promise<number> {
    return this.openFolder(folder, true);
  }

  private async openWrite(folder: string): Promise<number> {
    return this.openFolder(folder, false);
  }

  /**
   * EXAMINE / SELECT `folder` on EVERY backend call, even when it is already open: a folder deleted and recreated
   * by another client keeps its name but gets a new UIDVALIDITY, and the server tells a session that has it open
   * nothing (Dovecot: no untagged reply, NOOP silent). Reusing the open folder's UIDVALIDITY refused every new id
   * as stale and — worse — let an OLD id act on the NEW folder's message with the same UID (integration suite,
   * tests/integration/writes.itest.ts "folder recreated behind an open connection").
   */
  private async openFolder(folder: string, readOnly: boolean): Promise<number> {
    const mb = await this.call(() => this.client.mailboxOpen(folder, { readOnly }));
    const uidvalidity = toNum(mb.uidValidity);
    if (uidvalidity === null) throw new MailError('mailbox_refused', 'The mailbox server opened the folder without a UIDVALIDITY.');
    if (!readOnly && mb.readOnly) throw new MailError('mailbox_refused', 'The mailbox server opened the folder read-only; it cannot be changed.');
    return uidvalidity;
  }

  private exists(): number {
    const mb = this.client.mailbox;
    return mb && typeof mb.exists === 'number' ? mb.exists : 0;
  }

  /**
   * NOOP when `folder` (any folder, when null) is the one this session has open. Dovecot answers STATUS (and
   * LIST-STATUS) on the open folder from the session's own view, which only catches up on a sync: without this,
   * mail another client delivered after our last command was invisible to STATUS (seen on the wire, integration
   * suite) and the rule engine, which leaves its folder open after listSince, never saw new mail on a kept-alive
   * connection. NOOP is safe on a read-write folder (CLOSE would expunge \Deleted messages).
   */
  private async syncIfOpen(folder: string | null): Promise<void> {
    const cur = this.client.mailbox;
    if (cur && (folder === null || cur.path === folder)) await this.call(() => this.client.noop());
  }

  async listFolders(opts: { counts: boolean }): Promise<FolderInfo[]> {
    if (opts.counts) await this.syncIfOpen(null);
    const listed = await this.call(() => this.client.list(opts.counts ? { statusQuery: { messages: true, unseen: true, uidValidity: true, uidNext: true } } : {}));
    return listed.slice(0, MAX_FOLDERS).map(l => {
      const flags = l.flags ?? new Set<string>();
      const info: FolderInfo = {
        path: String(l.path),
        name: String(l.name ?? l.path),
        delimiter: typeof l.delimiter === 'string' ? l.delimiter : '/',
        special_use: typeof l.specialUse === 'string' && SPECIAL_USE.has(l.specialUse) ? l.specialUse : (String(l.path).toUpperCase() === 'INBOX' ? '\\Inbox' : null),
        selectable: !flags.has('\\Noselect') && !flags.has('\\NonExistent'),
      };
      if (opts.counts && l.status) {
        if (typeof l.status.messages === 'number') info.messages = l.status.messages;
        if (typeof l.status.unseen === 'number') info.unseen = l.status.unseen;
        const v = toNum(l.status.uidValidity);
        if (v !== null) info.uidvalidity = v;
        if (typeof l.status.uidNext === 'number') info.uidnext = l.status.uidNext;
      }
      return info;
    });
  }

  private async searchUids(query: SearchObject): Promise<number[]> {
    const found = await this.call(() => this.client.search(query, { uid: true }));
    if (found === false || found === undefined) throw new MailError('mailbox_refused', 'The mailbox server refused the search.');
    return found.filter(u => Number.isInteger(u) && u > 0);
  }

  private async fetchSummaries(uids: number[], folder: string, uidvalidity: number, extra: { headers?: string[] } = {}): Promise<Map<number, { summary: BackendSummary; headers: Buffer | undefined }>> {
    const out = new Map<number, { summary: BackendSummary; headers: Buffer | undefined }>();
    for (let i = 0; i < uids.length; i += FETCH_CHUNK) {
      const chunk = uids.slice(i, i + FETCH_CHUNK);
      const query = extra.headers && extra.headers.length > 0 ? { ...SUMMARY_QUERY, headers: extra.headers } : SUMMARY_QUERY;
      const msgs = await this.call(() => this.client.fetchAll(chunk.join(','), query, { uid: true }));
      for (const m of msgs) {
        if (typeof m.uid === 'number') out.set(m.uid, { summary: summaryOf(m, folder, uidvalidity), headers: m.headers });
      }
    }
    return out;
  }

  async listMessages(query: MessageQuery): Promise<{ uidvalidity: number; messages: BackendSummary[]; next_before_uid: number | null; next_after_uid?: number | null }> {
    const uidvalidity = await this.openRead(query.folder);
    const ascending = query.after_uid !== undefined;
    const empty = { uidvalidity, messages: [], next_before_uid: null, ...(ascending ? { next_after_uid: null } : {}) };
    if (this.exists() === 0) return empty;
    if (query.before_uid !== undefined && query.before_uid <= 1) return empty;
    if (ascending && query.after_uid! >= 0xffff_ffff) return empty;
    const search: SearchObject = {};
    if (query.before_uid !== undefined) search.uid = `1:${query.before_uid - 1}`;
    if (ascending) search.uid = `${query.after_uid! + 1}:*`;
    if (query.unseen) search.seen = false;
    if (query.flagged) search.flagged = true;
    if (query.from) search.from = query.from;
    if (query.to) search.to = query.to;
    if (query.subject) search.subject = query.subject;
    if (query.text) search.text = query.text;
    if (query.since) search.since = new Date(`${query.since}T00:00:00Z`);
    if (query.before) search.before = new Date(`${query.before}T00:00:00Z`);
    if (query.message_id) search.header = { 'message-id': query.message_id };
    if (Object.keys(search).length === 0) search.all = true;
    let uids = (await this.searchUids(search)).sort(ascending ? (a, b) => a - b : (a, b) => b - a);
    // `1:n` with n above the highest UID still answers, and `n:*` names the highest UID even below n
    // (RFC 3501): keep the keyset strict both ways.
    if (query.before_uid !== undefined) uids = uids.filter(u => u < query.before_uid!);
    if (ascending) uids = uids.filter(u => u > query.after_uid!);
    const want = query.message_id ? normalizeMessageId(query.message_id) : null;
    const messages: BackendSummary[] = [];
    let i = 0;
    let lastIndex = -1;
    // SEARCH HEADER is a substring match: candidates are verified on the envelope.
    while (i < uids.length && messages.length < query.limit) {
      const need = query.limit - messages.length;
      const batch = uids.slice(i, i + Math.min(FETCH_CHUNK, want ? need + 10 : need));
      const fetched = await this.fetchSummaries(batch, query.folder, uidvalidity);
      for (let j = 0; j < batch.length && messages.length < query.limit; j++) {
        lastIndex = i + j;
        const f = fetched.get(batch[j]);
        if (!f) continue;
        if (want !== null && normalizeMessageId(f.summary.message_id) !== want) continue;
        messages.push(f.summary);
      }
      i += batch.length;
    }
    const next = messages.length === query.limit && lastIndex < uids.length - 1 ? messages[messages.length - 1].ref.uid : null;
    if (ascending) return { uidvalidity, messages, next_before_uid: null, next_after_uid: next };
    return { uidvalidity, messages, next_before_uid: next };
  }

  async folderStatus(folder: string): Promise<{ uidvalidity: number; uidnext: number; messages: number }> {
    await this.syncIfOpen(folder);
    const st = await this.call(() => this.client.status(folder, { uidValidity: true, uidNext: true, messages: true }));
    if (!st) throw new MailError('mailbox_refused', 'The mailbox server refused the folder status.');
    const uidvalidity = toNum(st.uidValidity);
    if (uidvalidity === null || typeof st.uidNext !== 'number') throw new MailError('mailbox_refused', 'The mailbox server gave an incomplete folder status.');
    return { uidvalidity, uidnext: st.uidNext, messages: typeof st.messages === 'number' ? st.messages : 0 };
  }

  async listSince(folder: string, afterUid: number, limit: number, headers: string[]): Promise<{ uidvalidity: number; messages: Array<BackendSummary & { headers: Record<string, string[]> }> }> {
    const uidvalidity = await this.openRead(folder);
    if (this.exists() === 0) return { uidvalidity, messages: [] };
    // `n:*` answers the highest UID even when it is below n (RFC 3501): filter strictly.
    const uids = (await this.searchUids({ uid: `${afterUid + 1}:*` })).filter(u => u > afterUid).sort((a, b) => a - b).slice(0, limit);
    if (uids.length === 0) return { uidvalidity, messages: [] };
    const fetched = await this.fetchSummaries(uids, folder, uidvalidity, { headers });
    const messages: Array<BackendSummary & { headers: Record<string, string[]> }> = [];
    for (const uid of uids) {
      const f = fetched.get(uid);
      if (f) messages.push({ ...f.summary, headers: headers.length > 0 ? parseHeaderBlock(f.headers) : {} });
    }
    return { uidvalidity, messages };
  }

  private async checkRef(ref: MessageRef, readOnly: boolean): Promise<void> {
    const v = readOnly ? await this.openRead(ref.folder) : await this.openWrite(ref.folder);
    if (v !== ref.uidvalidity) throw new MailError('stale_message_id', 'The folder was renumbered (UIDVALIDITY changed); the message id is no longer valid.');
  }

  private async fetchOne(ref: MessageRef, query: Parameters<ImapFlow['fetchOne']>[1]): Promise<FetchMessageObject> {
    const m = await this.call(() => this.client.fetchOne(String(ref.uid), query, { uid: true }));
    if (!m || m.uid !== ref.uid) throw new MailError('message_not_found', 'The message does not exist (any more) in this folder.');
    return m;
  }

  async getSummary(ref: MessageRef): Promise<BackendSummary> {
    await this.checkRef(ref, true);
    return summaryOf(await this.fetchOne(ref, SUMMARY_QUERY), ref.folder, ref.uidvalidity);
  }

  async fetchRaw(ref: MessageRef, maxBytes: number): Promise<BackendRaw> {
    await this.checkRef(ref, true);
    const head = await this.fetchOne(ref, { uid: true, size: true });
    if (typeof head.size === 'number' && head.size > maxBytes) throw new MailError('too_large', 'The message is larger than the configured limit.');
    // Partial range as a second stop; the client's maxLiteralSize is the hard stop on the announced literal.
    const m = await this.fetchOne(ref, { uid: true, flags: true, internalDate: true, size: true, source: { start: 0, maxLength: maxBytes + 1 } });
    const raw = m.source;
    if (!raw) throw new MailError('message_not_found', 'The message does not exist (any more) in this folder.');
    if (raw.length > maxBytes) throw new MailError('too_large', 'The message is larger than the configured limit.');
    return { raw, flags: flagsOf(m), received_at: iso(m.internalDate), size: typeof m.size === 'number' ? m.size : raw.length };
  }

  private canMoveSafely(): boolean {
    const caps = this.client.capabilities;
    return caps.has('MOVE') || caps.has('UIDPLUS');
  }

  /** Destination check before MOVE / COPY: imapflow reports a missing destination only as `false`. */
  private async checkDestination(destination: string): Promise<void> {
    await this.call(() => this.client.status(destination, { messages: true }));
  }

  private locationOf(res: { uidValidity?: bigint; uidMap?: Map<number, number> }, uid: number, destination: string): MessageRef | null {
    const newUid = res.uidMap?.get(uid);
    const validity = toNum(res.uidValidity);
    if (typeof newUid !== 'number' || validity === null) return null;
    return { folder: destination, uidvalidity: validity, uid: newUid };
  }

  async move(ref: MessageRef, destination: string): Promise<MessageRef | null> {
    await this.checkRef(ref, false);
    // Without MOVE, imapflow emulates it with COPY + \Deleted + EXPUNGE; only UIDPLUS limits that EXPUNGE to our UID.
    if (!this.canMoveSafely()) throw new MailError('mailbox_refused', 'The mailbox server supports neither MOVE nor UIDPLUS; a move could expunge other messages.');
    await this.checkDestination(destination);
    const res = await this.call(() => this.client.messageMove(String(ref.uid), destination, { uid: true }));
    if (!res) throw new MailError('mailbox_refused', 'The mailbox server refused the move.');
    return this.locationOf(res, ref.uid, destination);
  }

  async copy(ref: MessageRef, destination: string): Promise<MessageRef | null> {
    await this.checkRef(ref, false);
    await this.checkDestination(destination);
    const res = await this.call(() => this.client.messageCopy(String(ref.uid), destination, { uid: true }));
    if (!res) throw new MailError('mailbox_refused', 'The mailbox server refused the copy.');
    return this.locationOf(res, ref.uid, destination);
  }

  async setFlags(ref: MessageRef, add: string[], remove: string[]): Promise<void> {
    await this.checkRef(ref, false);
    if (add.length > 0 && !(await this.call(() => this.client.messageFlagsAdd(String(ref.uid), add, { uid: true })))) {
      throw new MailError('mailbox_refused', 'The mailbox server refused to add the flags.');
    }
    if (remove.length > 0 && !(await this.call(() => this.client.messageFlagsRemove(String(ref.uid), remove, { uid: true })))) {
      throw new MailError('mailbox_refused', 'The mailbox server refused to remove the flags.');
    }
  }

  /**
   * The UID of a message in the open folder whose bytes equal `content` (never `notUid`), or null. Candidates are
   * the messages of exactly that size (and, when the content has one, that Message-ID); the newest few are fetched
   * (BODY.PEEK) and compared byte for byte, so a hit is proof, not a guess.
   */
  private async findIdenticalCopy(content: Buffer, messageId: string | null, notUid: number): Promise<number | null> {
    const search: SearchObject = { larger: content.length - 1, smaller: content.length + 1 };
    if (messageId !== null) search.header = { 'message-id': messageId };
    const uids = (await this.searchUids(search)).filter(u => u !== notUid).sort((a, b) => b - a).slice(0, REPLACE_COPY_CANDIDATES);
    for (const uid of uids) {
      const m = await this.call(() => this.client.fetchOne(String(uid), { uid: true, source: { start: 0, maxLength: content.length + 1 } }, { uid: true }));
      if (m && m.uid === uid && m.source && m.source.equals(content)) return uid;
    }
    return null;
  }

  async replace(ref: MessageRef, content: Buffer): Promise<{ ref: MessageRef; size: number; recovered: boolean }> {
    await this.checkRef(ref, false);
    // Removing the original is \Deleted + EXPUNGE. Only UID EXPUNGE (UIDPLUS) limits that to OUR message; a plain
    // EXPUNGE would also remove every other message somebody marked \Deleted. Refused before anything is stored.
    if (!this.client.capabilities.has('UIDPLUS')) {
      throw new MailError('mailbox_refused', 'The mailbox server does not support UIDPLUS; the original could not be removed without expunging other messages. Nothing was changed.');
    }
    const original = await this.fetchOne(ref, { uid: true, flags: true, internalDate: true, envelope: true });
    const messageId = normalizeMessageId(original.envelope?.messageId);
    let copyUid = await this.findIdenticalCopy(content, messageId, ref.uid);
    const recovered = copyUid !== null;
    let stored = recovered;
    try {
      if (copyUid === null) {
        // \Recent is the server's own; every other flag and the arrival time go with the copy.
        const flags = flagsOf(original).filter(f => f.toLowerCase() !== '\\recent');
        const date = original.internalDate instanceof Date || typeof original.internalDate === 'string' ? new Date(original.internalDate) : undefined;
        const res = await this.call(() => this.client.append(ref.folder, content, flags, date && !Number.isNaN(date.getTime()) ? date : undefined));
        if (!res) throw new MailError('mailbox_refused', 'The mailbox server refused to store the changed copy. The original is untouched.');
        stored = true;
        // A UID is the server's own answer (APPENDUID) only when it comes with a UIDVALIDITY; anything else is
        // imapflow's guess from a sequence number, so the copy is looked up by its bytes instead.
        const validity = toNum(res.uidValidity);
        if (validity !== null && validity !== ref.uidvalidity) throw new MailError('stale_message_id', 'The folder was renumbered (UIDVALIDITY changed) while the message was replaced.');
        copyUid = validity !== null && typeof res.uid === 'number' ? res.uid : await this.findIdenticalCopy(content, messageId, ref.uid);
        if (copyUid === null) throw new MailError('mailbox_refused', 'The stored copy could not be found again.');
      }
      // Confirm the copy before the original goes: it must exist under that UID.
      const copy = await this.call(() => this.client.fetchOne(String(copyUid), { uid: true, size: true }, { uid: true }));
      if (!copy || copy.uid !== copyUid || copyUid === ref.uid) throw new MailError('mailbox_refused', 'The stored copy could not be confirmed.');
      if (!(await this.call(() => this.client.messageDelete(String(ref.uid), { uid: true })))) {
        throw new MailError('mailbox_refused', 'The mailbox server refused to remove the original.');
      }
      return { ref: { folder: ref.folder, uidvalidity: ref.uidvalidity, uid: copyUid }, size: typeof copy.size === 'number' ? copy.size : content.length, recovered };
    } catch (e) {
      if (!stored) throw e;
      // From here on the changed copy is (or may be) in the folder next to the original: say exactly that.
      throw new MailError('partial_write', 'The changed copy was stored but the original was not removed: both may be in the folder. Repeating the call finishes the change without storing another copy.', { cause: e });
    }
  }

  async createFolder(path: string): Promise<void> {
    // ALREADYEXISTS answers { created: false } (no error): creating an existing folder is a no-op.
    await this.call(() => this.client.mailboxCreate(path));
  }
}

/** Builds the imapflow client (not connected). Throws MailError for an account that cannot be used as configured. */
export function createImapClient(account: Account, config: MailConfig): ImapFlow {
  if (account.tls !== 'implicit' && account.tls !== 'starttls') {
    throw new StagedMailError('not_configured', 'The account has no supported TLS mode (implicit or starttls); plaintext IMAP is not supported.', 'tls');
  }
  if (account.tls_verify === false && !config.allowInsecureTls) {
    throw new StagedMailError('not_configured', 'The account turns TLS certificate checks off, which needs MAILMANAGER_ALLOW_INSECURE_TLS=true.', 'tls');
  }
  if (account.auth_type !== 'password') throw new StagedMailError('not_configured', 'The account\'s auth type is not supported.', 'credential');
  let cred: ReturnType<MailConfig['resolveCredential']>;
  try {
    cred = config.resolveCredential(account.username, account.host, account.port);
  } catch (e) {
    throw new StagedMailError('no_credential', 'The mailbox password could not be read.', 'credential', { cause: e });
  }
  if (cred.status !== 'found') {
    throw new StagedMailError('no_credential', cred.status === 'unreadable'
      ? 'The mailbox password could not be read.'
      : 'No mailbox password is configured for this account (MAILMANAGER_IMAP_CREDENTIALS).', 'credential');
  }
  const cap = config.maxMessageBytes;
  return new ImapFlow({
    host: account.host,
    port: account.port,
    secure: account.tls === 'implicit',
    // STARTTLS REQUIRED when configured: a server that does not offer it fails the connection.
    doSTARTTLS: account.tls === 'starttls' ? true : undefined,
    tls: { rejectUnauthorized: account.tls_verify !== false },
    auth: { user: account.username, pass: cred.password },
    clientInfo: { name: 'MailManager', version: buildInfo().version, vendor: 'MailManager' },
    // imapflow's own debug log prints envelope data (addresses, subjects).
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    // The byte cap on the ANNOUNCED literal size: a `{n}` with n > cap + 1 fails before any of it is buffered.
    maxLiteralSize: cap + 1,
    maxResponseSize: cap + 1 + RESPONSE_FRAMING_BYTES,
    connectionTimeout: config.connectTimeoutMs,
    greetingTimeout: config.connectTimeoutMs,
    // Inactivity watchdog: above the idle close (MailService closes idle connections itself) and any one operation.
    socketTimeout: Math.max(config.idleCloseMs + 30_000, config.opTimeoutMs + 30_000),
  });
}

async function openImapBackend(account: Account, config: MailConfig, signal?: AbortSignal): Promise<MailBackend> {
  const cancelled = (): StagedMailError => new StagedMailError('timeout', 'The connection attempt was cancelled or timed out.', 'connect');
  if (signal?.aborted) throw cancelled();
  const client = createImapClient(account, config);
  const backend = new ImapBackend(client);
  // An 'error' event without a listener would crash the process.
  client.on('error', (err: unknown) => {
    backend.dead = true;
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'LiteralTooLarge' || code === 'ResponseTooLarge') backend.literalRefused = true;
    log.mail.debug('connection error event', { account: account.id, code: classifyImapError(err).code, cause: causeCode(err) });
  });
  client.on('close', () => { backend.dead = true; });
  const onAbort = (): void => { try { client.close(); } catch { /* already closed */ } };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect();
  } catch (e) {
    try { client.close(); } catch { /* already closed */ }
    if (signal?.aborted) throw cancelled();
    throw classifyImapError(e, { opening: true });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (signal?.aborted) {
    await backend.close();
    throw cancelled();
  }
  return backend;
}

export const imapBackendFactory: MailBackendFactory = { open: openImapBackend };
