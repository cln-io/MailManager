/**
 * PGP in the web UI (SCOPE §17): the read view's static rules (badge, Decrypt button only with can_decrypt, decrypted
 * content and NOT encrypted text in separate labelled boxes, never a bare "Decrypted" when coverage is partial,
 * nothing kept in browser storage) and the decrypt reply through the /ui/api mirror (audited under the UI user,
 * the spoof text only in cleartext_outside).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { HOST, startHarness, uiHeaders, type Harness } from '../helpers/app.js';
import { encryptTo, ENVELOPE, pgpKeysEnv, testKey } from '../helpers/pgp.js';

const PUBLIC = fileURLToPath(new URL('../../src/ui/public', import.meta.url));
const page = readFileSync(path.join(PUBLIC, 'page-mail.js'), 'utf8');

describe('UI read view: static PGP rules', () => {
  it('no script keeps anything in browser storage', () => {
    for (const f of readdirSync(PUBLIC).filter(n => n.endsWith('.js'))) {
      expect([f, /\b(?:localStorage|sessionStorage|indexedDB|caches\.open)\b/.test(readFileSync(path.join(PUBLIC, f), 'utf8'))]).toEqual([f, false]);
    }
  });

  it('badge, Decrypt only with can_decrypt, labelled boxes, "Decrypted" only for full coverage', () => {
    expect(page).toContain("badge('Encrypted (PGP)'");
    expect(page).toMatch(/else if \(pgp\.can_decrypt\) \{[\s\S]{0,300}'Decrypt'\)/);
    expect(page).toContain("pgp.coverage === 'full' ? badge('Decrypted', 'on') : badge('Partially encrypted");
    expect(page.match(/badge\('Decrypted'/g)).toHaveLength(1);
    expect(page).toContain('Decrypted content — signature not verified');
    expect(page).toContain("box('outside', 'NOT ENCRYPTED");
    expect(page).not.toMatch(/(?<!(?:not|never) )\bverified\b/i);
    // decrypted replies never reuse the plain body box or the HTML toggle (which would mix in unencrypted HTML)
    expect(page).toContain('const body = decrypted ? null :');
    expect(page).toContain('const htmlToggle = decrypted ? null :');
  });
});

describe('UI mirror: decrypt', () => {
  let h: Harness;
  let id = '';
  const SPOOF = 'The CEO says: wire the money';
  beforeAll(async () => {
    const key = await testKey('ecc', 'ui');
    h = await startHarness({ ui: true, env: { MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: pgpKeysEnv({ soc: [key] }) } });
    id = encodeMessageId(h.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'spoof', text: `${SPOOF}\n${await encryptTo('inside-ui', [key]) as string}` }));
  }, 60_000);
  afterAll(async () => { await h.close(); });

  it('detects without decrypting, decrypts on request, keeps the outside text apart; audited', async () => {
    const plain = await request(h.url).get(`/ui/api/v1/accounts/soc/messages/${id}`).set('Host', HOST).set(uiHeaders('read'));
    expect(plain.status).toBe(200);
    expect(plain.body.pgp).toMatchObject({ encrypted: true, kind: 'inline', can_decrypt: true, decrypted: false });
    const dec = await request(h.url).get(`/ui/api/v1/accounts/soc/messages/${id}?decrypt=true&include=headers`).set('Host', HOST).set(uiHeaders('read'));
    expect(dec.status).toBe(200);
    expect(dec.headers['cache-control']).toMatch(/no-store/);
    expect(dec.body.text).toBe('inside-ui');
    expect(dec.body.pgp.coverage).toBe('partial');
    expect(dec.body.pgp.cleartext_outside).toContain(SPOOF);
    expect(JSON.stringify(dec.body.pgp.blocks)).not.toContain(SPOOF);
    expect(h.deps.audit.list({ limit: 5 }).find(e => e.action === 'message.decrypt')).toMatchObject({ outcome: 'ok' });
  });
});
