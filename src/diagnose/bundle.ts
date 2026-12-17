/**
 * The paste-safe diagnostic bundle (docs/DIAGNOSE.md "Bundle"): ONE JSON document an operator can attach to an issue
 * or send to whoever helps — GET /api/v1/diagnose/bundle (unrestricted admin, audited `diagnose.bundle`), the CLI
 * `mailmanager diagnose bundle -o file`, and the offline `mailmanager doctor --bundle` (the same format, built from the
 * data directory without a running server).
 *
 * Contents: build, switches, config variable NAMES with set / unset / secret, the diagnose report, the state, storage,
 * the last network check (a fresh one only with ?network=1), error groups, recent log lines (warn and above by
 * default), audit counts by action / outcome / actor kind, schema versions, and every finding sorted with its next
 * step.
 *
 * Paste-safe by two layers:
 *   1. every section is built from counts, codes, times, ids and keyed tokens (src/diagnose/tokens.ts);
 *   2. the whole document then passes the scrubber (scrubDeep): every string and object key — known private values of
 *      this installation (account ids → acct-, hosts → host-, user names → user-, folders → folder-, caller names →
 *      caller-, webhook URLs → hook-) become their tokens, configured secrets become [secret], and generic shapes
 *      (URLs, e-mail addresses, IP addresses, domain names, long key-like strings, PGP key ids) become tokens or
 *      [redacted].
 *
 * The legend (token → value) is a separate answer (GET /api/v1/diagnose/bundle/legend, unrestricted admin, audited)
 * and is never part of a bundle.
 */
import type { Db } from '../db.js';
import { ENV_VARS } from '../env-vars.js';
import type { Tokenizer, TokenClass } from './tokens.js';

export const BUNDLE_FORMAT = 'mailmanager-diagnostic-bundle/1';

export interface Known { cls: TokenClass; value: string }

export interface KnownValues {
  values: Known[];
  /** Values replaced by [secret] wherever they appear (passwords, API keys, webhook secrets, proxy secret). */
  secrets: string[];
  /** Strings never scrubbed (the public build commit). */
  keep: string[];
}

/** Secret-marked variables of the catalog (their values and their JSON leaves are secrets). */
function secretVarNames(): string[] {
  const list = ENV_VARS as unknown as ReadonlyArray<{ name?: unknown; secret?: unknown }>;
  return Array.isArray(list) ? list.filter(v => v && v.secret === true && typeof v.name === 'string').map(v => v.name as string) : [];
}

function jsonLeaves(raw: string): string[] {
  try {
    const out: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') out.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (typeof x === 'string' || typeof x === 'object') walk(x); void k; }
    };
    walk(JSON.parse(raw));
    return out;
  } catch { return []; }
}

const safeAll = <T>(db: Db | null, sql: string, ...args: Array<string | number>): T[] => {
  if (!db) return [];
  try { return db.prepare(sql).all(...args) as T[]; } catch { return []; }
};

/** Every private value of this installation the scrubber must know, from config.db, audit.db and the environment. */
export function collectKnownValues(o: { config: Db | null; audit: Db | null; env: NodeJS.ProcessEnv; authIssuer?: string; jwksUrl?: string; webhookHosts?: string[]; apiKeyNames?: string[]; gitSha?: string | null }): KnownValues {
  const values: Known[] = [];
  const add = (cls: TokenClass, v: unknown): void => { if (typeof v === 'string' && v.trim().length >= 2) values.push({ cls, value: v.trim() }); };
  for (const a of safeAll<{ id: string; name: string; host: string; username: string }>(o.config, 'SELECT id, name, host, username FROM accounts')) {
    add('acct', a.id); add('text', a.name); add('host', a.host); add('user', a.username);
  }
  for (const r of safeAll<{ folder: string; actions: string; name: string }>(o.config, 'SELECT folder, actions, name FROM rules')) {
    add('folder', r.folder); add('text', r.name);
    for (const a of jsonLeavesWithKey(r.actions, 'folder')) add('folder', a);
  }
  for (const w of safeAll<{ folder: string; url: string; name: string }>(o.config, 'SELECT folder, url, name FROM webhooks')) {
    add('folder', w.folder); add('text', w.name); add('hook', w.url);
    try { const u = new URL(w.url); add('host', u.hostname); if (u.pathname.length > 1) add('hook', u.pathname + u.search); } catch { /* not a URL */ }
  }
  for (const t of ['rule_cursors', 'webhook_cursors']) for (const c of safeAll<{ folder: string }>(o.config, `SELECT DISTINCT folder FROM ${t}`)) add('folder', c.folder);
  for (const s of safeAll<{ actor: string; actor_sub: string }>(o.audit, "SELECT DISTINCT actor, actor_sub FROM audit WHERE actor_kind <> 'system' LIMIT 2000")) { add('caller', s.actor_sub); add('caller', s.actor); }
  for (const n of o.apiKeyNames ?? []) { add('caller', `key:${n}`); add('caller', n); }
  for (const u of [o.authIssuer, o.jwksUrl]) { try { if (u) add('host', new URL(u).hostname); } catch { /* not a URL */ } }
  for (const h of o.webhookHosts ?? []) add('host', h.replace(/^\[|\]$/g, ''));
  // the keys of MAILMANAGER_IMAP_CREDENTIALS name user@host[:port]
  try {
    const creds = JSON.parse(o.env.MAILMANAGER_IMAP_CREDENTIALS ?? '{}') as Record<string, unknown>;
    for (const k of Object.keys(creds ?? {})) {
      const at = k.lastIndexOf('@');
      if (at > 0) { add('user', k.slice(0, at)); add('host', k.slice(at + 1).replace(/:\d+$/, '')); }
    }
  } catch { /* not JSON: a config error */ }
  const secrets: string[] = [];
  for (const name of secretVarNames()) {
    const raw = o.env[name];
    if (!raw || !raw.trim()) continue;
    const v = raw.trim();
    if (!v.startsWith('/')) secrets.push(v);
    for (const leaf of jsonLeaves(v)) if (leaf.length >= 6 && !leaf.startsWith('/')) secrets.push(leaf);
  }
  const seen = new Set<string>();
  const dedup = values.filter(k => {
    const key = `${k.cls}\u0000${k.cls === 'host' || k.cls === 'user' ? k.value.toLowerCase() : k.value}`;
    if (seen.has(key) || /^inbox$/i.test(k.value)) return false;
    seen.add(key);
    return true;
  });
  return { values: dedup, secrets: [...new Set(secrets)].filter(s => s.length >= 4), keep: o.gitSha ? [o.gitSha] : [] };
}

function jsonLeavesWithKey(raw: string, key: string): string[] {
  try {
    const out: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === key && typeof x === 'string') out.push(x); else walk(x); }
    };
    walk(JSON.parse(raw));
    return out;
  } catch { return []; }
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const B = '(?<![A-Za-z0-9_.@-])';
const A = '(?![A-Za-z0-9_@-])';

const TLDS = 'com|net|org|io|co|de|uk|nl|fr|eu|us|info|biz|dev|app|cloud|test|example|local|internal|lan|corp|home|arpa|ch|at|be|se|no|dk|fi|it|es|pl|cz|ru|jp|cn|au|ca|br|in|edu|gov|mil|int|me|tv|xyz|online|site|tech|email|mail';
const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const IPV4_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6_RE = /(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Fa-f:])/g;
const DOMAIN_RE = new RegExp(`(?<![A-Za-z0-9_@-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.)+(?:${TLDS})(?![A-Za-z0-9-])`, 'gi');
const LONG_RE = /(?<![A-Za-z0-9])[A-Za-z0-9+_=-]{40,}(?![A-Za-z0-9])/g;
const PGP_RE = /(?<![A-Za-z0-9-])(?:0x)?(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{16})(?![A-Za-z0-9])/g;
const TOKEN_RE = /^(?:host|user|folder|key|caller|hook|pgp|text|acct)-[0-9a-f]{8}$/;

export interface Scrubber { text(s: string): string; deep<T>(v: T): T }

export function createScrubber(known: KnownValues, tk: Tokenizer): Scrubber {
  const keep = new Set(known.keep);
  const secretRes = [...known.secrets].sort((a, b) => b.length - a.length).map(s => new RegExp(esc(s), 'g'));
  const valueRes = [...known.values].sort((a, b) => b.value.length - a.value.length).map(k => ({
    re: new RegExp(`${B}${esc(k.value)}${A}`, k.cls === 'host' || k.cls === 'user' ? 'gi' : 'g'), token: tk.token(k.cls, k.value),
  }));
  const text = (input: string): string => {
    if (!input || keep.has(input) || TOKEN_RE.test(input)) return input;
    let s = input;
    for (const re of secretRes) s = s.replace(re, '[secret]');
    for (const v of valueRes) s = s.replace(v.re, v.token);
    s = s.replace(URL_RE, m => {
      try { const u = new URL(m); return `${u.protocol}//${TOKEN_RE.test(u.hostname) ? u.hostname : tk.token('host', u.hostname)}${u.pathname.length > 1 || u.search ? '/[path]' : ''}`; } catch { return '[url]'; }
    });
    s = s.replace(EMAIL_RE, m => tk.token('user', m));
    s = s.replace(IPV4_RE, m => (m.split('.').every(p => Number(p) <= 255) ? tk.token('host', m) : m));
    s = s.replace(IPV6_RE, m => (/::|[a-f]/i.test(m) && (m.match(/:/g) ?? []).length >= 2 && !/^\d+(?::\d+)+$/.test(m) ? tk.token('host', m) : m));
    s = s.replace(DOMAIN_RE, m => tk.token('host', m));
    s = s.replace(LONG_RE, m => (keep.has(m) ? m : '[redacted]'));
    s = s.replace(PGP_RE, m => (keep.has(m) ? m : tk.token('pgp', m)));
    return s;
  };
  const deep = <T>(v: T): T => {
    if (typeof v === 'string') return text(v) as T;
    if (Array.isArray(v)) return v.map(deep) as T;
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[text(k)] = deep(x);
      return out as T;
    }
    return v;
  };
  return { text, deep };
}

/** The legend: every known value of this installation with its token (never secrets). */
export function buildLegend(known: KnownValues, tk: Tokenizer): Array<{ token: string; class: TokenClass; value: string }> {
  const seen = new Map<string, { token: string; class: TokenClass; value: string }>();
  for (const k of known.values) {
    const token = tk.token(k.cls, k.value);
    if (!seen.has(token)) seen.set(token, { token, class: k.cls, value: k.cls === 'host' || k.cls === 'user' ? k.value.toLowerCase() : k.value });
  }
  return [...seen.values()].sort((a, b) => a.token.localeCompare(b.token));
}

export interface BundleFinding { level: string; code: string; message: string; fix: string; source: string; account?: string }

const LEVEL_ORDER: Record<string, number> = { error: 0, warn: 1, info: 2 };
export function sortFindings(list: BundleFinding[]): BundleFinding[] {
  return [...list].sort((a, b) => (LEVEL_ORDER[a.level] ?? 3) - (LEVEL_ORDER[b.level] ?? 3) || a.code.localeCompare(b.code));
}

/** Audit rows of the last `days` by action / outcome / actor kind (reporting only). */
export function auditCounts(db: Db | null, sinceIso: string): Array<{ action: string; outcome: string; actor_kind: string; events: number }> {
  return safeAll<{ action: string; outcome: string; actor_kind: string; n: number }>(db,
    'SELECT action, outcome, actor_kind, SUM(count) AS n FROM audit WHERE at >= ? GROUP BY action, outcome, actor_kind ORDER BY n DESC LIMIT 500', sinceIso)
    .map(r => ({ action: r.action, outcome: r.outcome, actor_kind: r.actor_kind, events: Number(r.n) }));
}

/** schema_versions of one file. */
export function schemaVersions(db: Db | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of safeAll<{ file: string; version: number }>(db, 'SELECT file, version FROM schema_versions')) out[String(r.file)] = Number(r.version);
  return out;
}
