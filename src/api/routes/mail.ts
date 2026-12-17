/**
 * Folders and messages (docs/SCOPE.md §4, §6). Every call goes through MailService, which checks the account,
 * the caller's access, the write switches and audits writes and downloads; this file only validates input,
 * checks the route's role and shapes the reply.
 *
 * PGP (SCOPE §17): `?decrypt=true` on a message or an attachment, and GET …/decrypted (the decrypted MIME entity or
 * text); MailService gates, audits and bounds every decryption.
 *
 * Downloads (raw message, attachment, decrypted) are always `Content-Disposition: attachment` with nosniff; an attachment
 * is always served as application/octet-stream, so no browser renders sender-controlled HTML from this origin.
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import type { CallOptions, Deps, FolderStatus, MessageQuery } from '../../types.js';
import { MailError } from '../../types.js';
import { asyncRoute, parseBody, parseQuery, principalOf, q, requireRole, safeFilename, sendDownload } from '../http.js';
import { accountIdParam } from './accounts.js';

// eslint-disable-next-line no-control-regex
const FOLDER = z.string().min(1).max(1000).refine(s => !/[\u0000-\u001f\u007f]/.test(s), { message: 'control characters' });
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/).refine(s => !Number.isNaN(Date.parse(s)), { message: 'date' });
const FLAG = z.string().regex(/^\\?[A-Za-z0-9$_.-]{1,64}$/);
const MESSAGE_ID_HEADER = z.string().min(1).max(998);

export const folderListQuery = z.strictObject({ counts: q.bool().optional() });
export const folderCreateBody = z.strictObject({ path: FOLDER });
export const folderStatusQuery = z.strictObject({ folder: FOLDER.optional() });

export const messageListQuery = z.strictObject({
  folder: FOLDER.optional(),
  limit: q.int(1, 200).optional(),
  before_uid: q.int(1, 4_294_967_295).optional(),
  /** Ascending mode (docs/INTEGRATING.md, the pull flow): UIDs above this, oldest first; 0 = from the start. */
  after_uid: q.int(0, 4_294_967_295).optional(),
  unseen: q.bool().optional(),
  flagged: q.bool().optional(),
  from: q.text(500).optional(),
  to: q.text(500).optional(),
  subject: q.text(500).optional(),
  text: q.text(500).optional(),
  since: DATE.optional(),
  before: DATE.optional(),
  message_id: MESSAGE_ID_HEADER.optional(),
});

export const messageGetQuery = z.strictObject({
  include: z.string().max(100).optional().transform((v, ctx) => {
    const parts = (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (parts.some(p => p !== 'html' && p !== 'headers')) {
      ctx.addIssue({ code: 'custom', message: 'include takes html, headers' });
      return z.NEVER;
    }
    return { html: parts.includes('html'), headers: parts.includes('headers') };
  }),
  /** PGP (SCOPE §17): text / html / attachments decrypted; audited; 403 pgp_disabled while PGP is off. */
  decrypt: q.bool().optional(),
});

export const attachmentGetQuery = z.strictObject({ decrypt: q.bool().optional() });

export const decryptedGetQuery = z.strictObject({ block: q.int(0, 1000).optional() });

export const moveBody = z.strictObject({ destination: FOLDER, expect_message_id: MESSAGE_ID_HEADER.optional() });
export const flagsBody = z.strictObject({
  add: z.array(FLAG).max(50).default([]),
  remove: z.array(FLAG).max(50).default([]),
  expect_message_id: MESSAGE_ID_HEADER.optional(),
}).refine(v => v.add.length + v.remove.length > 0, { message: 'add or remove at least one flag', path: ['add'] });

export const subjectPrefixBody = z.strictObject({
  /** Checked again (printable, no space at either end, not an encoded word) by MailService. */
  prefix: z.string().min(1).max(40),
  expect_message_id: MESSAGE_ID_HEADER.optional(),
  /** true: nothing is written; the reply says what the changed message would be. */
  dry_run: z.boolean().optional(),
  /** The `sha256` a dry run answered: the call is refused (409 conflict) when the change would give other bytes. */
  expect_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

/** An opaque message id has this shape (MailService decodes it; this only keeps junk out of the call). */
function messageIdParam(raw: unknown): string {
  const id = String(raw ?? '');
  if (!/^m_[A-Za-z0-9_-]{4,2048}$/.test(id)) throw new MailError('invalid_argument', 'invalid message id');
  return id;
}

function attachmentIndexParam(raw: unknown): number {
  const s = String(raw ?? '');
  if (!/^\d{1,4}$/.test(s)) throw new MailError('invalid_argument', 'invalid attachment index');
  return Number(s);
}

/** Aborts the mailbox call when the client goes away before the reply. */
function callOptions(req: Request, res: Response): CallOptions {
  const ctl = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ctl.abort(); });
  void req;
  return { via: 'rest', signal: ctl.signal };
}

export function registerMailRoutes(router: Router, deps: Deps): void {
  const { mail } = deps;

  router.get('/accounts/:id/folders', requireRole('read'), asyncRoute(async (req, res) => {
    const query = parseQuery(folderListQuery, req);
    const folders = await mail.listFolders(principalOf(res), accountIdParam(req.params.id), { counts: query.counts ?? false }, callOptions(req, res));
    res.json({ folders });
  }));

  // One STATUS of one folder (UIDVALIDITY, UIDNEXT, message count): the pull flow's cursor check (docs/INTEGRATING.md).
  // A query parameter, not a path segment: folder names carry the delimiter.
  router.get('/accounts/:id/folder-status', requireRole('read'), asyncRoute(async (req, res) => {
    const v = parseQuery(folderStatusQuery, req);
    const folder = v.folder ?? 'INBOX';
    const st = await mail.folderStatus(principalOf(res), accountIdParam(req.params.id), folder, callOptions(req, res));
    const reply: FolderStatus = { folder, uidvalidity: st.uidvalidity, uidnext: st.uidnext, messages: st.messages };
    res.json(reply);
  }));

  router.post('/accounts/:id/folders', requireRole('write'), asyncRoute(async (req, res) => {
    const body = parseBody(folderCreateBody, req);
    res.status(201).json(await mail.createFolder(principalOf(res), accountIdParam(req.params.id), body.path, callOptions(req, res)));
  }));

  router.get('/accounts/:id/messages', requireRole('read'), asyncRoute(async (req, res) => {
    const v = parseQuery(messageListQuery, req);
    const query: MessageQuery = {
      folder: v.folder ?? 'INBOX',
      limit: v.limit ?? 50,
      ...(v.before_uid !== undefined ? { before_uid: v.before_uid } : {}),
      ...(v.after_uid !== undefined ? { after_uid: v.after_uid } : {}),
      ...(v.unseen !== undefined ? { unseen: v.unseen } : {}),
      ...(v.flagged !== undefined ? { flagged: v.flagged } : {}),
      ...(v.from !== undefined ? { from: v.from } : {}),
      ...(v.to !== undefined ? { to: v.to } : {}),
      ...(v.subject !== undefined ? { subject: v.subject } : {}),
      ...(v.text !== undefined ? { text: v.text } : {}),
      ...(v.since !== undefined ? { since: v.since } : {}),
      ...(v.before !== undefined ? { before: v.before } : {}),
      ...(v.message_id !== undefined ? { message_id: v.message_id } : {}),
    };
    res.json(await mail.listMessages(principalOf(res), accountIdParam(req.params.id), query, callOptions(req, res)));
  }));

  router.get('/accounts/:id/messages/:mid', requireRole('read'), asyncRoute(async (req, res) => {
    const { include, decrypt } = parseQuery(messageGetQuery, req);
    if (decrypt === true) res.setHeader('Cache-Control', 'no-store');
    res.json(await mail.getMessage(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), { ...include, decrypt: decrypt === true }, callOptions(req, res)));
  }));

  router.get('/accounts/:id/messages/:mid/decrypted', requireRole('read'), asyncRoute(async (req, res) => {
    const { block } = parseQuery(decryptedGetQuery, req);
    const r = await mail.getDecryptedRaw(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), { block }, callOptions(req, res));
    sendDownload(res, r.bytes, r.content_type, r.filename ?? 'decrypted.bin', r.sha256);
  }));

  router.get('/accounts/:id/messages/:mid/raw', requireRole('read'), asyncRoute(async (req, res) => {
    const r = await mail.getRaw(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), callOptions(req, res));
    sendDownload(res, r.bytes, 'message/rfc822', 'message.eml', r.sha256);
  }));

  router.get('/accounts/:id/messages/:mid/attachments/:index', requireRole('read'), asyncRoute(async (req, res) => {
    const index = attachmentIndexParam(req.params.index);
    const { decrypt } = parseQuery(attachmentGetQuery, req);
    const r = await mail.getAttachment(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), index, { decrypt: decrypt === true }, callOptions(req, res));
    sendDownload(res, r.bytes, 'application/octet-stream', safeFilename(r.filename, `attachment-${index}.bin`), r.sha256);
  }));

  router.post('/accounts/:id/messages/:mid/move', requireRole('write'), asyncRoute(async (req, res) => {
    const body = parseBody(moveBody, req);
    res.json(await mail.move(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), body.destination, body.expect_message_id, callOptions(req, res)));
  }));

  router.post('/accounts/:id/messages/:mid/copy', requireRole('write'), asyncRoute(async (req, res) => {
    const body = parseBody(moveBody, req);
    res.json(await mail.copy(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), body.destination, body.expect_message_id, callOptions(req, res)));
  }));

  // Replaces the message in its folder by a copy whose Subject starts with the prefix (SCOPE §4 "Subject prefix").
  router.post('/accounts/:id/messages/:mid/subject-prefix', requireRole('write'), asyncRoute(async (req, res) => {
    const body = parseBody(subjectPrefixBody, req);
    res.json(await mail.prefixSubject(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), body.prefix, {
      expectMessageId: body.expect_message_id, dryRun: body.dry_run === true, expectSha256: body.expect_sha256,
    }, callOptions(req, res)));
  }));

  router.post('/accounts/:id/messages/:mid/flags', requireRole('write'), asyncRoute(async (req, res) => {
    const body = parseBody(flagsBody, req);
    res.json(await mail.setFlags(principalOf(res), accountIdParam(req.params.id), messageIdParam(req.params.mid), body.add, body.remove, body.expect_message_id, callOptions(req, res)));
  }));
}
