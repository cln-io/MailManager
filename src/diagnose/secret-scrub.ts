/**
 * The secrets every paste-safe answer must never carry (docs/DIAGNOSE.md "Paste-safe tokens"), RESOLVED the way the
 * server resolves them (src/secrets.ts readSecret: inline value, a file path, or the file named after the variable in
 * SECRETS_DIR; and every file a JSON secret names): API key values, IMAP passwords, webhook signing secrets, the UI
 * proxy secret, PGP private-key material and passphrases, the diagnose token key, and every other secret-kind
 * variable's inline value.
 *
 * The list lives only in memory for one build (never cached, never logged, its size never reported). Each value is
 * matched as written AND in its base64 (standard and URL-safe, at the three byte alignments), hex and URL-encoded
 * forms, so a secret that surfaces inside an encoded error is still removed. A multi-line secret (an armored key)
 * also contributes each long line.
 */
import { ENV_VARS } from '../env-vars.js';
import { readSecret, readSecretFile, SECRET_VARS } from '../secrets.js';

/** The shortest secret value considered (shorter strings would remove ordinary words). */
const MIN_SECRET = 6;

export interface ResolvedSecrets {
  /** Every form to replace, longest first. */
  forms: string[];
  /** Secret variables (names only) whose file could not be read here: the pattern rules still apply. */
  unreadable: string[];
  /** The usernames of the credential keys (user@host): tokenized by the bundle, removed after it as a backstop. */
  usernameForms: string[];
}

/**
 * The label fields of ONE element of MAILMANAGER_API_KEYS (name / role / accounts): the only leaves of any secret
 * document that are not secret. Everywhere else every string leaf is secret, whatever its property name.
 */
const API_KEY_LABELS = new Set(['name', 'role', 'accounts']);

function b64Forms(s: string): string[] {
  const out: string[] = [];
  const bytes = Buffer.from(s, 'utf8');
  for (let k = 0; k < 3; k++) {
    const enc = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64').replace(/=+$/, '');
    // drop the characters that depend on the prefix bytes or on the end padding: what is left appears in ANY
    // base64 text that holds the secret at this alignment
    const start = k === 0 ? 0 : 4;
    const total = k + bytes.length;
    const end = total % 3 === 0 ? enc.length : enc.length - ((total % 3) + 1);
    const core = enc.slice(start, Math.max(start, end));
    if (core.length >= 8) { out.push(core); out.push(core.replace(/\+/g, '-').replace(/\//g, '_')); }
  }
  return out;
}

export function secretForms(values: Iterable<string>): string[] {
  const forms = new Set<string>();
  const addValue = (raw: string): void => {
    const v = raw.trim();
    if (v.length < MIN_SECRET) return;
    forms.add(v);
    const hex = Buffer.from(v, 'utf8').toString('hex');
    forms.add(hex); forms.add(hex.toUpperCase());
    for (const f of b64Forms(v)) forms.add(f);
    const url = encodeURIComponent(v);
    if (url !== v) forms.add(url);
    if (/\n/.test(v)) for (const line of v.split(/\r?\n/)) if (line.trim().length >= 16) forms.add(line.trim());
  };
  for (const v of values) addValue(v);
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Resolves every secret value of the environment (see the header). `extra`: values the caller holds (the token key). */
export function resolveSecrets(env: NodeJS.ProcessEnv, extra: string[] = []): ResolvedSecrets {
  const values: string[] = [...extra];
  const usernames: string[] = [];
  const unreadable: string[] = [];
  const fromJson = (text: string, name: string): void => {
    let parsed: unknown;
    // unparseable: the raw text (already listed) and each of its lines are secret — fail closed
    try { parsed = JSON.parse(text); } catch { for (const line of text.split(/\r?\n/)) values.push(line); return; }
    // every string leaf is secret (a file path: its CONTENT too), whatever the property is called
    const walk = (v: unknown): void => {
      if (typeof v === 'string') {
        values.push(v);
        if (v.startsWith('/')) {
          const f = readSecretFile(v);
          if ('value' in f) values.push(f.value);
          else if (!unreadable.includes(name)) unreadable.push(name);
        }
      } else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    if (name === 'MAILMANAGER_API_KEYS' && Array.isArray(parsed)) {
      // schema: [{ name, key, role, accounts? }] — the three labels of each element are skipped, nothing else
      for (const el of parsed) {
        if (el && typeof el === 'object' && !Array.isArray(el)) {
          for (const [k, x] of Object.entries(el)) if (!API_KEY_LABELS.has(k)) walk(x);
        } else walk(el);
      }
      return;
    }
    if (name === 'MAILMANAGER_IMAP_CREDENTIALS' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // the map keys (user@host, optional :port) are identifiers: tokenized by the bundle, removed after it
      for (const k of Object.keys(parsed)) {
        usernames.push(k);
        const at = k.lastIndexOf('@');
        if (at > 0) usernames.push(k.slice(0, at));
      }
    }
    walk(parsed);
  };
  for (const name of SECRET_VARS) {
    const r = readSecret(env, name);
    if (r.error) { unreadable.push(name); continue; }
    if (!r.value) continue;
    values.push(r.value);
    fromJson(r.value, name);
  }
  // every other secret-kind variable (the CLI token, …): its inline value, or its file
  const list = ENV_VARS as unknown as ReadonlyArray<{ name?: unknown; secret?: unknown }>;
  for (const v of Array.isArray(list) ? list : []) {
    if (!v || v.secret !== true || typeof v.name !== 'string' || (SECRET_VARS as readonly string[]).includes(v.name)) continue;
    const raw = (env[v.name] ?? '').trim();
    if (!raw) continue;
    if (raw.startsWith('/')) { const f = readSecretFile(raw); if ('value' in f) values.push(f.value); else unreadable.push(v.name); } else values.push(raw);
  }
  return { forms: secretForms(values), unreadable, usernameForms: secretForms(usernames) };
}

/** Secret-shaped text, whatever its value: API keys of this service, armored / PEM blocks, long opaque strings. */
export const SECRET_PATTERNS: Array<{ re: RegExp; to: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]{3,40}-----[\s\S]*?(?:-----END [A-Z0-9 ]{3,40}-----|$)/g, to: '[pem]' },
  { re: /(?<![A-Za-z0-9])mm_[A-Za-z0-9_-]{8,}/g, to: '[secret]' },
  // 32 = the shortest secret the service accepts (API keys, webhook and proxy secrets)
  { re: /(?<![A-Za-z0-9])[A-Za-z0-9+_=-]{32,}(?![A-Za-z0-9])/g, to: '[redacted]' },
];

/** Removes the secret forms and the secret patterns from one string (`keep`: exact strings left alone). */
export function scrubSecrets(text: string, forms: readonly string[], keep: ReadonlySet<string> = new Set()): string {
  if (!text || keep.has(text)) return text;
  let s = text;
  for (const f of forms) if (s.includes(f)) s = s.split(f).join('[secret]');
  for (const p of SECRET_PATTERNS) s = s.replace(p.re, m => (keep.has(m) ? m : p.to));
  return s;
}

/** The same over a JSON value (strings and object keys). */
export function scrubSecretsDeep<T>(v: T, forms: readonly string[], keep: ReadonlySet<string> = new Set()): T {
  if (typeof v === 'string') return scrubSecrets(v, forms, keep) as T;
  if (Array.isArray(v)) return v.map(x => scrubSecretsDeep(x, forms, keep)) as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[scrubSecrets(k, forms, keep)] = scrubSecretsDeep(x, forms, keep);
    return out as T;
  }
  return v;
}
