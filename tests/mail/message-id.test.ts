import { describe, it, expect } from '@jest/globals';
import { decodeMessageId, encodeMessageId, MAX_MESSAGE_ID_LENGTH } from '../../src/mail/message-id.js';
import { MailError } from '../../src/types.js';

function expectInvalid(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(MailError);
    expect((e as MailError).code).toBe('invalid_argument');
    return;
  }
  throw new Error('expected invalid_argument');
}

describe('message ids', () => {
  it('round-trips folder, uidvalidity and uid', () => {
    for (const ref of [
      { folder: 'INBOX', uidvalidity: 1, uid: 1 },
      { folder: 'Archive/2026/Q4', uidvalidity: 4_294_967_295, uid: 123_456 },
      { folder: 'Boîte d’envoi ✉', uidvalidity: 77, uid: 9 },
    ]) {
      const id = encodeMessageId(ref);
      expect(id).toMatch(/^m_[A-Za-z0-9_-]+$/);
      expect(decodeMessageId(id)).toEqual(ref);
    }
  });

  it('is base64url of the JSON triple', () => {
    const id = encodeMessageId({ folder: 'INBOX', uidvalidity: 5, uid: 7 });
    expect(JSON.parse(Buffer.from(id.slice(2), 'base64url').toString('utf8'))).toEqual(['INBOX', 5, 7]);
  });

  it('refuses everything that is not exactly one canonical id', () => {
    const enc = (v: unknown): string => `m_${Buffer.from(JSON.stringify(v)).toString('base64url')}`;
    const good = encodeMessageId({ folder: 'INBOX', uidvalidity: 5, uid: 7 });
    expectInvalid(() => decodeMessageId(undefined));
    expectInvalid(() => decodeMessageId(42));
    expectInvalid(() => decodeMessageId(''));
    expectInvalid(() => decodeMessageId('m_'));
    expectInvalid(() => decodeMessageId(good.slice(2)));
    expectInvalid(() => decodeMessageId(`x_${good.slice(2)}`));
    expectInvalid(() => decodeMessageId(`${good}=`));
    expectInvalid(() => decodeMessageId(`${good}!`));
    expectInvalid(() => decodeMessageId(`m_${'A'.repeat(MAX_MESSAGE_ID_LENGTH)}`));
    expectInvalid(() => decodeMessageId(`m_${Buffer.from('not json').toString('base64url')}`));
    expectInvalid(() => decodeMessageId(enc({ folder: 'INBOX' })));
    expectInvalid(() => decodeMessageId(enc(['INBOX', 5])));
    expectInvalid(() => decodeMessageId(enc(['INBOX', 5, 7, 8])));
    expectInvalid(() => decodeMessageId(enc(['INBOX', '5', 7])));
    expectInvalid(() => decodeMessageId(enc(['INBOX', 5, 0])));
    expectInvalid(() => decodeMessageId(enc(['INBOX', 5, -1])));
    expectInvalid(() => decodeMessageId(enc(['INBOX', 5, 1.5])));
    expectInvalid(() => decodeMessageId(enc(['INBOX', 2 ** 32, 1])));
    expectInvalid(() => decodeMessageId(enc(['', 5, 1])));
    expectInvalid(() => decodeMessageId(enc(['IN\nBOX', 5, 1])));
    expectInvalid(() => decodeMessageId(enc(['x'.repeat(256), 5, 1])));
    // Same triple, non-canonical JSON spelling.
    expectInvalid(() => decodeMessageId(`m_${Buffer.from('[ "INBOX", 5, 7 ]').toString('base64url')}`));
  });

  it('never echoes the input in the error text', () => {
    try {
      decodeMessageId('m_c2VjcmV0LWZvbGRlcg');
    } catch (e) {
      expect((e as Error).message).not.toContain('c2VjcmV0');
    }
  });

  it('refuses to encode an invalid ref', () => {
    expectInvalid(() => encodeMessageId({ folder: '', uidvalidity: 1, uid: 1 }));
    expectInvalid(() => encodeMessageId({ folder: 'INBOX', uidvalidity: 0, uid: 1 }));
  });
});
