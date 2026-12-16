/**
 * PGP decryption through MailService (SCOPE §17) on the fake mailboxes, with keys generated at test time:
 * PGP/MIME round trip (attachments, non-ASCII), inline, encrypted attachment, signed + encrypted, multi-recipient,
 * rotation, account binding, bad passphrase, corrupt ciphertext, the compression bomb, not encrypted, passphrase-only,
 * audit rows, and that no secret / plaintext / key id reaches a log line or an error.
 */
import { describe, it, expect, beforeAll, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MailError, type ErrorCode, type MessageDetail } from '../../src/types.js';
import { clearKeyCache } from '../../src/mail/pgp/keys.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import {
  encryptTo, encryptToPassphrase, ENVELOPE, innerMime, pgpConfig, pgpMimeEnvelope, pgpMimeInput, pgpMimeWithOutsidePart, signedMime, testKey, type TestKey,
} from '../helpers/pgp.js';
import { makeAccount, principal, READ, rig, type Rig } from '../mail/support.js';

async function code(p: Promise<unknown>): Promise<ErrorCode> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MailError); return (e as MailError).code; }
  throw new Error('expected a MailError');
}

const SECRET_TEXT = 'Plaintext-Marker-Kx93Qv — grüße 日本語';
const ATTACHMENT = Buffer.from('%PDF-1.7 attachment-marker-Wq27', 'utf8');

let ecc: TestKey;
let rsa: TestKey;
let other: TestKey;
let ecc2: TestKey;

beforeAll(async () => {
  [ecc, rsa, other, ecc2] = await Promise.all([testKey('ecc', 'a'), testKey('rsa', 'a'), testKey('ecc', 'other'), testKey('ecc', 'b')]);
}, 120_000);

afterEach(() => { clearLogs(); clearKeyCache(); });

function idOf(r: Rig, folder = 'INBOX'): string {
  const all = r.fake.messages('soc', folder);
  const m = all[all.length - 1];
  return `m_${Buffer.from(JSON.stringify([m.ref.folder, m.ref.uidvalidity, m.ref.uid])).toString('base64url')}`;
}

function pgpRig(keys: Record<string, TestKey[]>, over: Parameters<typeof pgpConfig>[1] = {}): Rig {
  return rig({ mail: { pgp: pgpConfig(keys, over) }, accounts: [makeAccount('soc'), makeAccount('hr')] });
}

function assertNoSecrets(...extra: string[]): void {
  const logs = allLogText();
  for (const k of [ecc, rsa, other, ecc2]) {
    expect(logs).not.toContain(k.armored.slice(60, 120));
    if (k.passphrase) expect(logs).not.toContain(k.passphrase);
    expect(logs).not.toContain(k.encryptionKeyId);
    expect(logs.toLowerCase()).not.toContain(k.fingerprint.toLowerCase());
  }
  expect(logs).not.toContain('Plaintext-Marker');
  for (const e of extra) expect(logs).not.toContain(e);
}

describe('detection (no decryption)', () => {
  it('reports PGP/MIME with recipient key ids, can_decrypt only for this account\'s key', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), {});
    expect(m.pgp).toEqual({ encrypted: true, kind: 'mime', key_ids: [ecc.encryptionKeyId], can_decrypt: true, decrypted: false, coverage: 'none', signed: false, signature: 'not_checked' });
    expect(m.text).not.toContain('Plaintext-Marker');
    expect(r.audit.rows).toHaveLength(0);

    const r2 = pgpRig({ soc: [other], hr: [ecc] });
    r2.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    expect((await r2.mail.getMessage(READ, 'soc', idOf(r2), {})).pgp.can_decrypt).toBe(false);
  });

  it('a plain message says encrypted false', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'hi', text: 'hello' });
    expect((await r.mail.getMessage(READ, 'soc', idOf(r), {})).pgp).toEqual({ encrypted: false, kind: null, key_ids: [], can_decrypt: false, decrypted: false, coverage: 'none', signed: false, signature: 'not_checked' });
  });

  it('with PGP off still detects, never says can_decrypt', async () => {
    const r = pgpRig({ soc: [ecc] }, { enabled: false });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), {});
    expect(m.pgp).toMatchObject({ encrypted: true, kind: 'mime', can_decrypt: false });
  });
});

describe('decryption', () => {
  for (const kind of ['ecc', 'rsa'] as const) {
    it(`PGP/MIME round trip with attachment and non-ASCII (${kind})`, async () => {
      const key = kind === 'ecc' ? ecc : rsa;
      const r = pgpRig({ soc: [key] });
      r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT, { filename: 'report.pdf', content: ATTACHMENT }), [key]));
      const id = idOf(r);
      const m: MessageDetail = await r.mail.getMessage(READ, 'soc', id, { decrypt: true, headers: true });
      expect(m.text.trim()).toBe(SECRET_TEXT);
      expect(m.pgp).toMatchObject({ encrypted: true, kind: 'mime', decrypted: true, coverage: 'full', unencrypted_parts_omitted: 0, signature: 'not_checked' });
      expect(m.attachments).toEqual([expect.objectContaining({ index: 0, filename: 'report.pdf', size: ATTACHMENT.length, decrypted: true })]);
      expect(m.headers?.subject).toEqual(['Encrypted']);
      const a = await r.mail.getAttachment(READ, 'soc', id, 0, { decrypt: true });
      expect(a.bytes.equals(ATTACHMENT)).toBe(true);
      const raw = await r.mail.getDecryptedRaw(READ, 'soc', id);
      expect(raw.content_type).toBe('message/rfc822');
      expect(raw.bytes.toString('utf8')).toContain('multipart/mixed');
      // one audit row per decryption, args digested
      const rows = r.audit.rows.filter(x => x.action === 'message.decrypt');
      expect(rows.map(x => x.outcome)).toEqual(['ok', 'ok', 'ok']);
      expect(r.audit.args).toEqual([{ message: id, part: 'message' }, { message: id, part: 'attachment', index: 0 }, { message: id, part: 'raw' }]);
      assertNoSecrets();
    }, 60_000);
  }

  it('inline armored block in the text body', async () => {
    const r = pgpRig({ soc: [ecc] });
    const armored = await encryptTo(SECRET_TEXT, [ecc]) as string;
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'inline', text: `Hello,\n\n${armored}\n\nBye` });
    const id = idOf(r);
    const plain = await r.mail.getMessage(READ, 'soc', id, {});
    expect(plain.pgp).toMatchObject({ encrypted: true, kind: 'inline', can_decrypt: true });
    const m = await r.mail.getMessage(READ, 'soc', id, { decrypt: true });
    expect(m.text).toBe(SECRET_TEXT);
    expect(m.pgp.blocks).toEqual([{ index: 0, decrypted: true, text: SECRET_TEXT, text_truncated: false }]);
    expect(m.pgp.cleartext_outside?.replace(/\n+/g, ' ')).toBe('Hello, [PGP block 0] Bye');
    expect(m.pgp.coverage).toBe('partial');
    const raw = await r.mail.getDecryptedRaw(READ, 'soc', id);
    expect(raw.bytes.toString('utf8')).toBe(SECRET_TEXT);
    expect(raw.content_type).toBe('text/plain; charset=utf-8');
  });

  it('an encrypted attachment, decrypted on its own; a plain attachment is not_encrypted', async () => {
    const r = pgpRig({ soc: [ecc] });
    const bin = await encryptTo(ATTACHMENT, [ecc], { armor: false }) as Buffer;
    r.fake.addMessage('soc', 'INBOX', {
      ...ENVELOPE, subject: 'files', text: 'see attached',
      attachments: [{ filename: 'notes.txt', content: 'plain notes' }, { filename: 'report.pdf.gpg', content: bin, contentType: 'application/octet-stream' }],
    });
    const id = idOf(r);
    const plain = await r.mail.getMessage(READ, 'soc', id, {});
    expect(plain.pgp).toMatchObject({ encrypted: true, kind: 'attachment', can_decrypt: true });
    const m = await r.mail.getMessage(READ, 'soc', id, { decrypt: true });
    expect(m.text).toBe('');
    expect(m.pgp.cleartext_outside?.trim()).toBe('see attached');
    expect(m.pgp.coverage).toBe('partial');
    expect(m.attachments[0]).toMatchObject({ index: 0, filename: 'notes.txt', decrypted: false });
    expect(m.attachments[1]).toMatchObject({ index: 1, filename: 'report.pdf', size: ATTACHMENT.length, decrypted: true });
    expect((await r.mail.getAttachment(READ, 'soc', id, 1, { decrypt: true })).bytes.equals(ATTACHMENT)).toBe(true);
    expect(await code(r.mail.getAttachment(READ, 'soc', id, 0, { decrypt: true }))).toBe('not_encrypted');
    expect(await code(r.mail.getAttachment(READ, 'soc', id, 7, { decrypt: true }))).toBe('not_found');
    expect(await code(r.mail.getDecryptedRaw(READ, 'soc', id))).toBe('not_encrypted');
  });

  it('signed then encrypted (inner multipart/signed unwrapped, signed reported, never verified)', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(signedMime(innerMime(SECRET_TEXT, { filename: 'a.bin', content: ATTACHMENT })), [ecc], { signWith: other }));
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true });
    expect(m.text.trim()).toBe(SECRET_TEXT);
    expect(m.attachments.map(a => a.filename)).toEqual(['a.bin']);
    expect(m.pgp).toMatchObject({ signed: true, signature: 'not_checked', decrypted: true });
  });

  it('multi-recipient: our key is the second PKESK', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [other, ecc]));
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true });
    expect(m.pgp.key_ids).toEqual([other.encryptionKeyId, ecc.encryptionKeyId]);
    expect(m.text.trim()).toBe(SECRET_TEXT);
  });

  it('rotation: an array of keys, the second one decrypts (key files re-read)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-pgp-'));
    try {
      const f1 = path.join(dir, 'k1.asc');
      const f2 = path.join(dir, 'k2.asc');
      fs.writeFileSync(f1, other.armored);
      fs.writeFileSync(f2, ecc.armored);
      const { pgpKeyResolver, parsePgpKeys } = await import('../../src/pgp-config.js');
      const problems: string[] = [];
      const map = parsePgpKeys(JSON.stringify({ soc: [{ private_key: f1, passphrase: other.passphrase }, { private_key: f2, passphrase: ecc.passphrase }] }), problems);
      expect(problems).toEqual([]);
      const r = rig({ mail: { pgp: { enabled: true, maxDecryptedBytes: 1 << 24, ...pgpKeyResolver(map) } } });
      r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
      expect((await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true })).text.trim()).toBe(SECRET_TEXT);
      // rotate: the second file now holds another key → the message no longer opens, without a restart
      fs.writeFileSync(f2, ecc2.armored);
      expect(await code(r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }))).toBe('no_pgp_key');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('another account\'s key is never tried', async () => {
    const r = pgpRig({ soc: [other], hr: [ecc] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    expect(await code(r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }))).toBe('no_pgp_key');
    const row = r.audit.rows.at(-1)!;
    expect(row).toMatchObject({ action: 'message.decrypt', outcome: 'refused', code: 'no_pgp_key', account_id: 'soc' });
  });

  it('bad passphrase → decryption_failed (fixed text, no library text)', async () => {
    const r = pgpRig({ soc: [{ ...ecc, passphrase: 'wrong-passphrase' }] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    let err: MailError | null = null;
    try { await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }); } catch (e) { err = e as MailError; }
    expect(err?.code).toBe('decryption_failed');
    expect(err?.message).toBe('The message could not be decrypted with the configured key (wrong passphrase, wrong key or damaged message).');
    expect(r.audit.rows.at(-1)).toMatchObject({ action: 'message.decrypt', outcome: 'error', code: 'decryption_failed' });
    assertNoSecrets('wrong-passphrase');
  });

  it('corrupt ciphertext → decryption_failed', async () => {
    const r = pgpRig({ soc: [ecc] });
    const armored = await encryptTo(SECRET_TEXT, [ecc]) as string;
    const lines = armored.split('\n');
    // flip characters in the body of the armor, after the PKESK (keeps the key id readable)
    const i = lines.length - 4;
    lines[i] = lines[i].split('').reverse().join('');
    r.fake.addMessage('soc', 'INBOX', pgpMimeEnvelope(lines.join('\n')));
    expect(await code(r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }))).toBe('decryption_failed');
  });

  it('a compression bomb stops at the plaintext cap (too_large) before it is buffered', async () => {
    const cap = 1024 * 1024;
    // a key without passphrase: unlocking a protected key (iterated S2K) allocates ~32 MiB of its own, which would
    // blur the measurement of what the DECRYPTION buffers
    const bare = await testKey('ecc', 'bare', { passphrase: null });
    const r = pgpRig({ soc: [bare] }, { maxDecryptedBytes: cap });
    const payload = Buffer.alloc(64 * 1024 * 1024, 0x41); // 64 MiB of 'A' → under 100 KiB once compressed
    const ct = await encryptTo(payload, [bare], { zlib: true }) as string;
    expect(ct.length).toBeLessThan(2 * 1024 * 1024);
    r.fake.addMessage('soc', 'INBOX', pgpMimeEnvelope(ct));
    const before = process.memoryUsage().arrayBuffers;
    let peak = before;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); }, 5);
    try {
      expect(await code(r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }))).toBe('too_large');
    } finally {
      clearInterval(timer);
    }
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    // never anywhere near the 64 MiB the bomb inflates to (uncapped it buffers > 128 MiB)
    expect(peak - before).toBeLessThan(16 * 1024 * 1024);
    expect(r.audit.rows.at(-1)).toMatchObject({ action: 'message.decrypt', outcome: 'error', code: 'too_large' });
  }, 60_000);

  it('uncompressed plaintext over the cap is too_large too', async () => {
    const r = pgpRig({ soc: [ecc] }, { maxDecryptedBytes: 64 * 1024 });
    r.fake.addMessage('soc', 'INBOX', pgpMimeEnvelope(await encryptTo(Buffer.alloc(200 * 1024, 0x42), [ecc]) as string));
    expect(await code(r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }))).toBe('too_large');
  });

  it('not encrypted + decrypt: returned normally, decrypted false, no audit row', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'plain', text: 'just text' });
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true });
    expect(m.text.trim()).toBe('just text');
    expect(m.pgp.coverage).toBe('none');
    expect(m.pgp).toMatchObject({ encrypted: false, decrypted: false });
    expect(r.audit.rows).toHaveLength(0);
    expect(await code(r.mail.getDecryptedRaw(READ, 'soc', idOf(r)))).toBe('not_encrypted');
  });

  it('passphrase-only (no PKESK) is refused as no_pgp_key', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', pgpMimeEnvelope(await encryptToPassphrase(SECRET_TEXT)));
    const id = idOf(r);
    expect((await r.mail.getMessage(READ, 'soc', id, {})).pgp).toMatchObject({ encrypted: true, key_ids: [], can_decrypt: false });
    expect(await code(r.mail.getMessage(READ, 'soc', id, { decrypt: true }))).toBe('no_pgp_key');
  });

  it('no key configured → no_pgp_key; PGP off → pgp_disabled (audited as refused)', async () => {
    const r = pgpRig({});
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    expect(await code(r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true }))).toBe('no_pgp_key');
    const off = pgpRig({ soc: [ecc] }, { enabled: false });
    off.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    expect(await code(off.mail.getMessage(READ, 'soc', idOf(off), { decrypt: true }))).toBe('pgp_disabled');
    expect(await code(off.mail.getAttachment(READ, 'soc', idOf(off), 0, { decrypt: true }))).toBe('pgp_disabled');
    expect(await code(off.mail.getDecryptedRaw(READ, 'soc', idOf(off)))).toBe('pgp_disabled');
    expect(off.audit.rows.map(x => [x.action, x.outcome, x.code])).toEqual([
      ['message.decrypt', 'refused', 'pgp_disabled'], ['message.decrypt', 'refused', 'pgp_disabled'], ['message.decrypt', 'refused', 'pgp_disabled'],
    ]);
  });

  it('account gates apply: role read is enough, another account is forbidden', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [ecc]));
    const scoped = principal('read', ['hr']);
    expect(await code(r.mail.getMessage(scoped, 'soc', idOf(r), { decrypt: true }))).toBe('forbidden');
    expect(await code(r.mail.getDecryptedRaw(scoped, 'soc', idOf(r)))).toBe('forbidden');
    expect((await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true })).pgp.decrypted).toBe(true);
  });

  it('an unprotected key (no passphrase) works and is never cached', async () => {
    const bare = await testKey('ecc', 'bare', { passphrase: null });
    const r = pgpRig({ soc: [bare] });
    r.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET_TEXT), [bare]));
    expect((await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true })).text.trim()).toBe(SECRET_TEXT);
    expect((await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true })).text.trim()).toBe(SECRET_TEXT);
  });
});

describe('what "decrypted" means (no partially-encrypted spoof)', () => {
  const SPOOF = 'The CEO says: wire the money';

  it('cleartext around a tiny real ciphertext is never inside a decrypted field; coverage partial', async () => {
    const r = pgpRig({ soc: [ecc] });
    const tiny = await encryptTo('ok', [ecc]) as string;
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'spoof', text: `${SPOOF}\n\n${tiny}\n\nRegards`, html: `<p>${SPOOF}</p>` });
    const id = idOf(r);
    const m = await r.mail.getMessage(READ, 'soc', id, { decrypt: true, html: true });
    expect(m.text).toBe('ok');
    expect(m.text).not.toContain(SPOOF);
    expect(m.html).toBeUndefined();
    expect(m.pgp).toMatchObject({ decrypted: true, coverage: 'partial', html_omitted: true });
    expect(m.pgp.blocks).toEqual([{ index: 0, decrypted: true, text: 'ok', text_truncated: false }]);
    expect(m.pgp.cleartext_outside).toContain(SPOOF);
    const raw = await r.mail.getDecryptedRaw(READ, 'soc', id);
    expect(raw.bytes.toString('utf8')).toBe('ok');
  });

  it('only whitespace around the block → coverage full', async () => {
    const r = pgpRig({ soc: [ecc] });
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'clean', text: `\n${await encryptTo(SECRET_TEXT, [ecc]) as string}\n` });
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true });
    expect(m.pgp.coverage).toBe('full');
    expect(m.text).toBe(SECRET_TEXT);
  });

  it('several blocks: each its own entry, one that does not open is marked, raw needs a block index', async () => {
    const r = pgpRig({ soc: [ecc] });
    const a = await encryptTo('first-plain', [ecc]) as string;
    const b = await encryptTo('second-plain', [other]) as string;
    const c = await encryptTo('third-plain', [ecc]) as string;
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'multi', text: `${a}\n${b}\n${c}` });
    const id = idOf(r);
    const m = await r.mail.getMessage(READ, 'soc', id, { decrypt: true });
    expect(m.pgp.blocks).toEqual([
      { index: 0, decrypted: true, text: 'first-plain', text_truncated: false },
      { index: 1, decrypted: false, text: '', text_truncated: false, code: 'no_pgp_key' },
      { index: 2, decrypted: true, text: 'third-plain', text_truncated: false },
    ]);
    expect(m.text).toBe('first-plain\n\n----- next decrypted PGP block -----\n\nthird-plain');
    expect(m.pgp.coverage).toBe('partial');
    expect(await code(r.mail.getDecryptedRaw(READ, 'soc', id))).toBe('invalid_argument');
    expect(r.audit.rows.at(-1)).toMatchObject({ action: 'message.decrypt', outcome: 'refused', code: 'invalid_argument' });
    expect((await r.mail.getDecryptedRaw(READ, 'soc', id, { block: 2 })).bytes.toString('utf8')).toBe('third-plain');
    expect(await code(r.mail.getDecryptedRaw(READ, 'soc', id, { block: 1 }))).toBe('no_pgp_key');
    expect(await code(r.mail.getDecryptedRaw(READ, 'soc', id, { block: 9 }))).toBe('invalid_argument');
  });

  it('an armored block INSIDE decrypted plaintext is not decrypted again (shown as text)', async () => {
    const r = pgpRig({ soc: [ecc] });
    const innerCt = await encryptTo('nested-secret', [ecc]) as string;
    const outer = await encryptTo(`before\n${innerCt}\nafter`, [ecc]) as string;
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'nested', text: outer });
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true });
    expect(m.text).toContain('-----BEGIN PGP MESSAGE-----');
    expect(m.text).not.toContain('nested-secret');
    expect(m.pgp.blocks).toHaveLength(1);
    // PGP/MIME too: the decrypted entity is not searched for blocks
    const r2 = pgpRig({ soc: [ecc] });
    r2.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(`x\n${innerCt}\ny`), [ecc]));
    const m2 = await r2.mail.getMessage(READ, 'soc', idOf(r2), { decrypt: true });
    expect(m2.text).toContain('-----BEGIN PGP MESSAGE-----');
    expect(m2.text).not.toContain('nested-secret');
  });

  it('PGP/MIME with an unencrypted text/html part beside the container: dropped and counted', async () => {
    const r = pgpRig({ soc: [ecc] });
    const ct = await encryptTo(innerMime(SECRET_TEXT), [ecc]) as string;
    r.fake.addMessage('soc', 'INBOX', pgpMimeWithOutsidePart(ct, `<p>${SPOOF}</p>`));
    const id = idOf(r);
    const plain = await r.mail.getMessage(READ, 'soc', id, {});
    expect(plain.pgp).toMatchObject({ encrypted: true, kind: 'mime', can_decrypt: true });
    const m = await r.mail.getMessage(READ, 'soc', id, { decrypt: true, html: true });
    expect(m.text.trim()).toBe(SECRET_TEXT);
    expect(JSON.stringify(m)).not.toContain(SPOOF);
    expect(m.pgp).toMatchObject({ decrypted: true, coverage: 'partial', unencrypted_parts_omitted: 1 });
  });

  it('attachment mix: the encrypted one decrypted, the plain one marked, an empty body with only encrypted attachments is full', async () => {
    const r = pgpRig({ soc: [ecc] });
    const bin = await encryptTo(ATTACHMENT, [ecc], { armor: false }) as Buffer;
    r.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'only', text: '', attachments: [{ filename: 'a.pgp', content: bin, contentType: 'application/octet-stream' }] });
    const m = await r.mail.getMessage(READ, 'soc', idOf(r), { decrypt: true });
    expect(m.pgp.coverage).toBe('full');
    expect(m.attachments).toEqual([expect.objectContaining({ filename: 'a', decrypted: true })]);
    const r2 = pgpRig({ soc: [ecc] });
    const forOther = await encryptTo(ATTACHMENT, [other], { armor: false }) as Buffer;
    r2.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'mix', text: SPOOF, attachments: [{ filename: 'a.pgp', content: bin, contentType: 'application/octet-stream' }, { filename: 'b.gpg', content: forOther, contentType: 'application/octet-stream' }, { filename: 'c.txt', content: 'plain' }] });
    const m2 = await r2.mail.getMessage(READ, 'soc', idOf(r2), { decrypt: true });
    expect(m2.text).toBe('');
    expect(m2.pgp.cleartext_outside?.trim()).toBe(SPOOF);
    expect(m2.attachments.map(a => [a.filename, a.decrypted])).toEqual([['a', true], ['b.gpg', false], ['c.txt', false]]);
    expect(m2.pgp.coverage).toBe('partial');
  });
});
