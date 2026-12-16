/** Byte replies of the downloads group: base64 under `untrusted`, refused as too_large when over the reply budget. */
import { MailError, type BinaryResult } from '../../types.js';

/** Room kept free under the budget for the other reply fields and the JSON-RPC envelope. */
const SLACK = 1024;

export function bytesReply(r: BinaryResult, budgetBytes: number, extra: Record<string, unknown>): Record<string, unknown> {
  const b64Len = Math.ceil(r.bytes.length / 3) * 4;
  const fileLen = Buffer.byteLength(JSON.stringify(r.filename ?? ''));
  if (b64Len + fileLen + SLACK > budgetBytes) {
    throw new MailError('too_large', `the content (${r.bytes.length} bytes) does not fit the reply budget of this endpoint (MAILMANAGER_MCP_REPLY_BUDGET_BYTES); fetch it over the REST API instead`);
  }
  return {
    ...extra,
    content_type: r.content_type,
    size: r.bytes.length,
    sha256: r.sha256,
    encoding: 'base64',
    untrusted: { filename: r.filename, data_base64: r.bytes.toString('base64') },
  };
}
