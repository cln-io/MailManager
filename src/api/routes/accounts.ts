/**
 * Accounts (docs/SCOPE.md §3, §6): list / get (read), create / change / remove / test (admin).
 * Passwords are never accepted (an unknown body field is refused) and never returned; GET one account says only
 * whether MAILMANAGER_IMAP_CREDENTIALS has an entry for its user and host (`credential: found | missing |
 * unreadable`). A caller with an account allow list sees only those accounts. Creating, deleting, and changing
 * where an account connects (host, port, username, tls, tls_verify) need an admin WITHOUT an account allow list
 * (requireUnrestrictedAdmin): otherwise a restricted admin could point an account at another mailbox's username +
 * host and use a credential provisioned for an account outside its list. A restricted admin may still change
 * name, enabled, allow_writes and poll_interval_sec of its own accounts.
 * After a PATCH or DELETE the account's open connection is dropped (deps.mail.drop).
 */
import type { Router } from 'express';
import { z } from 'zod';
import { ACCOUNT_ID_RE, MailError, type Account, type AccountPatch, type Deps } from '../../types.js';
import { principalMayAccess } from '../../auth/principal.js';
import { log } from '../../log.js';
import { inspectAccountKeys } from '../../mail/pgp/index.js';
import { assertAccountAccess, asyncRoute, parseBody, principalOf, requireRole, requireUnrestrictedAdmin } from '../http.js';

/** PATCH fields that change where an account connects: only an unrestricted admin may change them. */
export const DESTINATION_FIELDS = ['host', 'port', 'username', 'tls', 'tls_verify'] as const;

const HOST = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:.]+\]$/);
const USERNAME = z.string().min(1).max(320).regex(/^[^\s]+$/);
const NAME = z.string().trim().min(1).max(200);

export const accountCreateSchema = z.strictObject({
  id: z.string().regex(ACCOUNT_ID_RE),
  name: NAME,
  host: HOST,
  username: USERNAME,
  port: z.number().int().min(1).max(65535).optional(),
  tls: z.enum(['implicit', 'starttls']).optional(),
  tls_verify: z.boolean().optional(),
  enabled: z.boolean().optional(),
  allow_writes: z.boolean().optional(),
  poll_interval_sec: z.number().int().min(5).max(86_400).optional(),
});

export const accountPatchSchema = accountCreateSchema.omit({ id: true }).partial()
  .refine(v => Object.keys(v).length > 0, { message: 'empty patch' });

export function accountIdParam(raw: unknown): string {
  const id = String(raw ?? '');
  if (!ACCOUNT_ID_RE.test(id)) throw new MailError('account_not_found', 'account not found');
  return id;
}

export function registerAccountRoutes(router: Router, deps: Deps): void {
  const { config, accounts, audit, mail } = deps;

  const credentialState = (a: Account): 'found' | 'missing' | 'unreadable' => config.mail.resolveCredential(a.username, a.host, a.port).status;

  /** PGP state of an account (SCOPE §17): never key material, never a fingerprint. */
  const pgpState = (a: Account): 'configured' | 'missing' | 'disabled' => {
    if (!config.mail.pgp.enabled) return 'disabled';
    return config.mail.pgp.keyCount(a.id) > 0 ? 'configured' : 'missing';
  };

  const insecureTlsCheck = (tlsVerify: boolean | undefined): void => {
    if (tlsVerify === false && !config.mail.allowInsecureTls) {
      throw new MailError('invalid_argument', 'tls_verify false needs MAILMANAGER_ALLOW_INSECURE_TLS=true');
    }
  };

  router.get('/accounts', requireRole('read'), asyncRoute((_req, res) => {
    const p = principalOf(res);
    res.json({ accounts: accounts.list().filter(a => principalMayAccess(p, a.id)).map(a => ({ ...a, pgp: pgpState(a) })) });
  }));

  router.post('/accounts', requireRole('admin'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const body = parseBody(accountCreateSchema, req);
    requireUnrestrictedAdmin(p);
    insecureTlsCheck(body.tls_verify);
    const a = audit.begin({ principal: p, via: 'rest', action: 'account.create', accountId: body.id, args: body });
    try {
      const created = accounts.create(body);
      a.done('ok');
      log.api.info('account created', { account: created.id });
      res.status(201).json({ account: created, credential: credentialState(created), pgp: pgpState(created) });
    } catch (e) {
      a.done('error', e instanceof MailError ? e.code : 'internal');
      throw e;
    }
  }));

  router.get('/accounts/:id', requireRole('read'), asyncRoute((req, res) => {
    const p = principalOf(res);
    const id = accountIdParam(req.params.id);
    assertAccountAccess(p, id);
    const acc = accounts.get(id);
    if (!acc) throw new MailError('account_not_found', 'account not found');
    res.json({ account: acc, credential: credentialState(acc), pgp: pgpState(acc) });
  }));

  // The configured PGP keys of one account, public facts only (SCOPE §17): an admin without an account restriction
  router.get('/accounts/:id/pgp', requireRole('admin'), asyncRoute(async (req, res) => {
    const p = principalOf(res);
    const id = accountIdParam(req.params.id);
    requireUnrestrictedAdmin(p, 'the PGP key report needs an admin without an account restriction');
    if (!accounts.get(id)) throw new MailError('account_not_found', 'account not found');
    if (!config.mail.pgp.enabled) throw new MailError('pgp_disabled', 'PGP decryption is turned off on this service (MAILMANAGER_PGP_ENABLED).');
    const keys = await inspectAccountKeys(config.mail.pgp, id);
    log.api.info('pgp key report', { account: id, keys: keys.length, usable: keys.filter(k => k.usable).length });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: id, enabled: true, keys });
  }));

  router.patch('/accounts/:id', requireRole('admin'), asyncRoute(async (req, res) => {
    const p = principalOf(res);
    const id = accountIdParam(req.params.id);
    assertAccountAccess(p, id);
    const patch = parseBody(accountPatchSchema, req) as AccountPatch;
    if (DESTINATION_FIELDS.some(f => patch[f] !== undefined)) requireUnrestrictedAdmin(p);
    insecureTlsCheck(patch.tls_verify);
    if (!accounts.get(id)) throw new MailError('account_not_found', 'account not found');
    const a = audit.begin({ principal: p, via: 'rest', action: 'account.update', accountId: id, args: patch });
    let updated: Account;
    try {
      updated = accounts.update(id, patch);
      a.done('ok');
    } catch (e) {
      a.done('error', e instanceof MailError ? e.code : 'internal');
      throw e;
    }
    await mail.drop(id);
    log.api.info('account updated', { account: id, fields: Object.keys(patch).sort() });
    res.json({ account: updated, credential: credentialState(updated), pgp: pgpState(updated) });
  }));

  router.delete('/accounts/:id', requireRole('admin'), asyncRoute(async (req, res) => {
    const p = principalOf(res);
    const id = accountIdParam(req.params.id);
    requireUnrestrictedAdmin(p);
    if (!accounts.get(id)) throw new MailError('account_not_found', 'account not found');
    const a = audit.begin({ principal: p, via: 'rest', action: 'account.delete', accountId: id, args: { id } });
    let removed: boolean;
    try {
      removed = accounts.remove(id);
      a.done(removed ? 'ok' : 'error', removed ? null : 'account_not_found');
    } catch (e) {
      a.done('error', e instanceof MailError ? e.code : 'internal');
      throw e;
    }
    await mail.drop(id);
    if (removed) { try { deps.diag?.trace.stop(id); } catch { /* the trace row goes with the account's diag rows */ } }
    if (!removed) throw new MailError('account_not_found', 'account not found');
    log.api.info('account removed', { account: id });
    res.json({ ok: true });
  }));

  router.post('/accounts/:id/test', requireRole('admin'), asyncRoute(async (req, res) => {
    const p = principalOf(res);
    const id = accountIdParam(req.params.id);
    res.json(await mail.testAccount(p, id, { via: 'rest' }));
  }));
}
