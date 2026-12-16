/** Message builders for PGP tests that need no PGP library (MIME envelopes around ciphertext, inner entities). */
import type { FakeMessageInput } from './fake-mail.js';

export const ENVELOPE = { from: 'Sender Person <sender@pgp.example.test>', to: 'Shared Mailbox <shared@pgp.example.test>' };

/** An inner MIME entity: non-ASCII text + one attachment. */
export function innerMime(text: string, attachment?: { filename: string; content: Buffer }): string {
  const t = Buffer.from(text, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  if (!attachment) return `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${t}\r\n`;
  const a = attachment.content.toString('base64').replace(/.{76}/g, '$&\r\n');
  return ['Content-Type: multipart/mixed; boundary="inner-b"', '', '--inner-b',
    'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', t, '--inner-b',
    `Content-Type: application/octet-stream; name="${attachment.filename}"`, `Content-Disposition: attachment; filename="${attachment.filename}"`,
    'Content-Transfer-Encoding: base64', '', a, '--inner-b--', ''].join('\r\n');
}

/** multipart/signed around an entity (a dummy signature part: never verified, only unwrapped). */
export function signedMime(entity: string): string {
  return ['Content-Type: multipart/signed; micalg=pgp-sha256; protocol="application/pgp-signature"; boundary="sig-b"', '', '--sig-b',
    entity.replace(/\r\n$/, ''), '--sig-b', 'Content-Type: application/pgp-signature; name="signature.asc"', '',
    '-----BEGIN PGP SIGNATURE-----', '', 'iQEzBAEBCAAdFiEE', '=abcd', '-----END PGP SIGNATURE-----', '--sig-b--', ''].join('\r\n');
}

/** RFC 3156 message around ciphertext. */
export function pgpMimeEnvelope(ciphertext: string, subject = 'Encrypted'): FakeMessageInput {
  return {
    ...ENVELOPE, subject,
    mime: {
      headers: ['Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="enc-b"'],
      body: ['This is an OpenPGP/MIME encrypted message (RFC 4880 and 3156)', '--enc-b', 'Content-Type: application/pgp-encrypted',
        'Content-Description: PGP/MIME version identification', '', 'Version: 1', '', '--enc-b',
        'Content-Type: application/octet-stream; name="encrypted.asc"', 'Content-Description: OpenPGP encrypted message',
        'Content-Disposition: inline; filename="encrypted.asc"', '', ciphertext, '--enc-b--', ''].join('\r\n'),
    },
  };
}


/** multipart/mixed: an unencrypted text/html part BESIDE an RFC 3156 container (the "outside part" case). */
export function pgpMimeWithOutsidePart(ciphertext: string, outsideHtml: string, subject = 'Encrypted'): FakeMessageInput {
  return {
    ...ENVELOPE, subject,
    mime: {
      headers: ['Content-Type: multipart/mixed; boundary="mix-b"'],
      body: ['--mix-b', 'Content-Type: text/html; charset=utf-8', '', outsideHtml, '--mix-b',
        'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="enc-b"', '',
        '--enc-b', 'Content-Type: application/pgp-encrypted', '', 'Version: 1', '', '--enc-b',
        'Content-Type: application/octet-stream; name="encrypted.asc"', 'Content-Disposition: inline; filename="encrypted.asc"', '',
        ciphertext, '--enc-b--', '--mix-b--', ''].join('\r\n'),
    },
  };
}
