/**
 * The CLI's REST client: target and token resolution, one request function, the error kinds and exit codes
 * (SCOPE §15: 0 ok, 1 API error, 2 usage, 3 cannot reach). Uses global fetch only.
 *
 * The token is sent in the Authorization header and nowhere else: it is never printed, never part of an error, and
 * main.ts additionally masks it in every line the CLI writes.
 */

export const EXIT = { ok: 0, api: 1, usage: 2, unreachable: 3 } as const;
export type ExitCode = typeof EXIT[keyof typeof EXIT];

export class CliError extends Error {
  constructor(readonly exit: ExitCode, message: string, readonly hint?: string) {
    super(message);
    this.name = 'CliError';
  }
}

export const usageError = (message: string): CliError => new CliError(EXIT.usage, message);

export interface ClientIo {
  env: Record<string, string | undefined>;
  readFile(path: string): string;
  signal?: AbortSignal;
}

/** The /api/v1 base from --url, MAILMANAGER_URL, else http://127.0.0.1:$PORT (inside the container). */
export function resolveBase(urlOpt: string | undefined, env: Record<string, string | undefined>): string {
  const port = (env.PORT ?? '').trim() || '3000';
  const raw = (urlOpt ?? '').trim() || (env.MAILMANAGER_URL ?? '').trim() || `http://127.0.0.1:${port}`;
  let u: URL;
  try { u = new URL(raw); } catch { throw usageError('--url / MAILMANAGER_URL is not a URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw usageError('--url / MAILMANAGER_URL must be http:// or https://');
  if (u.username || u.password) throw usageError('--url / MAILMANAGER_URL must not carry a user name or password; use --token');
  const path = u.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return `${u.origin}${path}/api/v1`;
}

/** The token from --token, else MAILMANAGER_TOKEN; a value starting with / is a file whose content is the token. */
export function resolveToken(tokenOpt: string | undefined, io: ClientIo): string | null {
  const raw = (tokenOpt ?? '').trim() || (io.env.MAILMANAGER_TOKEN ?? '').trim();
  if (!raw) return null;
  if (!raw.startsWith('/')) return raw;
  let content: string;
  try { content = io.readFile(raw); } catch { throw usageError('cannot read the token file named by --token / MAILMANAGER_TOKEN'); }
  const t = content.trim();
  if (!t) throw usageError('the token file named by --token / MAILMANAGER_TOKEN is empty');
  return t;
}

export type QueryValue = string | number | boolean | undefined | null;

export interface RequestOpts {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** Return the reply bytes instead of parsed JSON. */
  binary?: boolean;
  timeoutMs?: number;
}

export interface Reply {
  status: number;
  json: unknown;
  bytes: Uint8Array | null;
  contentType: string;
}

export function buildUrl(base: string, path: string, query?: Record<string, QueryValue>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === false || v === '') continue;
    qs.append(k, String(v));
  }
  const s = qs.toString();
  return `${base}${path}${s ? `?${s}` : ''}`;
}

export const enc = (s: string): string => encodeURIComponent(s);

export interface Client {
  base: string;
  request(method: string, path: string, opts?: RequestOpts): Promise<Reply>;
}

const CODE_RE = /^[a-z][a-z0-9_]{0,40}$/;

export function createClient(base: string, token: string | null, io: ClientIo, version: string): Client {
  return {
    base,
    async request(method, path, opts = {}) {
      if (!token) throw usageError('no token: set MAILMANAGER_TOKEN or pass --token (an API key or an access token)');
      const url = buildUrl(base, path, opts.query);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: opts.binary ? '*/*' : 'application/json',
        'user-agent': `mailmanager-cli/${version}`,
      };
      let body: string | undefined;
      if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body); }
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
      const signal = io.signal ? AbortSignal.any([io.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await fetch(url, { method, headers, body, signal, redirect: 'manual' });
      } catch {
        const origin = new URL(base).origin;
        if (io.signal?.aborted) throw new CliError(EXIT.unreachable, `interrupted while talking to ${origin}`);
        throw new CliError(EXIT.unreachable, timeout.aborted ? `cannot reach ${origin} (timed out)` : `cannot reach ${origin}`);
      }
      const contentType = res.headers.get('content-type') ?? '';
      if (!res.ok) {
        let parsed: unknown = null;
        try { parsed = JSON.parse(await res.text()); } catch { /* not JSON */ }
        const p = parsed as { error?: unknown; message?: unknown; retryable?: unknown; request_id?: unknown } | null;
        if (p && typeof p.error === 'string' && CODE_RE.test(p.error)) {
          const msg = typeof p.message === 'string' ? p.message : '';
          // the request id finds the server's log lines of this call (mailmanager logs history --request-id …)
          const rid = typeof p.request_id === 'string' && /^[A-Za-z0-9._:-]{8,64}$/.test(p.request_id) ? ` (request ${p.request_id})` : '';
          throw new CliError(EXIT.api, `${p.error} — ${msg || `HTTP ${res.status}`}${rid}`, p.retryable === true ? 'retryable: the same request may succeed later' : undefined);
        }
        throw new CliError(EXIT.api, `http_${res.status} — the server answered without an error body (wrong --url, or a proxy in between?)`);
      }
      if (opts.binary) return { status: res.status, json: null, bytes: new Uint8Array(await res.arrayBuffer()), contentType };
      const text = await res.text();
      if (!text) return { status: res.status, json: null, bytes: null, contentType };
      try {
        return { status: res.status, json: JSON.parse(text) as unknown, bytes: null, contentType };
      } catch {
        throw new CliError(EXIT.api, 'invalid_reply — the server answer is not JSON (wrong --url?)');
      }
    },
  };
}
