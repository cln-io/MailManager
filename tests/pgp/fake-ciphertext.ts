/**
 * A syntactically valid OpenPGP message start (a v3 PKESK naming a fixed key id, then an encrypted data packet of
 * random bytes) built WITHOUT the PGP library: detection reads it, nothing can decrypt it. Lets a test check the
 * PGP-off path without importing the library into the test process at all.
 */
import crypto from 'node:crypto';

export const FAKE_KEY_ID = '1234abcd5678ef90';

export function fakeArmoredMessage(keyIds: string[] = [FAKE_KEY_ID]): string {
  const packets: Buffer[] = [];
  for (const id of keyIds) {
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(id, 'hex'), Buffer.from([18]), crypto.randomBytes(40)]);
    packets.push(Buffer.from([0xc1, body.length]), body);
  }
  const seipd = Buffer.concat([Buffer.from([1]), crypto.randomBytes(100)]);
  packets.push(Buffer.from([0xd2, seipd.length]), seipd);
  const b64 = Buffer.concat(packets).toString('base64').replace(/.{64}/g, '$&\n');
  return `-----BEGIN PGP MESSAGE-----\n\n${b64}\n-----END PGP MESSAGE-----\n`;
}
