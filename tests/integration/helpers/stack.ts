/**
 * The real stack on the integration server: the test harness (tests/helpers/app.ts: real createApp, real stores,
 * real MailService) with the REAL imapBackendFactory instead of the fake, and accounts pointing at the test
 * Dovecot. `opened` counts connection attempts (the factory is wrapped, never replaced).
 */
import { imapBackendFactory } from '../../../src/mail/imap/index.js';
import { createRuleEngine } from '../../../src/rules/engine.js';
import type { AccountCreate, MailBackendFactory, Principal, RuleEngine } from '../../../src/types.js';
import { startHarness, type Harness } from '../../helpers/app.js';
import { env, type ItUser } from '../env.js';

export interface ItAccount {
  id: string;
  user: ItUser;
  /** Default the main profile's IMAPS port. */
  port?: number;
  tls?: 'implicit' | 'starttls';
  allow_writes?: boolean;
  /** The password put in MAILMANAGER_IMAP_CREDENTIALS (default the user's real one); null = no entry at all. */
  password?: string | null;
  poll_interval_sec?: number;
}

export interface ItStack extends Harness {
  opened: () => number;
  /** A rule engine over this stack's stores and MailService (not started: tests call pollAccount). */
  engine: () => RuleEngine;
}

export const ADMIN: Principal = Object.freeze({
  kind: 'api_key', name: 'it-admin', sub: 'key:it-admin', role: 'admin', groups: [], scopes: [], clientId: '', accounts: null,
}) as Principal;

/** Defaults of the suite: small byte cap (fast "large" messages), short timeouts, writes on unless overridden. */
export const IT_MAX_BYTES = 300_000;

export function alice(): ItUser { return env().users[0]; }
export function bob(): ItUser { return env().users[1]; }
export function carol(): ItUser | null { return env().users[2] ?? null; }

export async function startIt(accounts: ItAccount[], extraEnv: Record<string, string | undefined> = {}): Promise<ItStack> {
  const e = env();
  const creds: Record<string, string> = {};
  const rows: AccountCreate[] = accounts.map(a => {
    const port = a.port ?? e.port;
    if (a.password !== null) creds[`${a.user.user}@${e.host}:${port}`] = a.password ?? a.user.password;
    return {
      id: a.id, name: `integration ${a.id}`, host: e.host, port, tls: a.tls ?? 'implicit', tls_verify: true,
      username: a.user.user, allow_writes: a.allow_writes ?? true, poll_interval_sec: a.poll_interval_sec ?? 60,
    };
  });
  let opened = 0;
  const factory: MailBackendFactory = {
    open: (account, config, signal) => { opened++; return imapBackendFactory.open(account, config, signal); },
  };
  const h = await startHarness({
    accounts: rows,
    factory,
    env: {
      MAILMANAGER_IMAP_CREDENTIALS: JSON.stringify(creds),
      MAILMANAGER_WRITES_ENABLED: 'true',
      MAILMANAGER_MAX_MESSAGE_BYTES: String(IT_MAX_BYTES),
      MAILMANAGER_IMAP_CONNECT_TIMEOUT_MS: '10000',
      MAILMANAGER_IMAP_OP_TIMEOUT_MS: '60000',
      ...extraEnv,
    },
  });
  return {
    ...h,
    opened: () => opened,
    engine: () => createRuleEngine({ config: h.config, accounts: h.deps.accounts, rules: h.deps.rules, mail: h.deps.mail }),
  };
}
