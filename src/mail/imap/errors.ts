/**
 * The ONE place an imapflow error is classified, from the error OBJECT (`authenticationFailed`, `tlsFailed`,
 * `code`, `serverResponseCode`, `responseStatus`, `mailboxMissing`), never from its message text. Every result is
 * a MailError with FIXED text; the original stays as `cause`. Open failures carry their stage (StagedMailError).
 */
import { MailError, isMailError, type ErrorCode } from '../../types.js';
import { StagedMailError, type OpenStage } from '../errors.js';

/** Node / imapflow codes that mean "the connection or server is unavailable right now". */
const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'EADDRNOTAVAIL',
  'NoConnection', 'EConnectionClosed', 'ClosedAfterConnectText', 'ClosedAfterConnectTLS', 'StateLogout', 'ETHROTTLE',
  'UnexpectedTag', 'MissingTag', 'InvalidResponse', 'InvalidSearchResponse', 'ResponseProcessingFailed',
  'MAX_IMAP_NESTING_REACHED', 'LineTooLarge', 'TooManyTokens', 'BodyStructureTooLarge', 'TooManyResponses',
  'COMPRESS_TRAILING_DATA', 'DownloadIncomplete', 'PollFailed',
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT', 'LockTimeout']);
const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED',
  'CERT_REJECTED', 'HOSTNAME_MISMATCH', 'STARTTLS_INJECTION', 'EPROTO',
]);
const TOO_LARGE_CODES = new Set(['LiteralTooLarge', 'ResponseTooLarge', 'DownloadOverflow', 'MessageLimitExceeded']);
const REFUSED_CODES = new Set(['MissingServerExtension', 'UidOnlyNotSupported', 'UidRequired', 'PartialOperation', 'AppendFlagsRejected']);
const INVALID_CODES = new Set(['InvalidSequenceSet', 'InvalidSearchQuery', 'InvalidStringValue', 'InvalidTokenValue', 'InvalidTextValue', 'InvalidMessageContent']);

interface ImapFlowErrorShape {
  code?: unknown;
  authenticationFailed?: unknown;
  tlsFailed?: unknown;
  serverResponseCode?: unknown;
  responseStatus?: unknown;
  mailboxMissing?: unknown;
}

const TEXT: Record<string, string> = {
  auth: 'The mailbox server refused the login.',
  tls: 'The TLS connection to the mailbox server failed (certificate or handshake).',
  timeout: 'The mailbox server did not answer in time.',
  unavailable: 'The mailbox server is not reachable or closed the connection.',
  too_large: 'The message is larger than the configured limit.',
  folder: 'The folder does not exist on the mailbox server.',
  exists: 'The folder already exists.',
  refused: 'The mailbox server refused the operation.',
  invalid: 'The request could not be expressed as an IMAP command.',
  quota: 'The mailbox server refused the operation: the mailbox is over its quota.',
  internal: 'Internal error in the IMAP layer.',
};

function make(code: ErrorCode, text: string, cause: unknown, stage: OpenStage | null, retryable?: boolean): MailError {
  const opts = retryable === undefined ? { cause } : { cause, retryable };
  return stage ? new StagedMailError(code, text, stage, opts) : new MailError(code, text, opts);
}

/**
 * Map ANY thrown value to one MailError. `opening` = the failure happened while connecting / logging in (the
 * error then carries a stage for testAccount).
 */
export function classifyImapError(err: unknown, opts: { opening?: boolean } = {}): MailError {
  if (isMailError(err)) return err;
  const opening = opts.opening === true;
  const e = (err && typeof err === 'object' ? err : {}) as ImapFlowErrorShape;
  const code = typeof e.code === 'string' ? e.code : '';
  const src = typeof e.serverResponseCode === 'string' ? e.serverResponseCode.toUpperCase() : '';
  const status = typeof e.responseStatus === 'string' ? e.responseStatus.toUpperCase() : '';

  if (e.authenticationFailed === true || src === 'AUTHENTICATIONFAILED' || src === 'AUTHORIZATIONFAILED' || src === 'EXPIRED' || src === 'PRIVACYREQUIRED') {
    return make('mailbox_auth_failed', TEXT.auth, err, opening ? 'login' : null);
  }
  if (e.tlsFailed === true || code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || TLS_CODES.has(code)) {
    return make('mailbox_unavailable', TEXT.tls, err, opening ? 'tls' : null, false);
  }
  if (TOO_LARGE_CODES.has(code)) return make('too_large', TEXT.too_large, err, null);
  if (TIMEOUT_CODES.has(code)) return make('timeout', TEXT.timeout, err, opening ? 'connect' : null);
  if (UNAVAILABLE_CODES.has(code) || code.startsWith('ParserError') || src === 'UNAVAILABLE') {
    return make('mailbox_unavailable', TEXT.unavailable, err, opening ? 'connect' : null);
  }
  if (e.mailboxMissing === true || code === 'NotFound' || src === 'NONEXISTENT' || src === 'TRYCREATE') {
    return make('folder_not_found', TEXT.folder, err, null);
  }
  if (src === 'ALREADYEXISTS') return make('conflict', TEXT.exists, err, null);
  if (src === 'OVERQUOTA' || src === 'LIMIT') return make('mailbox_refused', TEXT.quota, err, null);
  if (INVALID_CODES.has(code)) return make('invalid_argument', TEXT.invalid, err, null);
  if (REFUSED_CODES.has(code) || status === 'NO' || status === 'BAD' || src !== '') {
    return make('mailbox_refused', TEXT.refused, err, opening ? 'login' : null);
  }
  // A Node socket error we do not list, or an unknown imapflow code: the connection is not to be trusted.
  if (code !== '') return make('mailbox_unavailable', TEXT.unavailable, err, opening ? 'connect' : null);
  return make('internal', TEXT.internal, err, opening ? 'connect' : null);
}
