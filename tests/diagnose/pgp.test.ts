/**
 * The PGP part of the diagnose report (SCOPE §17): switch, per-account key counts, usable counts and reason codes,
 * findings (enabled without keys, cannot unlock, expired, expiring within 30 days) — and never a fingerprint, key id,
 * passphrase, private key block or key file path, in the reply or in a log line.
 */
import { afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { diagnoseReport } from '../../src/diagnose/handlers.js';
import { clearKeyCache } from '../../src/mail/pgp/keys.js';
import { pgpLibraryLoaded } from '../../src/mail/pgp/lib.js';
import { allLogText, clearLogs } from '../helpers/logs.js';
import { pgpConfig, testKey, type TestKey } from '../helpers/pgp.js';
import { makeAccount, makeConfig, makeDeps, principal } from './fixtures.js';

let good: TestKey;
let expired: TestKey;
let soon: TestKey;
beforeAll(async () => {
  [good, expired, soon] = await Promise.all([testKey('ecc', 'diag'), testKey('ecc', 'diag-old', { expired: true }), testKey('ecc', 'diag-soon', { expiresInSec: 10 * 86_400 })]);
}, 60_000);
afterEach(() => { clearLogs(); clearKeyCache(); });

const accounts = [makeAccount({ id: 'soc' }), makeAccount({ id: 'hr' })];

describe('diagnose: PGP', () => {
  it('off: the switch and counts, no key check, no library', async () => {
    const deps = makeDeps({ accounts, config: makeConfig() });
    const r = await diagnoseReport(deps, principal(), { env: {} });
    expect(r.switches.pgp_enabled).toBe(false);
    expect(r.pgp).toEqual({ enabled: false, max_decrypted_bytes: 25 * 1024 * 1024, accounts: [
      { account: 'soc', pgp_keys: 0, usable: null, reasons: {}, expiring_soon: 0 },
      { account: 'hr', pgp_keys: 0, usable: null, reasons: {}, expiring_soon: 0 },
    ] });
    expect(r.findings.filter(f => f.code.startsWith('pgp_'))).toEqual([]);
    expect(pgpLibraryLoaded()).toBe(false);
  });

  it('on without keys: finding pgp_no_keys', async () => {
    const base = makeConfig();
    const deps = makeDeps({ accounts, config: { ...base, mail: { ...base.mail, pgp: pgpConfig({}) } } });
    const r = await diagnoseReport(deps, principal(), { env: {} });
    expect(r.findings.map(f => f.code)).toContain('pgp_no_keys');
  });

  it('on with keys: usable counts, reason codes, findings; never a fingerprint, key id or secret', async () => {
    const base = makeConfig();
    const pgp = pgpConfig({
      soc: [good, { ...good, passphrase: 'canary-wrong-passphrase-K2' }, expired, soon],
      hr: [{ status: 'found', privateKey: 'not a key', passphrase: null }],
    });
    const deps = makeDeps({ accounts, config: { ...base, mail: { ...base.mail, pgp } } });
    const r = await diagnoseReport(deps, principal(), { env: {} });
    expect(r.switches.pgp_enabled).toBe(true);
    expect(r.pgp.accounts).toEqual([
      { account: 'soc', pgp_keys: 4, usable: 2, reasons: { bad_passphrase: 1, expired: 1 }, expiring_soon: 1 },
      { account: 'hr', pgp_keys: 1, usable: 0, reasons: { unreadable: 1 }, expiring_soon: 0 },
    ]);
    const codes = r.findings.map(f => `${f.code}:${f.account ?? ''}`);
    expect(codes).toEqual(expect.arrayContaining(['pgp_key_unusable:soc', 'pgp_key_expired:soc', 'pgp_key_expiring:soc', 'pgp_key_unusable:hr', 'pgp_account_no_usable_key:hr']));
    expect(codes).not.toContain('pgp_no_keys');
    const text = JSON.stringify(r) + allLogText();
    for (const k of [good, expired, soon]) {
      expect(text.toLowerCase()).not.toContain(k.fingerprint.toLowerCase());
      expect(text).not.toContain(k.encryptionKeyId);
      expect(text).not.toContain(k.passphrase!);
    }
    expect(text).not.toContain('canary-wrong-passphrase-K2');
    expect(text).not.toContain(['BEGIN PGP', 'PRIVATE KEY BLOCK'].join(' '));
  });

  it('an account restriction narrows the PGP accounts too', async () => {
    const base = makeConfig();
    const deps = makeDeps({ accounts, config: { ...base, mail: { ...base.mail, pgp: pgpConfig({ soc: [good], hr: [good] }) } } });
    const r = await diagnoseReport(deps, principal({ accounts: ['soc'] }), { env: {} });
    expect(r.pgp.accounts.map(a => a.account)).toEqual(['soc']);
  });
});
