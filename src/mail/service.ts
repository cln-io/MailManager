/**
 * MailService (docs/SCOPE.md §5): the ONLY door to a mailbox. REST routes, MCP tools and the rule engine call
 * this; nothing else opens a MailBackend.
 *
 * Per call, in this order: account lookup (account_not_found) → the principal's account allow list (forbidden)
 * → role (read / write / admin; forbidden) → account.enabled (account_disabled) → for writes the global switch
 * (writes_disabled) then the account's allow_writes (account_writes_disabled). Gate refusals of writes and
 * byte downloads are audited as 'refused'.
 *
 * Connections: one per account, opened lazily, reused, calls serialised per account, closed after
 * `idleCloseMs` idle, replaced when unusable or when the account's connection fields changed. A READ that fails
 * because the connection died is retried once on a fresh connection; a write is never retried. Every call is
 * bounded by `opTimeoutMs` (plus `connectTimeoutMs` when it has to connect) and the caller's AbortSignal.
 *
 * Logs (channel `mail`): account id, operation name, counts, UIDs, codes, durations. Never subjects, addresses,
 * folder names, host names, user names or server reply text.
 */
import {
  MailError, ROLE_RANK, isMailError,
  type Account, type AccountStore, type AccountTestResult, type AuditLog, type BinaryResult, type CallOptions,
  type Config, type ConnectionState, type ErrorCode, type MailBackend, type MailBackendFactory, type MailService,
  type MessageDetail, type MessagePage, type PgpInfo, type MessageQuery, type MessageRef, type MessageSummary, type Principal,
  type Role, type SubjectPrefixResult, type WriteResult, type BackendSummary,
} from '../types.js';
import { isSlow, log } from '../log.js';
import { asMailError, causeCode, stageOfOpenError, StagedMailError } from './errors.js';
import { decodeMessageId, encodeMessageId } from './message-id.js';
import { extractAttachment, parseMail, partsOf, sha256Hex } from './parse.js';
import * as pgp from './pgp/index.js';
import { prefixSubject } from './subject.js';
import { AccountSlot, Deadline, closeQuietly, connectionStamp, safeUsable } from './pool.js';
import {
  checkFolderPath, checkHeaderNames, checkSearchDate, checkSearchTerm, checkSha256, checkSubjectPrefix, checkUid, normalizeFlags,
  normalizeMessageId,
} from './validate.js';
import type { MailOpEvent } from '../diagnose/trace.js';

export interface MailServiceDeps {
  config: Config;
  accounts: AccountStore;
  audit: AuditLog;
  factory: MailBackendFactory;
  /** Called after every mailbox operation (the time-boxed trace, src/diagnose/trace.ts); must not throw. */
  observe?: (ev: MailOpEvent) => void;
}

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 200;
export const MAX_LIST_SINCE_LIMIT = 1000;
export const MAX_ATTACHMENT_INDEX = 10_000;
/** noteOk is written at most this often per account while it stays healthy (an error always resets it). */
const NOTE_OK_INTERVAL_MS = 60_000;
/** close() waits this long for an in-flight call before cutting its connection. */
const CLOSE_GRACE_MS = 5_000;

/** Codes that say something about the mailbox / connection (recorded on the account), not about the request. */
const ACCOUNT_STATE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'mailbox_auth_failed', 'mailbox_refused', 'no_credential', 'mailbox_unavailable', 'not_configured', 'timeout', 'internal',
]);
/** Codes that are the caller's request, logged at debug only. */
const REQUEST_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'invalid_argument', 'forbidden', 'account_not_found', 'account_disabled', 'writes_disabled', 'account_writes_disabled',
  'folder_not_found', 'message_not_found', 'stale_message_id', 'message_changed', 'not_found', 'too_large', 'conflict',
]);

type Kind = 'read' | 'write';
type AuditAction = 'message.move' | 'message.copy' | 'message.flags' | 'message.subject_prefix' | 'folder.create' | 'message.raw' | 'message.attachment' | 'message.decrypt';

function clampLimit(v: unknown, def: number, max: number): number {
  if (v === undefined || v === null) return def;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(1, Math.trunc(n)));
}

function isoDay(d: Date | undefined): string | undefined {
  return d ? d.toISOString().slice(0, 10) : undefined;
}

export function createMailService(deps: MailServiceDeps): MailService {
  const { accounts, audit, factory } = deps;
  const cfg = deps.config.mail;
  const slots = new Map<string, AccountSlot>();
  const lastOkNote = new Map<string, number>();
  let closed = false;

  // ------------------------------------------------------------------ gates

  function gate(p: Principal, accountId: string, role: Role, kind: Kind, opts: { skipEnabled?: boolean } = {}): Account {
    const account = typeof accountId === 'string' ? accounts.get(accountId) : null;
    if (!account) throw new MailError('account_not_found', 'The account does not exist.');
    if (p.accounts !== null && !p.accounts.includes(account.id)) throw new MailError('forbidden', 'This caller may not use this account.');
    if (ROLE_RANK[p.role] < ROLE_RANK[role]) throw new MailError('forbidden', 'The caller\'s role does not allow this operation.');
    if (!opts.skipEnabled && !account.enabled) throw new MailError('account_disabled', 'The account is disabled.');
    if (kind === 'write') {
      if (!cfg.writesEnabled) throw new MailError('writes_disabled', 'Mailbox writes are turned off on this service (MAILMANAGER_WRITES_ENABLED).');
      if (!account.allow_writes) throw new MailError('account_writes_disabled', 'Mailbox writes are turned off for this account (allow_writes).');
    }
    return account;
  }

  /** gate() for writes and downloads: a refusal writes one 'refused' audit row. */
  function auditedGate(p: Principal, accountId: string, role: Role, kind: Kind, o: CallOptions | undefined, action: AuditAction, args: unknown): Account {
    try {
      return gate(p, accountId, role, kind);
    } catch (e) {
      const err = asMailError(e);
      recordRefusal(p, o, action, err.code === 'account_not_found' ? null : accountId, args, err.code);
      throw err;
    }
  }

  function recordRefusal(p: Principal, o: CallOptions | undefined, action: AuditAction, accountId: string | null, args: unknown, code: ErrorCode): void {
    try {
      audit.record({ principal: p, via: o?.via ?? 'rest', action, accountId, args }, 'refused', code);
    } catch (e) {
      log.mail.error('audit row for a refusal could not be written', { account: accountId, action, code: causeCode(e) });
    }
  }

  function beginAudit(p: Principal, o: CallOptions | undefined, action: AuditAction, accountId: string, args: unknown): { done: (outcome: 'ok' | 'error', code?: ErrorCode | null) => void } {
    // An audit failure stops the operation: no write without its row (thrown before the IMAP call).
    const h = audit.begin({ principal: p, via: o?.via ?? 'rest', action, accountId, args });
    return {
      done(outcome, code) {
        try { h.done(outcome, code ?? null); } catch (e) {
          log.mail.error('audit row could not be completed', { account: accountId, action, code: causeCode(e) });
        }
      },
    };
  }

  // ------------------------------------------------------------------ account state notes

  /** In-memory failure streak per account (GET /diagnose/state). */
  const health = new Map<string, { failures: number; code: ErrorCode | null; errorAt: string | null; okAt: string | null }>();
  function healthOf(id: string): { failures: number; code: ErrorCode | null; errorAt: string | null; okAt: string | null } {
    let h = health.get(id);
    if (!h) { h = { failures: 0, code: null, errorAt: null, okAt: null }; health.set(id, h); }
    return h;
  }

  function noteOk(id: string): void {
    const now = Date.now();
    const hh = healthOf(id);
    hh.failures = 0;
    hh.okAt = new Date(now).toISOString();
    const last = lastOkNote.get(id);
    if (last !== undefined && now - last < NOTE_OK_INTERVAL_MS) return;
    lastOkNote.set(id, now);
    try { accounts.noteOk(id); } catch (e) { log.mail.warn('could not record account ok', { account: id, code: causeCode(e) }); }
  }

  function noteError(id: string, code: ErrorCode): void {
    if (!ACCOUNT_STATE_CODES.has(code)) return;
    const hh = healthOf(id);
    hh.failures++;
    hh.code = code;
    hh.errorAt = new Date().toISOString();
    lastOkNote.delete(id);
    try { accounts.noteError(id, code); } catch (e) { log.mail.warn('could not record account error', { account: id, code: causeCode(e) }); }
  }

  function logFailure(accountId: string, op: string, err: MailError, ms: number): void {
    const fields = { account: accountId, op, code: err.code, cause: causeCode(err), ms };
    if (REQUEST_CODES.has(err.code)) log.mail.debug('mailbox call refused', fields);
    else log.mail.warn('mailbox call failed', fields);
  }

  // ------------------------------------------------------------------ connections

  function slotFor(id: string): AccountSlot {
    let s = slots.get(id);
    if (!s) { s = new AccountSlot(id); slots.set(id, s); }
    return s;
  }

  /** Configuration checks done before any connection, for every backend. */
  function preflight(account: Account): void {
    if (account.tls !== 'implicit' && account.tls !== 'starttls') {
      throw new StagedMailError('not_configured', 'The account has no supported TLS mode (implicit or starttls); plaintext IMAP is not supported.', 'tls');
    }
    if (account.tls_verify === false && !cfg.allowInsecureTls) {
      throw new StagedMailError('not_configured', 'The account turns TLS certificate checks off, which needs MAILMANAGER_ALLOW_INSECURE_TLS=true.', 'tls');
    }
    if (account.auth_type !== 'password') {
      throw new StagedMailError('not_configured', 'The account\'s auth type is not supported.', 'credential');
    }
    let status: string;
    try {
      status = cfg.resolveCredential(account.username, account.host, account.port).status;
    } catch (e) {
      throw new StagedMailError('no_credential', 'The mailbox password could not be read.', 'credential', { cause: e });
    }
    if (status !== 'found') {
      throw new StagedMailError('no_credential', status === 'unreadable'
        ? 'The mailbox password could not be read.'
        : 'No mailbox password is configured for this account (MAILMANAGER_IMAP_CREDENTIALS).', 'credential');
    }
  }

  /** Opens a backend under the deadline; a backend that arrives after the deadline fired is closed. */
  async function openBackend(account: Account, d: Deadline): Promise<MailBackend> {
    preflight(account);
    d.extend(cfg.connectTimeoutMs);
    const t0 = Date.now();
    const opening = factory.open(account, cfg, d.signal);
    opening.then(b => { if (d.fired) void closeQuietly(b); }, () => { /* reported through the race */ });
    const b = await d.race(opening);
    log.mail.info('connection opened', { account: account.id, ms: Date.now() - t0 });
    return b;
  }

  async function acquire(slot: AccountSlot, account: Account, d: Deadline): Promise<MailBackend> {
    const stamp = connectionStamp(account);
    if (slot.backend && (slot.stamp !== stamp || !safeUsable(slot.backend))) {
      log.mail.info('connection replaced', { account: account.id, reason: slot.stamp !== stamp ? 'account_changed' : 'unusable' });
      await slot.closeBackend();
    }
    if (slot.backend) return slot.backend;
    const b = await openBackend(account, d);
    slot.backend = b;
    slot.stamp = stamp;
    return b;
  }

  function scheduleIdle(slot: AccountSlot): void {
    slot.scheduleIdleClose(cfg.idleCloseMs, () => {
      void slot.lock(async () => {
        if (!slot.backend) return;
        if (slot.lastUsedAt !== null && Date.now() - slot.lastUsedAt < cfg.idleCloseMs - 50) return;
        await slot.closeBackend();
        log.mail.debug('idle connection closed', { account: slot.accountId });
      });
    });
  }

  /**
   * Runs `work` on the account's connection, one call at a time, under the call's deadline. Reads get one retry
   * on a fresh connection when the connection died under them.
   */
  function observed(ev: MailOpEvent): void {
    if (!deps.observe) return;
    try { deps.observe(ev); } catch { /* a trace never breaks a mailbox call */ }
  }
  /** Message bytes a fetch returned (the raw buffer, possibly one or two levels down); null for other results. */
  const bytesOf = (v: unknown): number | null => {
    for (let x: unknown = v, i = 0; i < 3 && x && typeof x === 'object'; i++, x = (x as { raw?: unknown }).raw) if (x instanceof Uint8Array) return x.byteLength;
    return null;
  };

  async function onConnection<T>(account: Account, op: string, kind: Kind, o: CallOptions | undefined, work: (b: MailBackend, d: Deadline) => Promise<T>, folder?: string): Promise<T> {
    if (closed) throw new MailError('mailbox_unavailable', 'The mail service is shutting down.');
    const slot = slotFor(account.id);
    const d = new Deadline(cfg.opTimeoutMs, o?.signal);
    const t0 = Date.now();
    let current: MailBackend | null = null;
    const onAbort = (): void => { if (current) slot.abandonBackend(current); };
    d.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await d.race(slot.lock(async () => {
        d.throwIfFired();
        if (closed) throw new MailError('mailbox_unavailable', 'The mail service is shutting down.');
        slot.clearIdle();
        try {
          current = await acquire(slot, account, d);
          try {
            return await work(current, d);
          } catch (e) {
            const err = asMailError(e);
            if (kind === 'read' && !d.fired && err.code === 'mailbox_unavailable' && !safeUsable(current)) {
              log.mail.info('connection lost during a read; retrying once', { account: account.id, op, cause: causeCode(err) });
              await slot.closeBackend();
              current = await acquire(slot, account, d);
              return await work(current, d);
            }
            throw err;
          }
        } finally {
          slot.lastUsedAt = Date.now();
          if (slot.backend) scheduleIdle(slot);
        }
      }));
      noteOk(account.id);
      const ms = Date.now() - t0;
      if (isSlow(ms)) log.mail.warn('slow mailbox call', { account: account.id, op, ms, slow: true });
      else log.mail.debug('mailbox call', { account: account.id, op, ms });
      observed({ account_id: account.id, op, ok: true, code: null, ms: Date.now() - t0, folder: folder ?? null, bytes_in: bytesOf(result) });
      return result;
    } catch (e) {
      const err = asMailError(e);
      noteError(account.id, err.code);
      logFailure(account.id, op, err, Date.now() - t0);
      observed({ account_id: account.id, op, ok: false, code: err.code, ms: Date.now() - t0, folder: folder ?? null });
      throw err;
    } finally {
      d.signal.removeEventListener('abort', onAbort);
      d.dispose();
    }
  }

  // ------------------------------------------------------------------ helpers

  function withId(s: BackendSummary): MessageSummary {
    return { id: encodeMessageId(s.ref), ...s };
  }

  function checkExpect(expect: unknown): string | null {
    if (expect === undefined || expect === null) return null;
    const v = typeof expect === 'string' ? normalizeMessageId(expect) : null;
    if (v === null) throw new MailError('invalid_argument', 'expect_message_id is not a valid Message-ID.');
    return v;
  }

  function assertSameMessage(summary: BackendSummary, expect: string | null): void {
    if (expect === null) return;
    if (normalizeMessageId(summary.message_id) !== expect) {
      throw new MailError('message_changed', 'The message at this id is not the expected one (Message-ID differs); nothing was done.');
    }
  }

  function checkRef(ref: MessageRef, summary: BackendSummary): void {
    // A backend that answered for another message is a bug; never act on it.
    if (summary.ref.uid !== ref.uid || summary.ref.uidvalidity !== ref.uidvalidity) {
      throw new MailError('internal', 'The mailbox answered for a different message.');
    }
  }

  /**
   * One audited message write: getSummary (stale / not found) → expected Message-ID → audit row → act → done.
   * A message_changed refusal is audited as 'refused'.
   */
  async function messageWrite(
    p: Principal, account: Account, op: string, action: AuditAction, ref: MessageRef, args: unknown,
    expect: string | null, o: CallOptions | undefined, act: (b: MailBackend) => Promise<MessageRef | null | void>,
  ): Promise<MessageRef | null> {
    return onConnection(account, op, 'write', o, async (b, d) => {
      const summary = await b.getSummary(ref);
      checkRef(ref, summary);
      try {
        assertSameMessage(summary, expect);
      } catch (e) {
        recordRefusal(p, o, action, account.id, args, 'message_changed');
        throw e;
      }
      d.throwIfFired();
      const h = beginAudit(p, o, action, account.id, args);
      try {
        const out = await act(b);
        h.done('ok');
        return out ?? null;
      } catch (e) {
        h.done('error', d.fired ? 'timeout' : asMailError(e).code);
        throw e;
      }
    }, ref.folder);
  }

  // ------------------------------------------------------------------ PGP decryption (SCOPE §17)

  /** Account gates (role read) then the PGP switch; a refusal writes one 'refused' message.decrypt row. */
  function decryptGate(p: Principal, accountId: string, o: CallOptions | undefined, args: unknown): Account {
    const account = auditedGate(p, accountId, 'read', 'read', o, 'message.decrypt', args);
    if (!cfg.pgp.enabled) {
      recordRefusal(p, o, 'message.decrypt', account.id, args, 'pgp_disabled');
      throw new MailError('pgp_disabled', 'PGP decryption is turned off on this service (MAILMANAGER_PGP_ENABLED).');
    }
    return account;
  }

  /**
   * One audited decryption: the key checks (refusals audited as 'refused'), then the audit row BEFORE the crypto,
   * then the work under its own deadline (MAILMANAGER_IMAP_OP_TIMEOUT_MS + the caller's signal), then the outcome.
   * Logged: account, kind, outcome code, ms, plaintext bytes — never a key id, fingerprint, plaintext or library text.
   */
  async function decrypting<T>(
    p: Principal, account: Account, o: CallOptions | undefined, args: unknown, det: pgp.PgpDetection,
    work: (prep: pgp.Prepared, d: Deadline) => Promise<T>,
  ): Promise<T> {
    let prep: pgp.Prepared;
    try {
      prep = await pgp.prepare(det, cfg.pgp, account.id);
    } catch (e) {
      const err = asMailError(e);
      recordRefusal(p, o, 'message.decrypt', account.id, args, err.code);
      log.mail.info('decryption refused', { account: account.id, kind: det.kind, code: err.code });
      throw err;
    }
    const t0 = Date.now();
    const d = new Deadline(cfg.opTimeoutMs, o?.signal);
    let h: ReturnType<typeof beginAudit> | null = null;
    try {
      h = beginAudit(p, o, 'message.decrypt', account.id, args);
      const out = await work(prep, d);
      h.done('ok');
      log.mail.info('message decrypted', { account: account.id, kind: det.kind, ms: Date.now() - t0, bytes: cfg.pgp.maxDecryptedBytes - prep.budget.remaining });
      return out;
    } catch (e) {
      const err = d.fired && !isMailError(e) ? new MailError('timeout', 'The decryption timed out.') : asMailError(e);
      h?.done('error', err.code);
      log.mail.warn('decryption failed', { account: account.id, kind: det.kind, code: err.code, ms: Date.now() - t0 });
      throw err;
    } finally {
      d.dispose();
      pgp.done(prep);
    }
  }

  // ------------------------------------------------------------------ the service

  const service: MailService = {
    async testAccount(p, accountId, o) {
      // Admin only; works on a disabled account too (test before enabling). Uses its own fresh connection.
      const account = gate(p, accountId, 'admin', 'read', { skipEnabled: true });
      const t0 = Date.now();
      const d = new Deadline(cfg.connectTimeoutMs + cfg.opTimeoutMs, o?.signal);
      let backend: MailBackend | null = null;
      let capabilities: string[] = [];
      const stages: NonNullable<AccountTestResult['stages']> = [];
      let stepAt = t0;
      const step = (stage: NonNullable<AccountTestResult['stage']>, ok: boolean): void => {
        const at = Date.now();
        stages.push({ stage, ms: at - stepAt, ok });
        stepAt = at;
      };
      const finish = (stage: AccountTestResult['stage'], code: ErrorCode | null, folders: number | null): AccountTestResult => {
        if (code) noteError(account.id, code); else { lastOkNote.delete(account.id); noteOk(account.id); }
        const res: AccountTestResult = { ok: stage === null, stage, code, folders, capabilities, ms: Date.now() - t0, stages };
        log.mail.info('account test', { account: account.id, ok: res.ok, stage, code, folders, ms: res.ms });
        return res;
      };
      try {
        try {
          preflight(account);
        } catch (e) {
          const err = asMailError(e);
          step(stageOfOpenError(err), false);
          return finish(stageOfOpenError(err), err.code, null);
        }
        step('credential', true);
        try {
          const opening = factory.open(account, cfg, d.signal);
          opening.then(b => { if (d.fired) void closeQuietly(b); }, () => { /* reported through the race */ });
          backend = await d.race(opening);
        } catch (e) {
          const err = asMailError(e);
          step(stageOfOpenError(err), false);
          return finish(stageOfOpenError(err), err.code, null);
        }
        step('login', true);
        try { capabilities = backend.capabilities().slice(0, 200); } catch { capabilities = []; }
        try {
          const folders = await d.race(backend.listFolders({ counts: false }));
          step('list', true);
          return finish(null, null, folders.length);
        } catch (e) {
          step('list', false);
          return finish('list', asMailError(e).code, null);
        }
      } finally {
        d.dispose();
        if (backend) await closeQuietly(backend);
      }
    },

    async listFolders(p, accountId, opts, o) {
      const account = gate(p, accountId, 'read', 'read');
      return onConnection(account, 'listFolders', 'read', o, b => b.listFolders({ counts: opts?.counts === true }));
    },

    async createFolder(p, accountId, path, o) {
      const args = { path };
      checkFolderPath(path);
      const account = auditedGate(p, accountId, 'write', 'write', o, 'folder.create', args);
      await onConnection(account, 'createFolder', 'write', o, async (b, d) => {
        const h = beginAudit(p, o, 'folder.create', account.id, args);
        try {
          await b.createFolder(path);
          h.done('ok');
        } catch (e) {
          h.done('error', d.fired ? 'timeout' : asMailError(e).code);
          throw e;
        }
      }, path);
      return { ok: true };
    },

    async listMessages(p, accountId, query, o) {
      const q = normalizeQuery(query);
      const account = gate(p, accountId, 'read', 'read');
      const page = await onConnection(account, 'listMessages', 'read', o, b => b.listMessages(q), q.folder);
      const ascending = q.after_uid !== undefined;
      // Ascending: keep the keyset strict whatever the backend answered (`n:*` names the highest UID even below n).
      const rows = ascending ? page.messages.filter(m => m.ref.uid > q.after_uid!) : page.messages;
      const result: MessagePage = {
        folder: q.folder,
        uidvalidity: page.uidvalidity,
        messages: rows.slice(0, q.limit).map(withId),
        next_before_uid: ascending ? null : page.next_before_uid,
        ...(ascending ? { next_after_uid: page.next_after_uid ?? null } : {}),
      };
      return result;
    },

    async getMessage(p, accountId, messageId, include, o) {
      const ref = decodeMessageId(messageId);
      const decrypt = include?.decrypt === true;
      const args = { message: messageId, part: 'message' };
      const account = decrypt ? decryptGate(p, accountId, o, args) : gate(p, accountId, 'read', 'read');
      const { summary, raw } = await onConnection(account, 'getMessage', 'read', o, async b => {
        const s = await b.getSummary(ref);
        checkRef(ref, s);
        return { summary: s, raw: await b.fetchRaw(ref, cfg.maxMessageBytes) };
      }, ref.folder);
      const opts = { clipChars: cfg.textClipChars, html: include?.html === true, headers: include?.headers === true };
      const mail = await parseMail(raw.raw, opts.html);
      const det = pgp.detectPgp(mail);
      if (decrypt && det.encrypted) {
        const view = await decrypting(p, account, o, args, det, (prep, d) => pgp.decryptView(prep, mail, det, opts, d));
        const info: PgpInfo = { encrypted: true, kind: det.kind, key_ids: det.keyIds, can_decrypt: true, ...view.info, signed: det.signed || view.signed, signature: 'not_checked' };
        const detail: MessageDetail = { ...withId(summary), ...view.parts, pgp: info };
        return detail;
      }
      const detail: MessageDetail = { ...withId(summary), ...partsOf(mail, opts), pgp: await pgp.pgpInfoOf(det, cfg.pgp, account.id) };
      return detail;
    },

    async getDecryptedRaw(p, accountId, messageId, opts, o) {
      const ref = decodeMessageId(messageId);
      const block = opts?.block;
      if (block !== undefined && (!Number.isInteger(block) || block < 0 || block > 1000)) throw new MailError('invalid_argument', 'The block index is not valid.');
      const args = block === undefined ? { message: messageId, part: 'raw' } : { message: messageId, part: 'raw', block };
      const account = decryptGate(p, accountId, o, args);
      const raw = await onConnection(account, 'getDecryptedRaw', 'read', o, b => b.fetchRaw(ref, cfg.maxMessageBytes), ref.folder);
      const mail = await parseMail(raw.raw, false);
      const det = pgp.detectPgp(mail);
      if (!pgp.hasDecryptableBody(det)) {
        recordRefusal(p, o, 'message.decrypt', account.id, args, 'not_encrypted');
        throw new MailError('not_encrypted', 'The message body is not PGP-encrypted.');
      }
      const problem = pgp.rawBlockProblem(det, block);
      if (problem) {
        recordRefusal(p, o, 'message.decrypt', account.id, args, 'invalid_argument');
        throw new MailError('invalid_argument', `${problem}.`);
      }
      return decrypting(p, account, o, args, det, (prep, d) => pgp.decryptRaw(prep, mail, det, block, d));
    },

    async getRaw(p, accountId, messageId, o) {
      const ref = decodeMessageId(messageId);
      const args = { message: messageId };
      const account = auditedGate(p, accountId, 'read', 'read', o, 'message.raw', args);
      const h = beginAudit(p, o, 'message.raw', account.id, args);
      try {
        const raw = await onConnection(account, 'getRaw', 'read', o, b => b.fetchRaw(ref, cfg.maxMessageBytes), ref.folder);
        h.done('ok');
        const result: BinaryResult = { bytes: raw.raw, content_type: 'message/rfc822', filename: null, sha256: sha256Hex(raw.raw) };
        return result;
      } catch (e) {
        h.done('error', asMailError(e).code);
        throw e;
      }
    },

    async getAttachment(p, accountId, messageId, index, opts, o) {
      const ref = decodeMessageId(messageId);
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > MAX_ATTACHMENT_INDEX) {
        throw new MailError('invalid_argument', 'The attachment index is not valid.');
      }
      if (opts?.decrypt === true) {
        const args = { message: messageId, part: 'attachment', index };
        const account = decryptGate(p, accountId, o, args);
        const raw = await onConnection(account, 'getAttachment', 'read', o, b => b.fetchRaw(ref, cfg.maxMessageBytes), ref.folder);
        const mail = await parseMail(raw.raw, false);
        const det = pgp.detectPgp(mail);
        if (!det.encrypted) {
          recordRefusal(p, o, 'message.decrypt', account.id, args, 'not_encrypted');
          throw new MailError('not_encrypted', 'The message is not PGP-encrypted.');
        }
        return decrypting(p, account, o, args, det, (prep, d) => pgp.decryptAttachment(prep, mail, det, index, d));
      }
      const args = { message: messageId, index };
      const account = auditedGate(p, accountId, 'read', 'read', o, 'message.attachment', args);
      const h = beginAudit(p, o, 'message.attachment', account.id, args);
      try {
        const raw = await onConnection(account, 'getAttachment', 'read', o, b => b.fetchRaw(ref, cfg.maxMessageBytes), ref.folder);
        const result = await extractAttachment(raw.raw, index);
        h.done('ok');
        return result;
      } catch (e) {
        h.done('error', asMailError(e).code);
        throw e;
      }
    },

    async move(p, accountId, messageId, destination, expectMessageId, o) {
      const ref = decodeMessageId(messageId);
      checkFolderPath(destination, 'destination');
      if (destination === ref.folder) throw new MailError('invalid_argument', 'The destination is the folder the message is already in.');
      const expect = checkExpect(expectMessageId);
      const args = { message: messageId, destination };
      const account = auditedGate(p, accountId, 'write', 'write', o, 'message.move', args);
      const out = await messageWrite(p, account, 'move', 'message.move', ref, args, expect, o, b => b.move(ref, destination));
      const result: WriteResult = { ok: true, new_id: out ? encodeMessageId(out) : null };
      return result;
    },

    async copy(p, accountId, messageId, destination, expectMessageId, o) {
      const ref = decodeMessageId(messageId);
      checkFolderPath(destination, 'destination');
      const expect = checkExpect(expectMessageId);
      const args = { message: messageId, destination };
      const account = auditedGate(p, accountId, 'write', 'write', o, 'message.copy', args);
      const out = await messageWrite(p, account, 'copy', 'message.copy', ref, args, expect, o, b => b.copy(ref, destination));
      const result: WriteResult = { ok: true, new_id: out ? encodeMessageId(out) : null };
      return result;
    },

    async setFlags(p, accountId, messageId, add, remove, expectMessageId, o) {
      const ref = decodeMessageId(messageId);
      const addF = normalizeFlags(add);
      const removeF = normalizeFlags(remove);
      if (addF.length === 0 && removeF.length === 0) throw new MailError('invalid_argument', 'No flags to add or remove.');
      if (addF.some(f => removeF.includes(f))) throw new MailError('invalid_argument', 'A flag is both added and removed.');
      const expect = checkExpect(expectMessageId);
      const args = { message: messageId, add: addF, remove: removeF };
      const account = auditedGate(p, accountId, 'write', 'write', o, 'message.flags', args);
      await messageWrite(p, account, 'setFlags', 'message.flags', ref, args, expect, o, b => b.setFlags(ref, addF, removeF));
      const result: WriteResult = { ok: true, new_id: messageId };
      return result;
    },

    async prefixSubject(p, accountId, messageId, prefix, opts, o) {
      const ref = decodeMessageId(messageId);
      checkSubjectPrefix(prefix);
      const expect = checkExpect(opts?.expectMessageId);
      const expectSha = checkSha256(opts?.expectSha256, 'expect_sha256');
      const dryRun = opts?.dryRun === true;
      const action = 'message.subject_prefix';
      const args = { message: messageId, prefix };
      const account = auditedGate(p, accountId, 'write', 'write', o, action, args);
      return onConnection(account, dryRun ? 'prefixSubjectDryRun' : 'prefixSubject', 'write', o, async (b, d) => {
        const refuse = (code: ErrorCode, message: string): MailError => {
          recordRefusal(p, o, action, account.id, args, code);
          return new MailError(code, message);
        };
        const summary = await b.getSummary(ref);
        checkRef(ref, summary);
        try {
          assertSameMessage(summary, expect);
        } catch (e) {
          recordRefusal(p, o, action, account.id, args, 'message_changed');
          throw e;
        }
        // Asked before anything is read or stored, on a dry run too: a caller learns it before it plans the change.
        if (!b.capabilities().some(c => c.toUpperCase() === 'UIDPLUS')) {
          throw refuse('mailbox_refused', 'The mailbox server does not support UIDPLUS; the original could not be removed without expunging other messages. Nothing was changed.');
        }
        const raw = await b.fetchRaw(ref, cfg.maxMessageBytes);
        const out = prefixSubject(raw.raw, prefix);
        const base = { ok: true as const, dry_run: dryRun, folder: ref.folder, uidvalidity: ref.uidvalidity };
        if (!out.changed) {
          // Already there: nothing to write, nothing to audit. The message keeps its id.
          const same: SubjectPrefixResult = { ...base, changed: false, new_id: messageId, uid: ref.uid, size: raw.size, sha256: sha256Hex(raw.raw), recovered: false };
          return same;
        }
        if (out.raw.length > cfg.maxMessageBytes) throw refuse('too_large', 'The changed message would be larger than the configured limit.');
        const sha256 = sha256Hex(out.raw);
        if (expectSha !== undefined && expectSha !== sha256) {
          throw refuse('conflict', 'The changed message would not be the expected one (expect_sha256 differs); nothing was done.');
        }
        if (dryRun) {
          const planned: SubjectPrefixResult = { ...base, changed: true, new_id: null, uid: null, size: out.raw.length, sha256, recovered: false };
          return planned;
        }
        d.throwIfFired();
        const h = beginAudit(p, o, action, account.id, args);
        try {
          const res = await b.replace(ref, out.raw);
          h.done('ok');
          log.mail.info('message replaced with a subject prefix', { account: account.id, uid: ref.uid, new_uid: res.ref.uid, recovered: res.recovered });
          const done: SubjectPrefixResult = { ...base, changed: true, new_id: encodeMessageId(res.ref), uidvalidity: res.ref.uidvalidity, uid: res.ref.uid, size: res.size, sha256, recovered: res.recovered };
          return done;
        } catch (e) {
          h.done('error', d.fired ? 'timeout' : asMailError(e).code);
          throw e;
        }
      }, ref.folder);
    },

    async folderStatus(p, accountId, folder, o) {
      checkFolderPath(folder);
      const account = gate(p, accountId, 'read', 'read');
      return onConnection(account, 'folderStatus', 'read', o, b => b.folderStatus(folder), folder);
    },

    async listSince(p, accountId, folder, afterUid, limit, headers, o) {
      checkFolderPath(folder);
      if (typeof afterUid !== 'number' || !Number.isInteger(afterUid) || afterUid < 0 || afterUid > 0xffff_ffff) {
        throw new MailError('invalid_argument', 'afterUid is not valid.');
      }
      const n = clampLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_SINCE_LIMIT);
      const names = checkHeaderNames(headers ?? []);
      const account = gate(p, accountId, 'read', 'read');
      const res = await onConnection(account, 'listSince', 'read', o, b => b.listSince(folder, afterUid, n, names), folder);
      return res.messages.filter(m => m.ref.uid > afterUid).slice(0, n).map(m => ({ ...withId(m), headers: m.headers }));
    },

    connectionStates() {
      const out: Record<string, ConnectionState> = {};
      for (const id of new Set([...slots.keys(), ...health.keys()])) {
        const s = slots.get(id);
        const hh = health.get(id);
        out[id] = {
          connected: s ? s.connected() : false, last_used_at: s && s.lastUsedAt !== null ? new Date(s.lastUsedAt).toISOString() : null,
          consecutive_failures: hh?.failures ?? 0, last_error_code: hh?.code ?? null, last_error_at: hh?.errorAt ?? null, last_ok_at: hh?.okAt ?? null,
        };
      }
      return out;
    },

    async drop(accountId) {
      const s = slots.get(accountId);
      lastOkNote.delete(accountId);
      if (!s) return;
      await closeWithGrace(s);
      if (!accounts.get(accountId)) slots.delete(accountId);
    },

    async close() {
      closed = true;
      await Promise.all([...slots.values()].map(closeWithGrace));
      slots.clear();
    },
  };

  async function closeWithGrace(s: AccountSlot): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>(r => { timer = setTimeout(r, CLOSE_GRACE_MS); timer.unref(); });
    await Promise.race([s.lock(() => s.closeBackend()), grace]);
    if (timer) clearTimeout(timer);
    await s.closeBackend();
  }

  return service;
}

/** Validates and canonicalises a list / search query (exported for the routes' tests). */
export function normalizeQuery(query: Partial<MessageQuery> | undefined): MessageQuery {
  const qq = query ?? {};
  const folder = checkFolderPath(qq.folder === undefined || qq.folder === null || qq.folder === '' ? 'INBOX' : qq.folder);
  const q: MessageQuery = { folder, limit: clampLimit(qq.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT) };
  if (qq.before_uid !== undefined && qq.before_uid !== null) q.before_uid = checkUid(qq.before_uid, 'before_uid');
  if (qq.after_uid !== undefined && qq.after_uid !== null) {
    // 0 = from the start of the folder (ascending mode); the cursor never goes together with before_uid.
    q.after_uid = qq.after_uid === 0 ? 0 : checkUid(qq.after_uid, 'after_uid');
    if (q.before_uid !== undefined) throw new MailError('invalid_argument', 'after_uid and before_uid cannot be combined.');
  }
  if (qq.unseen === true) q.unseen = true;
  if (qq.flagged === true) q.flagged = true;
  const from = checkSearchTerm(qq.from); if (from !== undefined) q.from = from;
  const to = checkSearchTerm(qq.to); if (to !== undefined) q.to = to;
  const subject = checkSearchTerm(qq.subject); if (subject !== undefined) q.subject = subject;
  const text = checkSearchTerm(qq.text); if (text !== undefined) q.text = text;
  const since = isoDay(checkSearchDate(qq.since)); if (since !== undefined) q.since = since;
  const before = isoDay(checkSearchDate(qq.before)); if (before !== undefined) q.before = before;
  if (qq.message_id !== undefined && qq.message_id !== null && qq.message_id !== '') {
    const mid = checkSearchTerm(qq.message_id);
    const norm = normalizeMessageId(mid);
    if (norm === null) throw new MailError('invalid_argument', 'message_id is not a valid Message-ID.');
    q.message_id = norm;
  }
  return q;
}
