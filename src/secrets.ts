/**
 * Secrets from the environment, with Docker / Swarm secret support, for the variables listed in SECRET_VARS only.
 *
 * For a secret variable NAME:
 *  - a value starting with `/` is a file path: the file's contents (trailing newline trimmed) are the secret;
 *  - unset or empty, and a file named NAME exists in SECRETS_DIR (default /run/secrets): that file is the secret;
 *  - otherwise the plain value is the secret.
 * Only these names are ever read as files (a general "any value that looks like a path" rule would turn
 * NODE_EXTRA_CA_CERTS and friends into file contents). The secret itself is never logged, nor the path.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SECRET_VARS = ['MAILMANAGER_API_KEYS', 'MAILMANAGER_IMAP_CREDENTIALS', 'MAILMANAGER_UI_PROXY_SECRET', 'MAILMANAGER_PGP_KEYS', 'MAILMANAGER_WEBHOOK_SECRETS'] as const;
export type SecretVar = typeof SECRET_VARS[number];

export type SecretSource = 'env' | 'file' | 'secrets_dir' | 'unset';

export interface SecretResult {
  value: string;
  /** Where the value came from (for the startup line and diagnose; never the value). */
  source: SecretSource;
  error?: string;
}

/** Reads one secret file: the contents with trailing newlines trimmed, or a fixed-text error code. */
export function readSecretFile(path: string): { value: string } | { error: string } {
  if (!path.startsWith('/') || path.split('/').includes('..')) return { error: 'refused_path' };
  try {
    const value = readFileSync(path, 'utf8').replace(/\r?\n+$/, '');
    return value ? { value } : { error: 'empty' };
  } catch (e) {
    return { error: (e as { code?: string }).code ?? 'read_error' };
  }
}

export function readSecret(env: NodeJS.ProcessEnv, name: SecretVar): SecretResult {
  const raw = (env[name] ?? '').trim();
  if (raw.startsWith('/')) {
    const r = readSecretFile(raw);
    if ('error' in r) {
      return { value: '', source: 'file', error: r.error === 'refused_path' ? `${name} names a file path with ".." (refused)` : r.error === 'empty' ? `${name} points at an empty file` : `${name} points at a file that cannot be read (${r.error})` };
    }
    return { value: r.value, source: 'file' };
  }
  if (raw) return { value: raw, source: 'env' };
  const dir = (env.SECRETS_DIR ?? '').trim() || '/run/secrets';
  const file = join(dir, name);
  if (existsSync(file)) {
    const r = readSecretFile(file);
    if ('value' in r) return { value: r.value, source: 'secrets_dir' };
    if (r.error !== 'empty') return { value: '', source: 'secrets_dir', error: `secret file for ${name} in SECRETS_DIR cannot be read (${r.error})` };
  }
  return { value: '', source: 'unset' };
}

/** Where a secret variable would come from, without reading it (diagnose). */
export function secretSource(env: NodeJS.ProcessEnv, name: string): SecretSource {
  const raw = (env[name] ?? '').trim();
  if (raw.startsWith('/')) return 'file';
  if (raw) return 'env';
  const dir = (env.SECRETS_DIR ?? '').trim() || '/run/secrets';
  return existsSync(join(dir, name)) ? 'secrets_dir' : 'unset';
}
