/**
 * get_message: one parsed message. Every sender-written value (subject, addresses, Message-ID, text, html, header
 * values, attachment file names) sits under `untrusted`. The body is clipped by MailService at
 * MAILMANAGER_TEXT_CLIP_CHARS and, when the whole reply would pass the reply budget, clipped further here; either
 * way `text_truncated: true` says so (`text_clipped_for` names why).
 */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { addresses, bytesOf, clipUtf8, jsonBytes } from '../../mcp/reply.js';
import { UNTRUSTED_NOTE } from '../../mcp/untrusted.js';
import { accountArg, messageIdArg } from '../shared.js';

/** Room kept free under the budget for the JSON-RPC envelope and late fields. */
const SLACK = 512;

export const getMessage = defineTool({
  name: 'get_message',
  title: 'Get a message',
  description: 'One message by its opaque id (from search_messages): envelope fields, flags, attachments (index, content_type, '
    + 'size, sha256, inline), and under `untrusted` the subject, from / to / cc / reply_to, message_id, the plain text body '
    + '(html and all headers only on request), and the attachment file names. ' + UNTRUSTED_NOTE + ' '
    + 'The body is clipped to fit the reply (text_truncated: true when it was). `pgp` says whether the message is PGP-encrypted '
    + '(kind, recipient key_ids, can_decrypt); this tool never decrypts (get_message_decrypted, group decrypt) and signatures are '
    + 'never verified. Args: account, message_id, include_html?, include_headers?',
  input: z.object({
    account: accountArg,
    message_id: messageIdArg,
    include_html: z.boolean().optional().describe('Also return the HTML part, as text (never rendered).'),
    include_headers: z.boolean().optional().describe('Also return every header (lower-case name → values).'),
  }),
  group: 'mail',
  kind: 'read',
  handler: async (ctx, args) => {
    const m = await ctx.deps.mail.getMessage(ctx.principal, args.account, args.message_id, { html: args.include_html === true, headers: args.include_headers === true }, ctx.call);
    const untrusted: Record<string, unknown> = {
      subject: m.subject,
      from: addresses(m.from),
      to: addresses(m.to),
      cc: addresses(m.cc),
      message_id: m.message_id,
      text: m.text,
      ...(m.html !== undefined ? { html: m.html } : {}),
      ...(m.headers !== undefined ? { headers: m.headers } : {}),
      attachment_filenames: m.attachments.map(a => ({ index: a.index, filename: a.filename })),
    };
    const out: Record<string, unknown> = {
      account: args.account,
      id: m.id,
      folder: m.ref.folder,
      received_at: m.received_at,
      date: m.date,
      size: m.size,
      flags: m.flags,
      seen: m.seen,
      flagged: m.flagged,
      text_truncated: m.text_truncated,
      ...(m.html !== undefined ? { html_truncated: m.html_truncated ?? false } : {}),
      attachments: m.attachments.map(a => ({ index: a.index, content_type: a.content_type, size: a.size, sha256: a.sha256, inline: a.inline })),
      pgp: { encrypted: m.pgp.encrypted, kind: m.pgp.kind, key_ids: m.pgp.key_ids, can_decrypt: m.pgp.can_decrypt, signed: m.pgp.signed, signature: m.pgp.signature },
      untrusted,
    };
    const clippedFor: string[] = [];
    if (m.text_truncated) clippedFor.push('text_clip_chars');
    const budget = ctx.budgetBytes - SLACK;
    const over = (): number => bytesOf(out) - budget;
    // 1. headers go first (the model asked for them, but the body matters more); say so
    if (over() > 0 && untrusted.headers !== undefined) {
      delete untrusted.headers;
      out.headers_omitted = 'reply_budget';
    }
    // 2. then the HTML, then the text: clipped to what is left
    for (const key of ['html', 'text'] as const) {
      const excess = over();
      if (excess <= 0) break;
      const value = untrusted[key];
      if (typeof value !== 'string') continue;
      const keep = Math.max(0, jsonBytes(value) - excess - 64);
      // jsonBytes counts escapes; clip on raw bytes conservatively, then shrink until it fits
      let clipped = clipUtf8(value, keep);
      while (clipped.length && jsonBytes(clipped) > keep) clipped = clipUtf8(clipped, Math.floor(Buffer.byteLength(clipped) * 0.9));
      untrusted[key] = clipped;
      if (key === 'text') { out.text_truncated = true; clippedFor.push('reply_budget'); } else out.html_truncated = true;
    }
    if (clippedFor.length) out.text_clipped_for = clippedFor;
    ctx.log.debug('message read', { account: args.account, size: m.size, attachments: m.attachments.length, clipped: clippedFor.length > 0 });
    return out;
  },
});
