/**
 * Opaque message ids (docs/SCOPE.md §4): `m_` + base64url of the JSON array `[folder, uidvalidity, uid]`.
 *
 * An id is valid inside one account only. Decoding is strict: one canonical spelling per ref (the decoded value
 * is re-encoded and must give back the same string), bounded length, exact array shape, and the folder passes
 * the same check as every other folder path (validate.ts). Anything else is `invalid_argument` with fixed text.
 */
import { MailError, type MessageRef } from '../types.js';
import { folderPathProblem } from './validate.js';

const PREFIX = 'm_';
/** A 255-char folder JSON-escaped (\uXXXX = 6 bytes per char) plus two 32-bit numbers, base64url'd, fits well inside this. */
export const MAX_MESSAGE_ID_LENGTH = 4096;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const UINT32_MAX = 0xffff_ffff;

function isUid(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= UINT32_MAX;
}

export function encodeMessageId(ref: MessageRef): string {
  if (folderPathProblem(ref.folder) !== null || !isUid(ref.uidvalidity) || !isUid(ref.uid)) {
    throw new MailError('invalid_argument', 'The message reference is not valid.');
  }
  return PREFIX + Buffer.from(JSON.stringify([ref.folder, ref.uidvalidity, ref.uid]), 'utf8').toString('base64url');
}

function bad(cause?: unknown): MailError {
  return new MailError('invalid_argument', 'The message id is not valid.', cause === undefined ? undefined : { cause });
}

export function decodeMessageId(id: unknown): MessageRef {
  if (typeof id !== 'string' || id.length <= PREFIX.length || id.length > MAX_MESSAGE_ID_LENGTH || !id.startsWith(PREFIX)) throw bad();
  const body = id.slice(PREFIX.length);
  if (!BASE64URL.test(body)) throw bad();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (e) {
    throw bad(e);
  }
  if (!Array.isArray(value) || value.length !== 3) throw bad();
  const [folder, uidvalidity, uid] = value as unknown[];
  if (typeof folder !== 'string' || folderPathProblem(folder) !== null || !isUid(uidvalidity) || !isUid(uid)) throw bad();
  const ref: MessageRef = { folder, uidvalidity, uid };
  // One spelling per ref: no padding variants, no extra whitespace in the JSON, no lone surrogates.
  if (encodeMessageId(ref) !== id) throw bad();
  return ref;
}
