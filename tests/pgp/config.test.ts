/**
 * MAILMANAGER_PGP_* in readConfig (SCOPE §17 item 2): shape validation only (no key is parsed — the PGP library is
 * not loaded by the config), problems named by account id and position (never a value), errors only while PGP is
 * on, files re-read at use time, every key bound to its own account.
 */
import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../../src/config.js';
import { ARMORED_PRIVATE_KEY_MARKER } from '../../src/pgp-config.js';
import { pgpLibraryLoaded } from '../../src/mail/pgp/lib.js';

const BASE = { SECRETS_DIR: '/nonexistent-secrets-dir' };
/** Shaped like an armored private key (the config checks the shape only); not a key. */
const FAKE_ARMOR = `${ARMORED_PRIVATE_KEY_MARKER}\n\nxsBNBGZ-not-a-real-key-Q7wPz\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----`;
const SECRET_PASS = 'passphrase-canary-Ty63Vb';

describe('PGP config', () => {
  it('is off by default with a 25 MiB plaintext cap', () => {
    const c = readConfig(BASE);
    expect(c.mail.pgp.enabled).toBe(false);
    expect(c.mail.pgp.maxDecryptedBytes).toBe(25 * 1024 * 1024);
    expect(c.mail.pgp.keyCount('soc')).toBe(0);
    expect(c.mail.pgp.resolveKeys('soc')).toEqual([]);
    expect(c.errors).toEqual([]);
  });

  it('reads an object or an array per account, binds keys to their account', () => {
    const c = readConfig({ ...BASE, MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: JSON.stringify({ soc: { private_key: FAKE_ARMOR, passphrase: SECRET_PASS }, hr: [{ private_key: FAKE_ARMOR }, { private_key: FAKE_ARMOR, passphrase: '' }] }) });
    expect(c.errors).toEqual([]);
    expect(c.mail.pgp.keyCount('soc')).toBe(1);
    expect(c.mail.pgp.keyCount('hr')).toBe(2);
    expect(c.mail.pgp.keyCount('other')).toBe(0);
    expect(c.mail.pgp.resolveKeys('soc')).toEqual([{ status: 'found', privateKey: FAKE_ARMOR, passphrase: SECRET_PASS }]);
    expect(c.mail.pgp.resolveKeys('hr').map(k => k.status === 'found' && k.passphrase)).toEqual([null, null]);
    expect(c.mail.pgp.resolveKeys('nope')).toEqual([]);
    expect(pgpLibraryLoaded()).toBe(false);
  });

  it('refuses bad shapes by account and position, never echoing a value; errors only with PGP on', () => {
    const bad = JSON.stringify({ soc: { private_key: 'just-a-password', passphrase: SECRET_PASS }, 'Bad Id': { private_key: FAKE_ARMOR }, hr: { private_key: FAKE_ARMOR, extra: 1 }, it: [] });
    const on = readConfig({ ...BASE, MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: bad });
    expect(on.errors).toEqual([
      'MAILMANAGER_PGP_KEYS[soc] key #1: private_key is neither an armored private key nor a file path starting with /',
      'MAILMANAGER_PGP_KEYS entry #2: key is not an account id',
      'MAILMANAGER_PGP_KEYS[hr] key #1 has unknown fields (allowed: private_key, passphrase)',
      'MAILMANAGER_PGP_KEYS[it]: the list is empty',
    ]);
    const text = JSON.stringify(on);
    expect(text).not.toContain('just-a-password');
    expect(text).not.toContain(SECRET_PASS);
    const off = readConfig({ ...BASE, MAILMANAGER_PGP_KEYS: bad });
    expect(off.errors).toEqual([]);
    expect(off.warnings.filter(w => w.startsWith('MAILMANAGER_PGP_KEYS'))).toHaveLength(4);
    expect(readConfig({ ...BASE, MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: '{oops' }).errors).toEqual(['MAILMANAGER_PGP_KEYS is not valid JSON (expected an object keyed by account id)']);
    expect(readConfig({ ...BASE, MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: JSON.stringify({ soc: Array(11).fill({ private_key: FAKE_ARMOR }) }) }).errors).toEqual(['MAILMANAGER_PGP_KEYS[soc]: more than 10 keys']);
    expect(readConfig({ ...BASE, MAILMANAGER_PGP_MAX_DECRYPTED_BYTES: '10' }).errors.join(' ')).toMatch(/MAILMANAGER_PGP_MAX_DECRYPTED_BYTES/);
    expect(readConfig({ ...BASE, MAILMANAGER_PGP_ENABLED: 'true' }).warnings.join(' ')).toMatch(/no key/);
  });

  it('reads the secret and its key / passphrase files, re-reading files at every resolveKeys call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mm-pgp-cfg-'));
    try {
      writeFileSync(join(dir, 'key.asc'), `${FAKE_ARMOR}\n`);
      writeFileSync(join(dir, 'pass'), `${SECRET_PASS}\n`);
      writeFileSync(join(dir, 'MAILMANAGER_PGP_KEYS'), JSON.stringify({ soc: { private_key: join(dir, 'key.asc'), passphrase: join(dir, 'pass') } }));
      const c = readConfig({ SECRETS_DIR: dir, MAILMANAGER_PGP_ENABLED: 'true' });
      expect(c.errors).toEqual([]);
      expect(c.mail.pgp.resolveKeys('soc')).toEqual([{ status: 'found', privateKey: FAKE_ARMOR, passphrase: SECRET_PASS }]);
      writeFileSync(join(dir, 'pass'), 'rotated-pass\n');
      expect(c.mail.pgp.resolveKeys('soc')).toEqual([{ status: 'found', privateKey: FAKE_ARMOR, passphrase: 'rotated-pass' }]);
      rmSync(join(dir, 'key.asc'));
      expect(c.mail.pgp.resolveKeys('soc')).toEqual([{ status: 'unreadable' }]);
      const dots = readConfig({ ...BASE, MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: JSON.stringify({ soc: { private_key: '/run/secrets/../etc/key' } }) });
      expect(dots.mail.pgp.resolveKeys('soc')).toEqual([{ status: 'unreadable' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
