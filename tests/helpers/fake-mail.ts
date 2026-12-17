/**
 * In-memory MailBackendFactory with real mailbox semantics (docs/SCOPE.md §14), for tests that run MailService
 * (and everything above it) without a network.
 *
 * - Folders have a UIDVALIDITY and UIDNEXT; UIDs only grow. `bumpUidValidity` renumbers a folder's validity.
 * - Every message is stored as real RFC 5322 bytes (built here), so MailService's parsing is exercised.
 * - Reads never change state; `\Seen` is only set by setFlags.
 * - Search filters follow IMAP: case-insensitive substrings for from / to / subject / text / header, SINCE and
 *   BEFORE on the arrival day, keyset `before_uid`, newest first.
 * - move / copy return the new ref (as a UIDPLUS server would); a missing destination is folder_not_found.
 * - replace stores the changed copy (flags and arrival time kept, next UID), then removes the original; it needs
 *   UIDPLUS, reuses a byte-identical copy already in the folder, and `failNextReplaceRemoval` makes it stop
 *   between the two steps (partial_write, both messages in the folder).
 * - `failNext(accountId, code)` makes the next backend call (or connection open) throw MailError(code);
 *   `mailbox_unavailable` also kills the connection (usable() turns false), like a dropped socket.
 */
import crypto from 'node:crypto';
import {
  MailError,
  type Account, type Address, type BackendRaw, type BackendSummary, type ErrorCode, type FolderInfo, type MailBackend,
  type MailBackendFactory, type MailConfig, type MessageQuery, type MessageRef,
} from '../../src/types.js';
import { parseHeaderBlock } from '../../src/mail/parse.js';
import { readSubject } from '../../src/mail/subject.js';

export interface FakeAttachment {
  filename?: string;
  content: Buffer | string;
  contentType?: string;
  inline?: boolean;
}

export interface FakeMessageInput {
  /** "Name <addr@host>" or "addr@host" (or several). */
  from: string | string[];
  to?: string | string[];
  cc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  /** Extra headers; `Message-ID` here replaces the generated one. */
  headers?: Record<string, string>;
  attachments?: FakeAttachment[];
  flags?: string[];
  /** Date header and arrival time (default: now). */
  date?: Date | string;
  /**
   * The message's own MIME structure as given (e.g. RFC 3156 multipart/encrypted carrying real ciphertext): its
   * header lines (Content-Type, …) and body bytes replace what text / html / attachments would build.
   */
  mime?: { headers: string[]; body: Buffer | string };
}

export interface FakeStoredMessage {
  ref: MessageRef;
  uid: number;
  message_id: string | null;
  subject: string;
  flags: string[];
  size: number;
  raw: Buffer;
}

interface FakeMsg {
  uid: number;
  raw: Buffer;
  flags: Set<string>;
  internalDate: Date;
  dateHeader: Date | null;
  message_id: string | null;
  subject: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  has_attachments: boolean;
  /** Lower-case haystacks for SEARCH. */
  hay: { from: string; to: string; subject: string; text: string; headers: string };
}

interface FakeFolder {
  path: string;
  specialUse: string | null;
  uidvalidity: number;
  uidnext: number;
  messages: Map<number, FakeMsg>;
}

interface FakeAccount {
  folders: Map<string, FakeFolder>;
  failures: ErrorCode[];
  /** Failures for the next call of one named backend method. */
  methodFailures: Map<string, ErrorCode[]>;
  delays: number[];
  opens: number;
  closes: number;
  live: Set<FakeBackend>;
  capabilities: string[];
  /** The next replace stores its copy and then fails to remove the original. */
  replaceRemovalFailures: number;
}

export interface FakeMail {
  factory: MailBackendFactory;
  addFolder(accountId: string, path: string, opts?: { specialUse?: string }): void;
  addMessage(accountId: string, folder: string, msg: FakeMessageInput): MessageRef;
  messages(accountId: string, folder: string): FakeStoredMessage[];
  failNext(accountId: string, code: ErrorCode): void;
  bumpUidValidity(accountId: string, folder: string): void;
  /** Extras for tests. */
  /** The next call of backend method `method` (e.g. 'move', 'fetchRaw') throws MailError(code). */
  failNextCall(accountId: string, method: keyof MailBackend, code: ErrorCode): void;
  delayNext(accountId: string, ms: number): void;
  expunge(accountId: string, folder: string, uid: number): void;
  setCapabilities(accountId: string, caps: string[]): void;
  /** The next replace stores the changed copy, then throws partial_write with the original still in the folder. */
  failNextReplaceRemoval(accountId: string): void;
  stats(accountId: string): { opens: number; closes: number; live: number };
}

let validitySeed = 1000;
let messageSeq = 0;

// ---------------------------------------------------------------- RFC 5322 builder

function needsEncoding(s: string): boolean {
  return /[^\x20-\x7e]/.test(s);
}

function encodeWord(s: string): string {
  return needsEncoding(s) ? `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=` : s;
}

export function parseAddress(s: string): Address {
  const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(s);
  if (m) return { name: m[1].replace(/^"|"$/g, ''), address: m[2].trim() };
  return { name: '', address: s.trim() };
}

function list(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function formatAddress(a: Address): string {
  if (!a.name) return a.address;
  const name = needsEncoding(a.name) ? encodeWord(a.name) : `"${a.name.replace(/["\\]/g, '')}"`;
  return `${name} <${a.address}>`;
}

function base64Lines(buf: Buffer): string {
  return (buf.toString('base64').match(/.{1,76}/g) ?? ['']).join('\r\n');
}

function textPart(contentType: string, body: string): string {
  return `Content-Type: ${contentType}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(Buffer.from(body, 'utf8'))}\r\n`;
}

function attachmentPart(a: FakeAttachment): string {
  const content = Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content, 'utf8');
  const type = a.contentType ?? 'application/octet-stream';
  const disp = a.inline ? 'inline' : 'attachment';
  const name = a.filename ? `; filename="${encodeWord(a.filename)}"` : '';
  const typeName = a.filename ? `; name="${encodeWord(a.filename)}"` : '';
  return `Content-Type: ${type}${typeName}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: ${disp}${name}\r\n\r\n${base64Lines(content)}\r\n`;
}

function multipart(subtype: string, parts: string[]): { header: string; body: string } {
  const boundary = `----=_fake_${crypto.randomBytes(8).toString('hex')}`;
  const body = parts.map(p => `--${boundary}\r\n${p}`).join('') + `--${boundary}--\r\n`;
  return { header: `multipart/${subtype}; boundary="${boundary}"`, body };
}

export function buildRfc5322(msg: FakeMessageInput, messageId: string, date: Date): Buffer {
  const h: string[] = [];
  h.push(`From: ${list(msg.from).map(s => formatAddress(parseAddress(s))).join(', ')}`);
  const to = list(msg.to);
  if (to.length) h.push(`To: ${to.map(s => formatAddress(parseAddress(s))).join(', ')}`);
  const cc = list(msg.cc);
  if (cc.length) h.push(`Cc: ${cc.map(s => formatAddress(parseAddress(s))).join(', ')}`);
  h.push(`Subject: ${encodeWord(msg.subject)}`);
  h.push(`Date: ${date.toUTCString().replace('GMT', '+0000')}`);
  const extra = msg.headers ?? {};
  if (!Object.keys(extra).some(k => k.toLowerCase() === 'message-id')) h.push(`Message-ID: ${messageId}`);
  for (const [k, v] of Object.entries(extra)) h.push(`${k}: ${v}`);
  h.push('MIME-Version: 1.0');
  if (msg.mime) {
    h.push(...msg.mime.headers);
    return Buffer.concat([Buffer.from(`${h.join('\r\n')}\r\n\r\n`, 'utf8'), Buffer.isBuffer(msg.mime.body) ? msg.mime.body : Buffer.from(msg.mime.body, 'utf8')]);
  }

  const text = msg.text ?? (msg.html === undefined ? '' : undefined);
  const attachments = msg.attachments ?? [];
  let body: string;
  if (msg.html === undefined && attachments.length === 0) {
    const t = textPart('text/plain', text ?? '');
    const [ph, ...rest] = t.split('\r\n\r\n');
    h.push(...ph.split('\r\n'));
    body = rest.join('\r\n\r\n');
  } else {
    let main: string;
    if (msg.html !== undefined && text !== undefined) {
      const alt = multipart('alternative', [textPart('text/plain', text), textPart('text/html', msg.html)]);
      main = `Content-Type: ${alt.header}\r\n\r\n${alt.body}`;
    } else if (msg.html !== undefined) {
      main = textPart('text/html', msg.html);
    } else {
      main = textPart('text/plain', text ?? '');
    }
    if (attachments.length === 0) {
      const [ph, ...rest] = main.split('\r\n\r\n');
      h.push(...ph.split('\r\n'));
      body = rest.join('\r\n\r\n');
    } else {
      const mixed = multipart('mixed', [main, ...attachments.map(attachmentPart)]);
      h.push(`Content-Type: ${mixed.header}`);
      body = mixed.body;
    }
  }
  return Buffer.from(`${h.join('\r\n')}\r\n\r\n${body}`, 'utf8');
}

// ---------------------------------------------------------------- helpers

function day(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function addrHay(list: Address[]): string {
  return list.map(a => `${a.name} <${a.address}>`).join(', ').toLowerCase();
}

function normId(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  return s || null;
}

function fail(code: ErrorCode, text: string): MailError {
  return new MailError(code, text);
}

// ---------------------------------------------------------------- backend

class FakeBackend implements MailBackend {
  alive = true;
  private closed = false;

  constructor(private readonly acct: FakeAccount) {}

  private async enter(method: string): Promise<void> {
    if (this.closed || !this.alive) throw fail('mailbox_unavailable', 'The connection to the mailbox server is closed.');
    const delay = this.acct.delays.shift();
    if (delay !== undefined && delay > 0) {
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const poll = setInterval(() => {
          if (this.closed || !this.alive) { clearInterval(poll); reject(fail('mailbox_unavailable', 'The connection to the mailbox server is closed.')); }
          else if (Date.now() - started >= delay) { clearInterval(poll); resolve(); }
        }, 5);
        poll.unref();
      });
    }
    const code = this.acct.methodFailures.get(method)?.shift() ?? this.acct.failures.shift();
    if (code !== undefined) {
      if (code === 'mailbox_unavailable') this.alive = false;
      throw fail(code, `Injected failure (${code}).`);
    }
  }

  private folder(path: string): FakeFolder {
    const f = this.acct.folders.get(path);
    if (!f) throw fail('folder_not_found', 'The folder does not exist on the mailbox server.');
    return f;
  }

  private message(ref: MessageRef): { folder: FakeFolder; msg: FakeMsg } {
    const folder = this.folder(ref.folder);
    if (folder.uidvalidity !== ref.uidvalidity) throw fail('stale_message_id', 'The folder was renumbered (UIDVALIDITY changed); the message id is no longer valid.');
    const msg = folder.messages.get(ref.uid);
    if (!msg) throw fail('message_not_found', 'The message does not exist (any more) in this folder.');
    return { folder, msg };
  }

  private summary(folder: FakeFolder, m: FakeMsg): BackendSummary {
    const flags = [...m.flags];
    return {
      ref: { folder: folder.path, uidvalidity: folder.uidvalidity, uid: m.uid },
      message_id: m.message_id,
      subject: m.subject,
      from: m.from.map(a => ({ ...a })),
      to: m.to.map(a => ({ ...a })),
      cc: m.cc.map(a => ({ ...a })),
      date: m.dateHeader ? m.dateHeader.toISOString() : null,
      received_at: m.internalDate.toISOString(),
      size: m.raw.length,
      flags,
      seen: m.flags.has('\\Seen'),
      flagged: m.flags.has('\\Flagged'),
      has_attachments: m.has_attachments,
    };
  }

  capabilities(): string[] {
    return [...this.acct.capabilities];
  }

  usable(): boolean {
    return !this.closed && this.alive;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.acct.closes++;
    this.acct.live.delete(this);
  }

  async listFolders(opts: { counts: boolean }): Promise<FolderInfo[]> {
    await this.enter('listFolders');
    return [...this.acct.folders.values()].map(f => {
      const info: FolderInfo = {
        path: f.path,
        name: f.path.split('/').pop() ?? f.path,
        delimiter: '/',
        special_use: f.specialUse,
        selectable: true,
      };
      if (opts.counts) {
        info.messages = f.messages.size;
        info.unseen = [...f.messages.values()].filter(m => !m.flags.has('\\Seen')).length;
        info.uidvalidity = f.uidvalidity;
        info.uidnext = f.uidnext;
      }
      return info;
    });
  }

  async listMessages(query: MessageQuery): Promise<{ uidvalidity: number; messages: BackendSummary[]; next_before_uid: number | null; next_after_uid?: number | null }> {
    await this.enter('listMessages');
    const folder = this.folder(query.folder);
    const has = (hay: string, needle: string | undefined): boolean => needle === undefined || hay.includes(needle.toLowerCase());
    const since = query.since ? day(new Date(query.since)) : null;
    const before = query.before ? day(new Date(query.before)) : null;
    const wantId = query.message_id ? normId(query.message_id) : null;
    const matching = [...folder.messages.values()]
      .filter(m => query.before_uid === undefined || m.uid < query.before_uid)
      .filter(m => query.after_uid === undefined || m.uid > query.after_uid)
      .filter(m => !query.unseen || !m.flags.has('\\Seen'))
      .filter(m => !query.flagged || m.flags.has('\\Flagged'))
      .filter(m => has(m.hay.from, query.from) && has(m.hay.to, query.to) && has(m.hay.subject, query.subject) && has(m.hay.text, query.text))
      .filter(m => since === null || day(m.internalDate) >= since)
      .filter(m => before === null || day(m.internalDate) < before)
      .filter(m => wantId === null || normId(m.message_id) === wantId)
      .sort(query.after_uid !== undefined ? (a, b) => a.uid - b.uid : (a, b) => b.uid - a.uid);
    const page = matching.slice(0, query.limit);
    const next = matching.length > query.limit ? page[page.length - 1].uid : null;
    const messages = page.map(m => this.summary(folder, m));
    if (query.after_uid !== undefined) return { uidvalidity: folder.uidvalidity, messages, next_before_uid: null, next_after_uid: next };
    return { uidvalidity: folder.uidvalidity, messages, next_before_uid: next };
  }

  async folderStatus(path: string): Promise<{ uidvalidity: number; uidnext: number; messages: number }> {
    await this.enter('folderStatus');
    const f = this.folder(path);
    return { uidvalidity: f.uidvalidity, uidnext: f.uidnext, messages: f.messages.size };
  }

  async listSince(path: string, afterUid: number, limit: number, headers: string[]): Promise<{ uidvalidity: number; messages: Array<BackendSummary & { headers: Record<string, string[]> }> }> {
    await this.enter('listSince');
    const f = this.folder(path);
    const want = new Set(headers.map(h => h.toLowerCase()));
    const msgs = [...f.messages.values()].filter(m => m.uid > afterUid).sort((a, b) => a.uid - b.uid).slice(0, limit);
    return {
      uidvalidity: f.uidvalidity,
      messages: msgs.map(m => {
        const all = parseHeaderBlock(m.raw.subarray(0, Math.max(0, m.raw.indexOf('\r\n\r\n'))));
        const picked: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(all)) if (want.has(k)) picked[k] = v;
        return { ...this.summary(f, m), headers: picked };
      }),
    };
  }

  async getSummary(ref: MessageRef): Promise<BackendSummary> {
    await this.enter('getSummary');
    const { folder, msg } = this.message(ref);
    return this.summary(folder, msg);
  }

  async fetchRaw(ref: MessageRef, maxBytes: number): Promise<BackendRaw> {
    await this.enter('fetchRaw');
    const { msg } = this.message(ref);
    if (msg.raw.length > maxBytes) throw fail('too_large', 'The message is larger than the configured limit.');
    return { raw: Buffer.from(msg.raw), flags: [...msg.flags], received_at: msg.internalDate.toISOString(), size: msg.raw.length };
  }

  private place(dest: FakeFolder, msg: FakeMsg): MessageRef {
    const uid = dest.uidnext++;
    dest.messages.set(uid, { ...msg, uid, flags: new Set(msg.flags) });
    return { folder: dest.path, uidvalidity: dest.uidvalidity, uid };
  }

  async move(ref: MessageRef, destination: string): Promise<MessageRef | null> {
    await this.enter('move');
    const { folder, msg } = this.message(ref);
    const dest = this.folder(destination);
    const out = this.place(dest, msg);
    folder.messages.delete(ref.uid);
    return out;
  }

  async copy(ref: MessageRef, destination: string): Promise<MessageRef | null> {
    await this.enter('copy');
    const { msg } = this.message(ref);
    return this.place(this.folder(destination), msg);
  }

  async setFlags(ref: MessageRef, add: string[], remove: string[]): Promise<void> {
    await this.enter('setFlags');
    const { msg } = this.message(ref);
    for (const f of add) msg.flags.add(f);
    for (const f of remove) msg.flags.delete(f);
  }

  async replace(ref: MessageRef, content: Buffer): Promise<{ ref: MessageRef; size: number; recovered: boolean }> {
    await this.enter('replace');
    const { folder, msg } = this.message(ref);
    if (!this.acct.capabilities.includes('UIDPLUS')) throw fail('mailbox_refused', 'The mailbox server does not support UIDPLUS; the original could not be removed without expunging other messages. Nothing was changed.');
    let copy = [...folder.messages.values()].find(m => m.uid !== ref.uid && m.raw.equals(content));
    const recovered = copy !== undefined;
    if (!copy) {
      const uid = folder.uidnext++;
      const subject = readSubject(content) ?? '';
      copy = { ...msg, uid, raw: Buffer.from(content), flags: new Set(msg.flags), subject, hay: { ...msg.hay, subject: subject.toLowerCase() } };
      folder.messages.set(uid, copy);
    }
    if (this.acct.replaceRemovalFailures > 0) {
      this.acct.replaceRemovalFailures--;
      throw fail('partial_write', 'The changed copy was stored but the original was not removed: both may be in the folder. Repeating the call finishes the change without storing another copy.');
    }
    folder.messages.delete(ref.uid);
    return { ref: { folder: folder.path, uidvalidity: folder.uidvalidity, uid: copy.uid }, size: copy.raw.length, recovered };
  }

  async createFolder(path: string): Promise<void> {
    await this.enter('createFolder');
    if (!this.acct.folders.has(path)) this.acct.folders.set(path, newFolder(path, null));
  }
}

function newFolder(path: string, specialUse: string | null): FakeFolder {
  return { path, specialUse, uidvalidity: ++validitySeed, uidnext: 1, messages: new Map() };
}

// ---------------------------------------------------------------- factory

export function createFakeMail(): FakeMail {
  const accounts = new Map<string, FakeAccount>();

  function acct(id: string): FakeAccount {
    let a = accounts.get(id);
    if (!a) {
      a = { folders: new Map([['INBOX', newFolder('INBOX', '\\Inbox')]]), failures: [], methodFailures: new Map(), delays: [], opens: 0, closes: 0, live: new Set(), capabilities: ['IMAP4rev1', 'MOVE', 'UIDPLUS', 'SPECIAL-USE'], replaceRemovalFailures: 0 };
      accounts.set(id, a);
    }
    return a;
  }

  function folderOf(accountId: string, path: string): FakeFolder {
    const f = acct(accountId).folders.get(path);
    if (!f) throw new Error(`fake-mail: no folder ${path} in ${accountId}`);
    return f;
  }

  const factory: MailBackendFactory = {
    async open(account: Account, _config: MailConfig, signal?: AbortSignal): Promise<MailBackend> {
      const a = acct(account.id);
      if (signal?.aborted) throw new MailError('timeout', 'The connection attempt was cancelled or timed out.');
      const delay = a.delays.shift();
      if (delay !== undefined && delay > 0) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, delay);
          t.unref();
          signal?.addEventListener('abort', () => { clearTimeout(t); reject(new MailError('timeout', 'The connection attempt was cancelled or timed out.')); }, { once: true });
        });
      }
      const code = a.failures.shift();
      if (code !== undefined) throw new MailError(code, `Injected failure (${code}).`);
      a.opens++;
      const b = new FakeBackend(a);
      a.live.add(b);
      return b;
    },
  };

  return {
    factory,
    addFolder(accountId, path, opts) {
      const a = acct(accountId);
      if (!a.folders.has(path)) a.folders.set(path, newFolder(path, opts?.specialUse ?? null));
    },
    addMessage(accountId, folder, input) {
      const f = folderOf(accountId, folder);
      const date = input.date === undefined ? new Date() : new Date(input.date);
      const seq = ++messageSeq;
      const extraId = Object.entries(input.headers ?? {}).find(([k]) => k.toLowerCase() === 'message-id')?.[1];
      const messageId = extraId ?? `<fake-${seq}.${crypto.randomBytes(4).toString('hex')}@fake.test>`;
      const raw = buildRfc5322(input, messageId, date);
      const from = list(input.from).map(parseAddress);
      const to = list(input.to).map(parseAddress);
      const cc = list(input.cc).map(parseAddress);
      const headerText = Object.entries(input.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n');
      const uid = f.uidnext++;
      f.messages.set(uid, {
        uid,
        raw,
        flags: new Set(input.flags ?? []),
        internalDate: date,
        dateHeader: date,
        message_id: messageId.trim() || null,
        subject: input.subject,
        from, to, cc,
        has_attachments: (input.attachments ?? []).some(x => !x.inline || !!x.filename),
        hay: {
          from: addrHay(from),
          to: addrHay(to),
          subject: input.subject.toLowerCase(),
          text: [input.subject, input.text ?? '', input.html ?? '', headerText, addrHay(from), addrHay(to), addrHay(cc)].join('\n').toLowerCase(),
          headers: headerText.toLowerCase(),
        },
      });
      return { folder, uidvalidity: f.uidvalidity, uid };
    },
    messages(accountId, folder) {
      const f = folderOf(accountId, folder);
      return [...f.messages.values()].sort((a, b) => a.uid - b.uid).map(m => ({
        ref: { folder: f.path, uidvalidity: f.uidvalidity, uid: m.uid },
        uid: m.uid,
        message_id: m.message_id,
        subject: m.subject,
        flags: [...m.flags],
        size: m.raw.length,
        raw: Buffer.from(m.raw),
      }));
    },
    failNext(accountId, code) {
      acct(accountId).failures.push(code);
    },
    bumpUidValidity(accountId, folder) {
      folderOf(accountId, folder).uidvalidity = ++validitySeed;
    },
    failNextCall(accountId, method, code) {
      const a = acct(accountId);
      const q = a.methodFailures.get(method) ?? [];
      q.push(code);
      a.methodFailures.set(method, q);
    },
    delayNext(accountId, ms) {
      acct(accountId).delays.push(ms);
    },
    expunge(accountId, folder, uid) {
      folderOf(accountId, folder).messages.delete(uid);
    },
    setCapabilities(accountId, caps) {
      acct(accountId).capabilities = [...caps];
    },
    failNextReplaceRemoval(accountId) {
      acct(accountId).replaceRemovalFailures++;
    },
    stats(accountId) {
      const a = acct(accountId);
      return { opens: a.opens, closes: a.closes, live: a.live.size };
    },
  };
}
