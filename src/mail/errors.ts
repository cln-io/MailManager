/**
 * Mail-layer error helpers shared by the service, the IMAP backend and the tests' fake backend.
 *
 * `StagedMailError` is a MailError that also says which stage of opening a connection failed (credential,
 * connect, tls, login, list), so `testAccount` can report it without reading any message text.
 */
import { MailError, isMailError, type AccountTestResult, type ErrorCode } from '../types.js';

export type OpenStage = Exclude<AccountTestResult['stage'], null>;

export class StagedMailError extends MailError {
  constructor(code: ErrorCode, message: string, readonly stage: OpenStage, options?: { cause?: unknown; retryable?: boolean }) {
    super(code, message, options);
    this.name = 'MailError';
  }
}

/** The stage an open failure belongs to: the error's own, else derived from its code. */
export function stageOfOpenError(e: unknown): OpenStage {
  if (e instanceof StagedMailError) return e.stage;
  const code = isMailError(e) ? e.code : 'internal';
  switch (code) {
    case 'no_credential': return 'credential';
    case 'mailbox_auth_failed':
    case 'mailbox_refused': return 'login';
    case 'not_configured': return 'tls';
    default: return 'connect';
  }
}

/** Any thrown value as a MailError (non-MailErrors become `internal`, original kept as cause). */
export function asMailError(e: unknown): MailError {
  if (isMailError(e)) return e;
  return new MailError('internal', 'Internal error in the mail layer.', { cause: e });
}

/**
 * A short, log-safe code of an error's cause chain (`ECONNREFUSED`, `NoConnection`, …): only identifier-shaped
 * strings, never message text (which may echo server replies, folder names or mail content).
 */
export function causeCode(e: unknown): string | null {
  let cur: unknown = e;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    const c = (cur as { code?: unknown }).code;
    if (!isMailError(cur) && typeof c === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(c)) return c;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}
