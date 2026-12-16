/**
 * PGP off (the default): detection still works (no library needed), every decrypt path answers pgp_disabled, and the
 * PGP library is never loaded into the process — this file never imports it, and the seam's own flag stays false.
 */
import { describe, it, expect } from '@jest/globals';
import { MailError, type ErrorCode } from '../../src/types.js';
import { pgpLibraryLoaded } from '../../src/mail/pgp/lib.js';
import { pgpMimeEnvelope } from '../helpers/pgp-envelope.js';
import { makeAccount, READ, rig } from '../mail/support.js';
import { FAKE_KEY_ID, fakeArmoredMessage } from './fake-ciphertext.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MailError); return (e as MailError).code; }
  throw new Error('expected a MailError');
}

describe('PGP off', () => {
  it('detects, refuses every decryption, never loads the library', async () => {
    const material = [{ status: 'found' as const, privateKey: 'not a key', passphrase: null }];
    const r = rig({ mail: { pgp: { enabled: false, maxDecryptedBytes: 1 << 20, keyCount: () => 1, resolveKeys: () => material } }, accounts: [makeAccount('soc')] });
    r.fake.addMessage('soc', 'INBOX', pgpMimeEnvelope(fakeArmoredMessage()));
    r.fake.addMessage('soc', 'INBOX', { from: 'a@pgp.example.test', subject: 'inline', text: `hi\n${fakeArmoredMessage()}` });
    const [mime, inline] = r.fake.messages('soc', 'INBOX').map(m => `m_${Buffer.from(JSON.stringify([m.ref.folder, m.ref.uidvalidity, m.ref.uid])).toString('base64url')}`);
    expect((await r.mail.getMessage(READ, 'soc', mime, {})).pgp).toEqual({ encrypted: true, kind: 'mime', key_ids: [FAKE_KEY_ID], can_decrypt: false, decrypted: false, coverage: 'none', signed: false, signature: 'not_checked' });
    expect((await r.mail.getMessage(READ, 'soc', inline, {})).pgp).toMatchObject({ encrypted: true, kind: 'inline', key_ids: [FAKE_KEY_ID] });
    expect(await code(r.mail.getMessage(READ, 'soc', mime, { decrypt: true }))).toBe('pgp_disabled');
    expect(await code(r.mail.getAttachment(READ, 'soc', mime, 0, { decrypt: true }))).toBe('pgp_disabled');
    expect(await code(r.mail.getDecryptedRaw(READ, 'soc', inline))).toBe('pgp_disabled');
    expect(pgpLibraryLoaded()).toBe(false);
  });
});
