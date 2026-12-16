/**
 * RFC 5322 messages for seeding the integration server. Built by the same builder as the fake mailboxes
 * (buildRfc5322, tests/helpers/fake-mail.ts), so the two layers see the same bytes. Every name, address and
 * domain is a placeholder (*.example.test); the privacy suite checks none of them reaches a log line.
 */
import crypto from 'node:crypto';
import { buildRfc5322, type FakeMessageInput } from '../../helpers/fake-mail.js';

let seq = 0;

export interface Built { raw: Buffer; messageId: string; subject: string }

/** A message with a unique Message-ID (`<it-<n>.<hex>@it.example.test>` unless `messageId` is given). */
export function build(input: Partial<FakeMessageInput> & { messageId?: string; date?: Date } = {}): Built {
  const n = ++seq;
  const messageId = input.messageId ?? `<it-${n}.${crypto.randomBytes(4).toString('hex')}@it.example.test>`;
  const subject = input.subject ?? `Integration message ${n}`;
  const msg: FakeMessageInput = {
    from: input.from ?? 'Sender Person <sender@sender.example.test>',
    to: input.to ?? 'shared@it.example.test',
    subject,
    text: input.text ?? `Body of integration message ${n}.`,
    ...(input.cc !== undefined ? { cc: input.cc } : {}),
    ...(input.html !== undefined ? { html: input.html } : {}),
    ...(input.headers !== undefined ? { headers: input.headers } : {}),
    ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
  };
  const date = input.date ?? new Date();
  return { raw: buildRfc5322(msg, messageId, date), messageId, subject };
}

/** A plain text message of about `bytes` bytes (base64 body), for the size cap tests. */
export function sized(bytes: number, input: Parameters<typeof build>[0] = {}): Built {
  // base64 grows 4/3 plus a CRLF per 76 chars; aim a little under and let the header take the rest.
  const body = 'x'.repeat(Math.max(0, Math.floor(bytes * 0.73) - 600));
  return build({ ...input, text: body });
}
