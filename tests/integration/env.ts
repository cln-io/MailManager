/**
 * The integration environment (docs/TESTING.md), printed by scripts/it-up.sh and set by the CI job:
 *
 *   MM_IT_IMAP_HOST            host of the test Dovecot (localhost: the certificate names localhost + 127.0.0.1)
 *   MM_IT_IMAP_PORT            IMAPS (implicit TLS) of the main profile (MOVE + UIDPLUS)
 *   MM_IT_IMAP_STARTTLS_PORT   IMAP + STARTTLS of the main profile
 *   MM_IT_IMAP_POOR_PORT       IMAPS of the poorer profile (no MOVE, no UIDPLUS)          — optional
 *   MM_IT_IMAP_UNTRUSTED_PORT  IMAPS with a certificate from an unrelated CA              — optional
 *   MM_IT_USERS                JSON { "user@it.example.test": "password", … } (>= 2 users; THROWAWAY values)
 *   MM_IT_CA_FILE              the throwaway CA; must ALSO be in NODE_EXTRA_CA_CERTS (tls_verify stays true)
 *   MM_IT_CONTAINER            the container name, for `docker exec … doveadm kick`       — optional
 *
 * Without MM_IT_IMAP_HOST every suite is skipped (describeIt = describe.skip). With it but incomplete, the suite
 * FAILS: a half-configured run must not pass by skipping.
 */
import { describe } from '@jest/globals';

export interface ItUser { user: string; password: string }

export interface ItEnv {
  host: string;
  port: number;
  starttlsPort: number;
  poorPort: number | null;
  untrustedPort: number | null;
  users: ItUser[];
  caFile: string;
  container: string | null;
}

function port(name: string, required: boolean): number | null {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (required) throw new Error(`integration: ${name} is required when MM_IT_IMAP_HOST is set`);
    return null;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`integration: ${name} is not a port`);
  return n;
}

function read(): ItEnv | null {
  const host = process.env.MM_IT_IMAP_HOST;
  if (!host) return null;
  let users: ItUser[];
  try {
    users = Object.entries(JSON.parse(process.env.MM_IT_USERS ?? '') as Record<string, string>).map(([user, password]) => ({ user, password }));
  } catch {
    throw new Error('integration: MM_IT_USERS must be a JSON object { "user": "password" }');
  }
  if (users.length < 2) throw new Error('integration: MM_IT_USERS needs at least two users');
  const caFile = process.env.MM_IT_CA_FILE ?? '';
  if (!caFile) throw new Error('integration: MM_IT_CA_FILE is required');
  if (process.env.NODE_EXTRA_CA_CERTS !== caFile) {
    throw new Error('integration: NODE_EXTRA_CA_CERTS must name MM_IT_CA_FILE when node starts (the tests keep tls_verify true)');
  }
  return {
    host,
    port: port('MM_IT_IMAP_PORT', true)!,
    starttlsPort: port('MM_IT_IMAP_STARTTLS_PORT', true)!,
    poorPort: port('MM_IT_IMAP_POOR_PORT', false),
    untrustedPort: port('MM_IT_IMAP_UNTRUSTED_PORT', false),
    users,
    caFile,
    container: process.env.MM_IT_CONTAINER || null,
  };
}

export const itEnv: ItEnv | null = read();

/** describe when the integration environment is set, else describe.skip. */
export const describeIt: typeof describe = (itEnv ? describe : describe.skip) as typeof describe;

/** The environment inside a suite (only reached when describeIt ran it). */
export function env(): ItEnv {
  if (!itEnv) throw new Error('integration: environment not set');
  return itEnv;
}
