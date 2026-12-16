/**
 * The PGP part of the diagnose report (SCOPE §17, docs/DIAGNOSE.md): counts and reason codes only — never a
 * fingerprint, a key id, a file path or any key material (they identify people). The key check (unlock with the
 * passphrase, expiry, encryption subkey) needs the PGP library and runs only while MAILMANAGER_PGP_ENABLED is on.
 */
import { log } from '../log.js';
import { inspectAccountKeys } from '../mail/pgp/index.js';
import type { Deps } from '../types.js';
import type { DiagnoseReport, Finding } from './report.js';

export const PGP_REASONS = ['unreadable', 'bad_passphrase', 'expired', 'no_encryption_subkey'] as const;
export type PgpReason = typeof PGP_REASONS[number];

export interface PgpAccountView {
  account: string;
  /** Keys configured for the account in MAILMANAGER_PGP_KEYS. */
  pgp_keys: number;
  /** Keys that can decrypt now (null: not checked — PGP off, or the check failed). */
  usable: number | null;
  /** Unusable keys by reason code. */
  reasons: Partial<Record<PgpReason, number>>;
  /** Usable keys that expire within 30 days. */
  expiring_soon: number;
}

export interface PgpSection {
  enabled: boolean;
  max_decrypted_bytes: number;
  accounts: PgpAccountView[];
}

const SOON_MS = 30 * 86_400_000;

/** The synchronous part (no library): switch, bound, key counts per visible account. */
export function pgpCounts(deps: Deps, accountIds: string[]): PgpSection {
  const p = deps.config.mail?.pgp;
  const count = (id: string): number => { try { return Math.max(0, Number(p?.keyCount(id)) || 0); } catch { return 0; } };
  return {
    enabled: p?.enabled === true,
    max_decrypted_bytes: Number(p?.maxDecryptedBytes) || 0,
    accounts: accountIds.map(id => ({ account: id, pgp_keys: count(id), usable: null, reasons: {}, expiring_soon: 0 })),
  };
}

const finding = (level: Finding['level'], code: string, message: string, fix: string, account?: string): Finding =>
  ({ level, code, message, fix, ...(account ? { account } : {}) });

/** Fills usable / reasons / expiring_soon (PGP on only) and adds the PGP findings; findings are re-sorted. */
export async function addPgpKeyFacts(report: DiagnoseReport, deps: Deps, now = new Date()): Promise<DiagnoseReport> {
  const section = report.pgp;
  const cfg = deps.config.mail?.pgp;
  if (!section.enabled || !cfg) return report;
  const findings = report.findings;
  const total = section.accounts.reduce((n, a) => n + a.pgp_keys, 0);
  if (total === 0) {
    let configuredAnywhere = false;
    try { configuredAnywhere = (deps.accounts.list()).some(a => cfg.keyCount(a.id) > 0); } catch { /* counts only */ }
    if (!configuredAnywhere) findings.push(finding('warn', 'pgp_no_keys', 'PGP decryption is enabled but MAILMANAGER_PGP_KEYS has no key for any account: nothing can be decrypted.', 'Add the accounts\' private keys to MAILMANAGER_PGP_KEYS (docs/PGP.md), or set MAILMANAGER_PGP_ENABLED=false.'));
  }
  for (const a of section.accounts) {
    if (a.pgp_keys === 0) continue;
    const t0 = Date.now();
    try {
      const keys = await inspectAccountKeys(cfg, a.account, now);
      a.usable = keys.filter(k => k.usable).length;
      for (const k of keys) {
        if (!k.usable && k.reason && (PGP_REASONS as readonly string[]).includes(k.reason)) a.reasons[k.reason as PgpReason] = (a.reasons[k.reason as PgpReason] ?? 0) + 1;
        if (k.usable && k.expires_at && Date.parse(k.expires_at) - now.getTime() < SOON_MS) a.expiring_soon++;
      }
    } catch (e) {
      log.app.warn('diagnose: PGP key check failed', { account: a.account, code: e instanceof Error ? e.name : 'unknown', ms: Date.now() - t0 });
      continue;
    }
    const cannotUnlock = (a.reasons.bad_passphrase ?? 0) + (a.reasons.unreadable ?? 0);
    if (cannotUnlock) findings.push(finding('error', 'pgp_key_unusable', 'A configured PGP key of this account cannot be read or unlocked (see pgp.accounts[].reasons: unreadable / bad_passphrase).', 'Check the private_key file or value and the passphrase in MAILMANAGER_PGP_KEYS; "mailmanager accounts pgp <id>" shows which key.', a.account));
    if (a.reasons.expired) findings.push(finding('warn', 'pgp_key_expired', 'A configured PGP key of this account has expired: mail encrypted to it after the expiry is unusual, and old mail still needs it.', 'Keep the key while old mail needs it; add the new key in front (rotation, docs/PGP.md).', a.account));
    if (a.reasons.no_encryption_subkey) findings.push(finding('warn', 'pgp_key_no_encryption', 'A configured PGP key of this account has no usable encryption subkey (revoked or signing-only).', 'Export the key with its encryption subkey (docs/PGP.md), or remove it.', a.account));
    if (a.expiring_soon) findings.push(finding('info', 'pgp_key_expiring', 'A configured PGP key of this account expires within 30 days.', 'Extend the key\'s expiry (the private key file must then be replaced), or plan the rotation (docs/PGP.md).', a.account));
    if (a.usable === 0) findings.push(finding('error', 'pgp_account_no_usable_key', 'No configured PGP key of this account can decrypt right now.', 'Fix the keys named in pgp.accounts[].reasons ("mailmanager accounts pgp <id>").', a.account));
  }
  const order: Record<Finding['level'], number> = { error: 0, warn: 1, info: 2 };
  findings.sort((x, y) => order[x.level] - order[y.level]);
  return report;
}
