import { describe, it, expect } from '@jest/globals';
import { classifyImapError } from '../../src/mail/imap/errors.js';
import { StagedMailError, stageOfOpenError } from '../../src/mail/errors.js';
import { MailError } from '../../src/types.js';

function err(props: Record<string, unknown>, message = 'NO [NONEXISTENT] Mailbox "Secret Folder" for bob@example.test'): Error {
  return Object.assign(new Error(message), props);
}

describe('classifyImapError', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['authentication flag', { authenticationFailed: true }, 'mailbox_auth_failed'],
    ['AUTHENTICATIONFAILED code', { serverResponseCode: 'AUTHENTICATIONFAILED', responseStatus: 'NO' }, 'mailbox_auth_failed'],
    ['tls flag', { tlsFailed: true }, 'mailbox_unavailable'],
    ['self-signed cert', { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'mailbox_unavailable'],
    ['ERR_TLS_*', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'mailbox_unavailable'],
    ['refused', { code: 'ECONNREFUSED' }, 'mailbox_unavailable'],
    ['no connection', { code: 'NoConnection' }, 'mailbox_unavailable'],
    ['closed', { code: 'EConnectionClosed' }, 'mailbox_unavailable'],
    ['parser error', { code: 'ParserError11' }, 'mailbox_unavailable'],
    ['throttle', { code: 'ETHROTTLE' }, 'mailbox_unavailable'],
    ['connect timeout', { code: 'CONNECT_TIMEOUT' }, 'timeout'],
    ['greeting timeout', { code: 'GREETING_TIMEOUT' }, 'timeout'],
    ['socket timeout', { code: 'ETIMEOUT' }, 'timeout'],
    ['literal too large', { code: 'LiteralTooLarge', literalSize: 99_999_999 }, 'too_large'],
    ['response too large', { code: 'ResponseTooLarge' }, 'too_large'],
    ['mailbox missing', { mailboxMissing: true }, 'folder_not_found'],
    ['NotFound (status probe)', { code: 'NotFound' }, 'folder_not_found'],
    ['NONEXISTENT', { serverResponseCode: 'NONEXISTENT', responseStatus: 'NO' }, 'folder_not_found'],
    ['TRYCREATE', { serverResponseCode: 'TRYCREATE', responseStatus: 'NO' }, 'folder_not_found'],
    ['ALREADYEXISTS', { serverResponseCode: 'ALREADYEXISTS', responseStatus: 'NO' }, 'conflict'],
    ['OVERQUOTA', { serverResponseCode: 'OVERQUOTA', responseStatus: 'NO' }, 'mailbox_refused'],
    ['plain NO', { responseStatus: 'NO' }, 'mailbox_refused'],
    ['BAD', { responseStatus: 'BAD' }, 'mailbox_refused'],
    ['missing extension', { code: 'MissingServerExtension' }, 'mailbox_refused'],
    ['invalid sequence', { code: 'InvalidSequenceSet' }, 'invalid_argument'],
    ['unknown socket code', { code: 'ESOMETHINGNEW' }, 'mailbox_unavailable'],
    ['no code at all', {}, 'internal'],
  ];

  it.each(cases)('%s → %s', (_name, props, code) => {
    const original = err(props);
    const out = classifyImapError(original);
    expect(out).toBeInstanceOf(MailError);
    expect(out.code).toBe(code);
    expect(out.cause).toBe(original);
  });

  it('never copies server text into the message', () => {
    for (const [, props] of cases) {
      const out = classifyImapError(err(props));
      expect(out.message).not.toMatch(/Secret Folder|bob@example\.test|NONEXISTENT/);
    }
  });

  it('classifies non-objects as internal', () => {
    expect(classifyImapError('boom').code).toBe('internal');
    expect(classifyImapError(null).code).toBe('internal');
    expect(classifyImapError(undefined).code).toBe('internal');
  });

  it('passes MailErrors through unchanged', () => {
    const m = new MailError('message_not_found', 'x');
    expect(classifyImapError(m)).toBe(m);
  });

  it('marks retryable only for transient failures', () => {
    expect(classifyImapError(err({ code: 'ECONNRESET' })).retryable).toBe(true);
    expect(classifyImapError(err({ tlsFailed: true })).retryable).toBe(false);
    expect(classifyImapError(err({ authenticationFailed: true })).retryable).toBe(false);
  });

  it('carries the open stage when the failure happened while connecting', () => {
    const at = (props: Record<string, unknown>): string => stageOfOpenError(classifyImapError(err(props), { opening: true }));
    expect(at({ authenticationFailed: true })).toBe('login');
    expect(at({ tlsFailed: true })).toBe('tls');
    expect(at({ code: 'ECONNREFUSED' })).toBe('connect');
    expect(at({ code: 'GREETING_TIMEOUT' })).toBe('connect');
    expect(classifyImapError(err({ tlsFailed: true }), { opening: true })).toBeInstanceOf(StagedMailError);
    expect(classifyImapError(err({ tlsFailed: true }))).not.toBeInstanceOf(StagedMailError);
  });

  it('derives a stage from the code for unstaged errors', () => {
    expect(stageOfOpenError(new MailError('no_credential', 'x'))).toBe('credential');
    expect(stageOfOpenError(new MailError('mailbox_auth_failed', 'x'))).toBe('login');
    expect(stageOfOpenError(new MailError('not_configured', 'x'))).toBe('tls');
    expect(stageOfOpenError(new MailError('timeout', 'x'))).toBe('connect');
  });
});
