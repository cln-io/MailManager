/**
 * PGP over REST (SCOPE §17): ?decrypt=true on a message and an attachment, GET …/decrypted, accounts `pgp`, the
 * admin key report, error codes and statuses, the partially-encrypted spoof, and canaries (no private key block,
 * passphrase, plaintext, key id or fingerprint in a log line or an error reply).
 */
import { afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { clearKeyCache } from '../../src/mail/pgp/keys.js';
import { startHarness, type Harness } from '../helpers/app.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { encryptTo, ENVELOPE, innerMime, pgpKeysEnv, pgpMimeInput, testKey, type TestKey } from '../helpers/pgp.js';

let h: Harness;
let ecc: TestKey;
let rsa: TestKey;
let expired: TestKey;
afterEach(async () => { await h?.close(); clearLogs(); clearKeyCache(); });
beforeAll(async () => {
  [ecc, rsa, expired] = await Promise.all([testKey('ecc', 'a'), testKey('rsa', 'a'), testKey('ecc', 'old', { expired: true })]);
}, 120_000);

const SECRET = 'Rest-Plaintext-Marker-Pq81';
const SPOOF = 'The CEO says: wire the money';
const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void): void => {
  const c: Buffer[] = [];
  const stream = res as unknown as NodeJS.ReadableStream;
  stream.on('data', (d: Buffer) => c.push(d));
  stream.on('end', () => cb(null, Buffer.concat(c)));
};
const get = (path: string, key = h.apiKey('read')) => request(h.url).get(`/api/v1${path}`).set('Authorization', `Bearer ${key}`);

function start(env: Record<string, string> = {}): Promise<Harness> {
  return startHarness({ env: { MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: pgpKeysEnv({ soc: [ecc] }), ...env } });
}

function noSecrets(...texts: string[]): void {
  for (const t of [allLogText(), ...texts]) {
    expect(t).not.toContain(['BEGIN PGP', 'PRIVATE KEY BLOCK'].join(' '));
    expect(t).not.toContain(ecc.passphrase!);
    expect(t).not.toContain(rsa.passphrase!);
    expect(t.toLowerCase()).not.toContain(ecc.fingerprint.toLowerCase());
  }
  expect(allLogText()).not.toContain(SECRET);
  expect(allLogText()).not.toContain(ecc.encryptionKeyId);
}

describe('REST', () => {
  it('message, attachment and decrypted download; audited; detection without decrypt', async () => {
    h = await start();
    const id = encodeMessageId(h.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET, { filename: 'a.pdf', content: Buffer.from('PDFDATA') }), [ecc])));
    const plain = await get(`/accounts/soc/messages/${id}`);
    expect(plain.status).toBe(200);
    expect(plain.body.pgp).toMatchObject({ encrypted: true, kind: 'mime', can_decrypt: true, decrypted: false, coverage: 'none', key_ids: [ecc.encryptionKeyId] });
    expect(plain.text).not.toContain(SECRET);
    const dec = await get(`/accounts/soc/messages/${id}?decrypt=true&include=headers`);
    expect(dec.status).toBe(200);
    expect(dec.body.text.trim()).toBe(SECRET);
    expect(dec.body.pgp).toMatchObject({ decrypted: true, coverage: 'full', signature: 'not_checked' });
    expect(dec.headers['cache-control']).toMatch(/no-store/);
    const att = await get(`/accounts/soc/messages/${id}/attachments/0?decrypt=true`).buffer(true).parse(binary);
    expect(att.status).toBe(200);
    expect(att.body.toString()).toBe('PDFDATA');
    const raw = await get(`/accounts/soc/messages/${id}/decrypted`).buffer(true).parse(binary);
    expect(raw.status).toBe(200);
    expect(raw.headers['content-type']).toMatch(/^message\/rfc822/);
    expect(raw.headers['content-disposition']).toMatch(/^attachment; filename="decrypted\.eml"/);
    expect(raw.headers['x-content-type-options']).toBe('nosniff');
    expect(raw.body.toString()).toContain(Buffer.from(SECRET).toString('base64').slice(0, 20));
    const rows = h.deps.audit.list({ limit: 10 }).filter(e => e.action === 'message.decrypt');
    expect(rows.map(e => [e.outcome, e.count])).toEqual([['ok', 3]]); // a decrypt changes nothing: folded (AUDIT_ACTIONS)
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    noSecrets(plain.text, dec.text);
    expect((await get(`/accounts/soc/messages/${id}?decrypt=maybe`)).status).toBe(400);
  });

  it('error codes: pgp_disabled 403, not_encrypted 409, no_pgp_key 503, decryption_failed 422, too_large 413', async () => {
    h = await start({ MAILMANAGER_PGP_KEYS: pgpKeysEnv({ soc: [{ private_key: ecc.armored, passphrase: 'wrong-pass-Mm4' }] }) });
    const enc = encodeMessageId(h.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET), [ecc])));
    const toRsa = encodeMessageId(h.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET), [rsa])));
    const plainId = encodeMessageId(h.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'p', text: 'plain' }));
    const failed = await get(`/accounts/soc/messages/${enc}?decrypt=true`);
    expect([failed.status, failed.body.error]).toEqual([422, 'decryption_failed']);
    expect(Object.keys(failed.body).sort()).toEqual(['error', 'message', 'request_id', 'retryable']);
    const nokey = await get(`/accounts/soc/messages/${toRsa}?decrypt=true`);
    expect([nokey.status, nokey.body.error]).toEqual([503, 'no_pgp_key']);
    const ne = await get(`/accounts/soc/messages/${plainId}/decrypted`);
    expect([ne.status, ne.body.error]).toEqual([409, 'not_encrypted']);
    noSecrets(failed.text, nokey.text, ne.text);
    expect(allLogText()).not.toContain('wrong-pass-Mm4');
    await h.close();
    h = await startHarness({ env: { MAILMANAGER_PGP_KEYS: pgpKeysEnv({ soc: [ecc] }) } });
    const id = encodeMessageId(h.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime(SECRET), [ecc])));
    const off = await get(`/accounts/soc/messages/${id}?decrypt=true`);
    expect([off.status, off.body.error]).toEqual([403, 'pgp_disabled']);
    expect((await get(`/accounts/soc/messages/${id}`)).body.pgp).toMatchObject({ encrypted: true, can_decrypt: false });
    await h.close();
    h = await start({ MAILMANAGER_PGP_MAX_DECRYPTED_BYTES: '65536' });
    const big = encodeMessageId(h.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'b', text: await encryptTo(Buffer.alloc(300_000, 0x41), [ecc], { zlib: true }) as string }));
    const tl = await get(`/accounts/soc/messages/${big}?decrypt=true`);
    expect([tl.status, tl.body.error]).toEqual([413, 'too_large']);
  });

  it('the partially-encrypted spoof: cleartext only in cleartext_outside, coverage partial, html omitted', async () => {
    h = await start();
    const tiny = await encryptTo('ok', [ecc]) as string;
    const id = encodeMessageId(h.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 's', text: `${SPOOF}\n${tiny}`, html: `<b>${SPOOF}</b>` }));
    const r = await get(`/accounts/soc/messages/${id}?decrypt=true&include=html`);
    expect(r.status).toBe(200);
    expect(r.body.text).toBe('ok');
    expect(r.body.html).toBeUndefined();
    expect(r.body.pgp).toMatchObject({ coverage: 'partial', html_omitted: true, blocks: [{ index: 0, decrypted: true, text: 'ok', text_truncated: false }] });
    expect(r.body.pgp.cleartext_outside).toContain(SPOOF);
    expect(JSON.stringify(r.body.pgp.blocks)).not.toContain(SPOOF);
    const raw = await get(`/accounts/soc/messages/${id}/decrypted`);
    expect(raw.headers['content-type']).toMatch(/^text\/plain/);
    expect(raw.headers['content-disposition']).toMatch(/^attachment;/);
    expect(raw.text).toBe('ok');
    expect((await get(`/accounts/soc/messages/${id}/decrypted?block=3`)).body.error).toBe('invalid_argument');
  });

  it('accounts carry pgp state; the key report is admin-only, unrestricted, never private material', async () => {
    h = await start({ MAILMANAGER_PGP_KEYS: pgpKeysEnv({ soc: [ecc, { private_key: rsa.armored, passphrase: 'bad-pass-Zz1' }, expired] }) });
    const list = await get('/accounts');
    expect(Object.fromEntries(list.body.accounts.map((a: { id: string; pgp: string }) => [a.id, a.pgp]))).toEqual({ soc: 'configured', hr: 'missing' });
    expect((await get('/accounts/soc')).body.pgp).toBe('configured');
    expect((await get('/accounts/soc/pgp')).status).toBe(403);
    expect((await get('/accounts/soc/pgp', h.apiKey('scopedAdmin'))).status).toBe(403);
    const rep = await get('/accounts/soc/pgp', h.apiKey('admin'));
    expect(rep.status).toBe(200);
    expect(rep.body.keys.map((k: { usable: boolean; reason: string | null }) => [k.usable, k.reason])).toEqual([[true, null], [false, 'bad_passphrase'], [false, 'expired']]);
    expect(rep.body.keys[0]).toMatchObject({ fingerprint: ecc.fingerprint, algorithm: expect.any(String), key_ids: expect.arrayContaining([ecc.encryptionKeyId]) });
    expect(rep.text).not.toContain(['BEGIN PGP', 'PRIVATE KEY BLOCK'].join(' '));
    expect(rep.text).not.toContain('bad-pass-Zz1');
    expect(allLogText()).not.toContain(ecc.fingerprint.toLowerCase());
    expect((await get('/accounts/nope/pgp', h.apiKey('admin'))).body.error).toBe('account_not_found');
    await h.close();
    h = await startHarness();
    expect((await get('/accounts/soc')).body.pgp).toBe('disabled');
    expect((await get('/accounts/soc/pgp', h.apiKey('admin'))).body.error).toBe('pgp_disabled');
  });
});
