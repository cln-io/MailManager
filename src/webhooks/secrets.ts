/**
 * Webhook signing secrets (docs/WEBHOOKS.md "Authenticity"). They never enter the API or the database.
 *
 * MAILMANAGER_WEBHOOK_SECRETS (a secret variable: a value starting with `/` is a file, unset = the file of the same
 * name in SECRETS_DIR) is a JSON object:
 *   { "<account id>/<webhook name>": "<secret>", "*": "<default secret>" }
 * a value is the secret itself (at least 32 characters, no spaces) or a file path starting with `/`.
 *
 * The variable (and every file it names) is RE-READ at every lookup: a rotated secret file is used from the next
 * send on. Startup validation reports a malformed value as a configuration error naming the entry's POSITION only
 * (keys name accounts and webhooks; values are secrets). At send time a value that no longer parses or validates
 * answers `missing` / `unreadable`, and nothing is sent (state no_secret).
 */
import { readSecret, readSecretFile } from '../secrets.js';
import { ACCOUNT_ID_RE, WEBHOOK_NAME_RE, type WebhookSecretResult } from '../types.js';

export const WEBHOOK_SECRET_MIN_LENGTH = 32;
const VAR = 'MAILMANAGER_WEBHOOK_SECRETS';

function keyOk(k: string): boolean {
  if (k === '*') return true;
  const i = k.indexOf('/');
  return i > 0 && ACCOUNT_ID_RE.test(k.slice(0, i)) && WEBHOOK_NAME_RE.test(k.slice(i + 1));
}

function secretOk(s: string): boolean {
  return s.length >= WEBHOOK_SECRET_MIN_LENGTH && !/\s/.test(s);
}

/** Parses the JSON text; problems are pushed to `errors` (when given) by position. null = not usable at all. */
export function parseWebhookSecrets(raw: string, errors?: string[]): Map<string, string> | null {
  if (!raw.trim()) return new Map();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    errors?.push(`${VAR} is not valid JSON (expected an object keyed "<account id>/<webhook name>" or "*")`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors?.push(`${VAR} must be a JSON object keyed "<account id>/<webhook name>" or "*"`);
    return null;
  }
  const map = new Map<string, string>();
  Object.entries(parsed as Record<string, unknown>).forEach(([k, v], i) => {
    const at = `${VAR} entry #${i + 1}`;
    if (!keyOk(k)) { errors?.push(`${at}: key is not "<account id>/<webhook name>" or "*"`); return; }
    if (typeof v !== 'string' || !v.trim()) { errors?.push(`${at}: value must be a secret string or a file path starting with /`); return; }
    const value = v.trim();
    if (!value.startsWith('/') && !secretOk(value)) { errors?.push(`${at}: a secret must be at least ${WEBHOOK_SECRET_MIN_LENGTH} characters without spaces`); return; }
    map.set(k, value);
  });
  return map;
}

/**
 * Startup check + the resolver. Only the variable's raw value and SECRETS_DIR are captured from `env`; the files
 * are read on every call.
 */
export function webhookSecretResolver(env: NodeJS.ProcessEnv, errors: string[]): (accountId: string, name: string) => WebhookSecretResult {
  const snapshot: NodeJS.ProcessEnv = { [VAR]: env[VAR], SECRETS_DIR: env.SECRETS_DIR };
  const first = readSecret(snapshot, VAR);
  if (first.error) errors.push(first.error);
  else parseWebhookSecrets(first.value, errors);

  return (accountId, name) => {
    const r = readSecret(snapshot, VAR);
    if (r.error) return { status: 'unreadable' };
    const map = parseWebhookSecrets(r.value);
    if (!map) return { status: 'unreadable' };
    const value = map.get(`${accountId}/${name}`) ?? map.get('*');
    if (value === undefined) return { status: 'missing' };
    if (!value.startsWith('/')) return { status: 'found', secret: value };
    const f = readSecretFile(value);
    if (!('value' in f) || !secretOk(f.value)) return { status: 'unreadable' };
    return { status: 'found', secret: f.value };
  };
}
