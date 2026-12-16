/**
 * GET /api/v1/diagnose/network (docs/DIAGNOSE.md "Network"): can this container reach what it needs? For every
 * target — each account's IMAP server, the OIDC issuer and JWKS hosts, each webhook allowed host — it runs
 * DNS → TCP → TLS → greeting and gives one verdict:
 *
 *   reachable   everything answered (a certificate problem on an account with tls_verify=false is a note, not a failure)
 *   dns-failed  the name does not resolve here
 *   refused     the address answered with a refusal (nothing listens there, or a firewall rejects)
 *   blocked     no answer in time / no route (a firewall drops the packets)
 *   tls-error   TCP works but the TLS handshake fails, or the certificate is not trusted / does not match the name
 *   unknown     anything else (an unexpected greeting, a reset)
 *
 * The TLS handshake accepts any certificate on purpose (rejectUnauthorized false): it sends nothing after the handshake
 * and reads the certificate to REPORT trust, expiry and name match. It never logs in: IMAP gets the greeting line read (and `STARTTLS` for a STARTTLS account), HTTPS hosts get only
 * the TLS handshake, no request. Nothing of the greeting is returned except its kind. Hosts appear as keyed tokens
 * (src/diagnose/tokens.ts); certificate subjects as tokens, the issuer by name only for well-known public CAs.
 * The `firewall_request` text names the blocked targets in the same tokens; GET /diagnose/bundle/legend translates.
 */
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import type { Deps } from '../types.js';
import { processTokenizer } from './redact.js';
import type { Tokenizer } from './tokens.js';

export const NETWORK_VERDICTS = ['reachable', 'dns-failed', 'refused', 'blocked', 'tls-error', 'unknown'] as const;
export type NetworkVerdict = typeof NETWORK_VERDICTS[number];

export interface NetTarget {
  kind: 'imap' | 'oidc_issuer' | 'oidc_jwks' | 'webhook';
  host: string;
  port: number;
  /** implicit = TLS from the first byte; starttls = IMAP STARTTLS; none = plain TCP (an http webhook). */
  tls: 'implicit' | 'starttls' | 'none';
  /** false: the account accepts any certificate (tls_verify=false); a certificate problem is then only a note. */
  verify: boolean;
  /** The accounts this IMAP target serves (ids). */
  accounts?: string[];
}

export interface StageResult { stage: 'dns' | 'tcp' | 'tls' | 'greeting'; ok: boolean; ms: number; code: string | null }

export interface TargetResult {
  target: string;
  kind: NetTarget['kind'];
  port: number;
  tls_mode: NetTarget['tls'];
  accounts: string[];
  verdict: NetworkVerdict;
  /** One plain sentence: what failed and what it means. */
  detail: string;
  addresses: { v4: number; v6: number };
  stages: StageResult[];
  tls: null | {
    protocol: string | null; cipher: string | null;
    subject: string | null; issuer: string | null;
    expires_in_days: number | null; hostname_match: boolean | null; trusted: boolean; trust_error: string | null;
  };
  greeting: 'ok' | 'preauth' | 'bye' | 'other' | 'none' | null;
}

export interface NetworkReport {
  generated_at: string;
  ms: number;
  tokens_stable: boolean;
  summary: string;
  next_step: string | null;
  counts: Record<NetworkVerdict, number>;
  targets: TargetResult[];
  /** Plain text to hand to whoever runs the firewall; '' when nothing is blocked. */
  firewall_request: string;
}

export interface NetDeps {
  lookup(host: string): Promise<Array<{ address: string; family: number }>>;
  stageTimeoutMs?: number;
}

const DEFAULT_NET: NetDeps = { lookup: host => dns.promises.lookup(host, { all: true, verbatim: true }) };
const MAX_TARGETS = 50;
const CONCURRENCY = 4;

/** Issuers named in clear (public CAs); any other issuer is a keyed token (a private CA name can say who runs it). */
const PUBLIC_CA = /^(?:Let's Encrypt|ISRG|R\d+|E\d+|DigiCert|Sectigo|GlobalSign|Google Trust Services|GTS|Amazon|Microsoft|Entrust|GoDaddy|ZeroSSL|Buypass|Actalis|HARICA|Certum|SSL\.com|IdenTrust|QuoVadis|SwissSign|T-TeleSec|Telia|USERTrust|COMODO|Baltimore|Starfield|Go Daddy|Apple|Cloudflare)\b/i;

/** The targets of this installation, deduplicated (host:port:tls), capped. */
export function networkTargets(deps: Deps): NetTarget[] {
  const out = new Map<string, NetTarget>();
  const add = (t: NetTarget): void => {
    const k = `${t.kind === 'imap' ? 'imap' : 'https'}\u0000${t.host.toLowerCase()}\u0000${t.port}\u0000${t.tls}`;
    const prev = out.get(k);
    if (prev) { prev.accounts = [...new Set([...(prev.accounts ?? []), ...(t.accounts ?? [])])].sort(); prev.verify = prev.verify || t.verify; return; }
    if (out.size < MAX_TARGETS) out.set(k, { ...t, host: t.host.toLowerCase() });
  };
  for (const a of deps.accounts.list()) add({ kind: 'imap', host: a.host, port: a.port, tls: a.tls, verify: a.tls_verify, accounts: [a.id] });
  const auth = deps.config.auth;
  for (const [kind, url] of [['oidc_issuer', auth?.oidcConfigured ? auth.issuer : ''], ['oidc_jwks', auth?.oidcConfigured ? auth.jwksUrl : '']] as const) {
    try {
      if (!url) continue;
      const u = new URL(url);
      add({ kind, host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (u.protocol === 'http:' ? 80 : 443), tls: u.protocol === 'http:' ? 'none' : 'implicit', verify: true });
    } catch { /* an unparsable URL is a config error, reported by the diagnose report */ }
  }
  for (const e of deps.config.webhooks?.allowedHosts ?? []) {
    add({ kind: 'webhook', host: e.host.replace(/^\[|\]$/g, ''), port: e.port, tls: e.scheme === 'https' ? 'implicit' : 'none', verify: true });
  }
  return [...out.values()];
}

function errCode(e: unknown): string {
  const c = (e as { code?: unknown })?.code;
  return typeof c === 'string' && /^[A-Z0-9_]{2,40}$/.test(c) ? c : e instanceof Error && e.name === 'TimeoutError' ? 'ETIMEDOUT' : 'ERROR';
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { onTimeout(); reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); }, ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

/** Reads one CRLF line (≤ 1 KiB), then stops listening. */
function readLine(sock: net.Socket | tls.TLSSocket, ms: number): Promise<string> {
  return withTimeout(new Promise<string>((resolve, reject) => {
    let buf = '';
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1');
      const i = buf.indexOf('\n');
      if (i >= 0 || buf.length > 1024) { cleanup(); resolve(buf.slice(0, i >= 0 ? i : 1024)); }
    };
    const onEnd = (): void => { cleanup(); reject(Object.assign(new Error('closed'), { code: 'ECONNRESET' })); };
    const onErr = (e: Error): void => { cleanup(); reject(e); };
    const cleanup = (): void => { sock.off('data', onData); sock.off('end', onEnd); sock.off('error', onErr); };
    sock.on('data', onData); sock.once('end', onEnd); sock.once('error', onErr);
  }), ms, () => { /* the caller destroys the socket */ });
}

function greetingKind(line: string): TargetResult['greeting'] {
  if (/^\* OK\b/i.test(line)) return 'ok';
  if (/^\* PREAUTH\b/i.test(line)) return 'preauth';
  if (/^\* BYE\b/i.test(line)) return 'bye';
  return line ? 'other' : 'none';
}

const days = (validTo: string | undefined, now: number): number | null => {
  const t = validTo ? Date.parse(validTo) : NaN;
  return Number.isFinite(t) ? Math.floor((t - now) / 86_400_000) : null;
};

async function probe(t: NetTarget, net0: NetDeps, tk: Tokenizer, now: () => number): Promise<TargetResult> {
  const stageMs = Math.max(100, net0.stageTimeoutMs ?? 5000);
  const res: TargetResult = {
    target: tk.token('host', t.host), kind: t.kind, port: t.port, tls_mode: t.tls, accounts: t.accounts ?? [],
    verdict: 'unknown', detail: '', addresses: { v4: 0, v6: 0 }, stages: [], tls: null, greeting: null,
  };
  const stage = (s: StageResult['stage'], t0: number, ok: boolean, code: string | null): void => { res.stages.push({ stage: s, ok, ms: Date.now() - t0, code }); };

  // DNS (an IP literal needs none)
  let addrs: Array<{ address: string; family: number }>;
  let t0 = Date.now();
  if (net.isIP(t.host)) addrs = [{ address: t.host, family: net.isIP(t.host) }];
  else {
    try {
      addrs = await withTimeout(net0.lookup(t.host), stageMs, () => { /* lookup cannot be cancelled */ });
      stage('dns', t0, addrs.length > 0, addrs.length ? null : 'ENOTFOUND');
    } catch (e) {
      stage('dns', t0, false, errCode(e));
      res.verdict = 'dns-failed';
      res.detail = `The name does not resolve from this container (${errCode(e)}): check the DNS server the container uses, or the host name in the configuration.`;
      return res;
    }
    if (!addrs.length) { res.verdict = 'dns-failed'; res.detail = 'The name resolves to no address.'; return res; }
  }
  for (const a of addrs) { if (a.family === 6) res.addresses.v6++; else res.addresses.v4++; }

  // TCP to the first address
  t0 = Date.now();
  let sock: net.Socket | tls.TLSSocket;
  const raw = net.connect({ host: addrs[0].address, port: t.port });
  try {
    sock = await withTimeout(new Promise<net.Socket>((resolve, reject) => {
      raw.once('connect', () => { raw.removeAllListeners('error'); resolve(raw); });
      raw.once('error', reject);
    }), stageMs, () => { raw.destroy(); });
    stage('tcp', t0, true, null);
  } catch (e) {
    const c = errCode(e);
    stage('tcp', t0, false, c);
    res.verdict = c === 'ECONNREFUSED' ? 'refused' : ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES', 'EPERM'].includes(c) ? 'blocked' : 'unknown';
    res.detail = res.verdict === 'refused' ? `The address answered with a refusal on port ${t.port}: nothing listens there, or a firewall rejects the connection.`
      : res.verdict === 'blocked' ? `No answer on port ${t.port} within ${stageMs} ms (${c}): a firewall most likely drops the connection.` : `The connection failed (${c}).`;
    return res;
  }
  sock.on('error', () => { /* reported through the stages */ });
  const trusted = (s: tls.TLSSocket): void => {
    const cert = s.getPeerCertificate();
    const subjectCn = typeof cert?.subject?.CN === 'string' ? cert.subject.CN : '';
    const issuer = [cert?.issuer?.O, cert?.issuer?.CN].find(x => typeof x === 'string' && x) as string | undefined;
    const mismatch = cert && Object.keys(cert).length ? tls.checkServerIdentity(t.host, cert) : new Error('no certificate');
    const authErr = s.authorizationError ? String((s.authorizationError as unknown as { code?: string }).code ?? s.authorizationError) : null;
    res.tls = {
      protocol: s.getProtocol() ?? null, cipher: s.getCipher()?.name ?? null,
      subject: subjectCn ? tk.token('host', subjectCn) : null,
      issuer: issuer ? (PUBLIC_CA.test(issuer) ? issuer.slice(0, 64) : tk.token('text', issuer)) : null,
      expires_in_days: days(cert?.valid_to, now()), hostname_match: mismatch === undefined, trusted: s.authorized, trust_error: authErr && /^[A-Z0-9_]{2,60}$/.test(authErr) ? authErr : authErr ? 'UNTRUSTED' : null,
    };
  };
  const upgrade = async (raw: net.Socket): Promise<tls.TLSSocket> => {
    const t1 = Date.now();
    try {
      const s = await withTimeout(new Promise<tls.TLSSocket>((resolve, reject) => {
        const ts = tls.connect({ socket: raw, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: false });
        ts.once('secureConnect', () => { ts.removeAllListeners('error'); resolve(ts); });
        ts.once('error', reject);
      }), stageMs, () => raw.destroy());
      trusted(s);
      stage('tls', t1, true, null);
      return s;
    } catch (e) {
      stage('tls', t1, false, errCode(e));
      throw Object.assign(new Error('tls'), { tlsCode: errCode(e) });
    }
  };

  try {
    if (t.kind === 'imap') {
      if (t.tls === 'implicit') sock = await upgrade(sock as net.Socket);
      const t2 = Date.now();
      let line = '';
      try { line = await readLine(sock, stageMs); } catch (e) { stage('greeting', t2, false, errCode(e)); res.greeting = 'none'; }
      if (res.greeting !== 'none') {
        const g = greetingKind(line) ?? 'none';
        res.greeting = g;
        stage('greeting', t2, g === 'ok' || g === 'preauth', g === 'ok' || g === 'preauth' ? null : g.toUpperCase());
      }
      if (t.tls === 'starttls' && res.greeting === 'ok') {
        sock.write('A1 STARTTLS\r\n');
        const reply = await readLine(sock, stageMs).catch(() => '');
        if (/^A1 OK\b/i.test(reply)) sock = await upgrade(sock as net.Socket);
        else { stage('tls', Date.now(), false, 'NO_STARTTLS'); }
      }
    } else if (t.tls === 'implicit') {
      sock = await upgrade(sock as net.Socket);
    }
  } catch (e) {
    const code = (e as { tlsCode?: string }).tlsCode;
    if (code) {
      res.verdict = code === 'ETIMEDOUT' || code === 'ECONNRESET' ? 'blocked' : 'tls-error';
      res.detail = res.verdict === 'blocked' ? `TCP connects but the TLS handshake gets no answer or is cut (${code}): a filtering proxy or firewall in between, or a server that does not speak TLS on port ${t.port}.`
        : `The TLS handshake failed (${code}): the server does not speak TLS on port ${t.port} (check the account's tls mode), or it refuses this client's TLS versions.`;
    }
  } finally {
    sock.destroy();
  }
  if (res.detail) return res;

  const tlsStage = res.stages.find(s => s.stage === 'tls');
  const greet = res.stages.find(s => s.stage === 'greeting');
  if (tlsStage && !tlsStage.ok) {
    res.verdict = 'tls-error';
    res.detail = 'The server did not accept STARTTLS: set the account\'s tls mode to implicit (port 993), or check the server.';
  } else if (greet && !greet.ok) {
    res.verdict = 'unknown';
    res.detail = res.greeting === 'none' ? 'Connected, but the server sent no IMAP greeting: is this the IMAP port?' : `Connected, but the greeting is not an IMAP OK (${res.greeting}).`;
  } else if (res.tls && (!res.tls.trusted || res.tls.hostname_match === false) && t.verify) {
    res.verdict = 'tls-error';
    res.detail = res.tls.hostname_match === false ? 'The certificate does not name this host.' : `The certificate is not trusted here (${res.tls.trust_error ?? 'untrusted'}): add the issuing CA with NODE_EXTRA_CA_CERTS, or fix the server's chain.`;
  } else {
    res.verdict = 'reachable';
    const notes: string[] = [];
    if (res.tls && (!res.tls.trusted || res.tls.hostname_match === false)) notes.push('the certificate would not pass verification (accepted because tls_verify=false)');
    if (res.tls?.expires_in_days !== null && res.tls?.expires_in_days !== undefined && res.tls.expires_in_days < 14) notes.push(`the certificate expires in ${res.tls.expires_in_days} day(s)`);
    res.detail = `Reachable${notes.length ? `; note: ${notes.join('; ')}` : ''}.`;
  }
  return res;
}

const KIND_TEXT: Record<NetTarget['kind'], string> = { imap: 'IMAP (mail server)', oidc_issuer: 'HTTPS (OIDC issuer)', oidc_jwks: 'HTTPS (OIDC signing keys)', webhook: 'webhook receiver' };

export async function runNetworkCheck(targets: NetTarget[], opts: { net?: NetDeps; tokenizer?: Tokenizer; now?: () => number } = {}): Promise<NetworkReport> {
  const net0 = opts.net ?? DEFAULT_NET;
  const tk = opts.tokenizer ?? processTokenizer();
  const now = opts.now ?? Date.now;
  const t0 = Date.now();
  const results: TargetResult[] = new Array(targets.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
    while (next < targets.length) {
      const i = next++;
      try { results[i] = await probe(targets[i], net0, tk, now); } catch (e) {
        results[i] = { target: tk.token('host', targets[i].host), kind: targets[i].kind, port: targets[i].port, tls_mode: targets[i].tls, accounts: targets[i].accounts ?? [], verdict: 'unknown', detail: `The check failed (${errCode(e)}).`, addresses: { v4: 0, v6: 0 }, stages: [], tls: null, greeting: null };
      }
    }
  }));
  const counts = Object.fromEntries(NETWORK_VERDICTS.map(v => [v, 0])) as Record<NetworkVerdict, number>;
  for (const r of results) counts[r.verdict]++;
  const bad = results.filter(r => r.verdict === 'blocked' || r.verdict === 'refused');
  const firewall = bad.length ? [
    'Please allow outbound TCP connections from the MailManager container to:',
    ...bad.map(r => `  ${r.target} port ${r.port} — ${KIND_TEXT[r.kind]}${r.verdict === 'refused' ? ' (currently refused)' : ' (currently no answer)'}`),
    '',
    'The host names behind the tokens: GET /api/v1/diagnose/bundle/legend (unrestricted admin).',
  ].join('\n') : '';
  const failing = results.filter(r => r.verdict !== 'reachable');
  return {
    generated_at: new Date(now()).toISOString(), ms: Date.now() - t0, tokens_stable: tk.stable,
    summary: results.length ? `${counts.reachable} of ${results.length} target(s) reachable${failing.length ? `; ${failing.map(r => `${r.target}:${r.port} ${r.verdict}`).join(', ')}` : ''}.` : 'No targets: no account, no OIDC issuer, no webhook host is configured.',
    next_step: bad.length ? 'Send firewall_request to whoever runs the network.' : counts['dns-failed'] ? 'Check the DNS the container uses (and the host names): see the dns-failed targets.' : counts['tls-error'] ? 'See the tls-error targets\' detail.' : null,
    counts, targets: results, firewall_request: firewall,
  };
}

/** Maps an account test (stage + code) onto the network vocabulary. */
export function verdictOfAccountTest(stage: string | null, code: string | null): NetworkVerdict | null {
  if (stage === null || stage === 'login' || stage === 'list') return 'reachable';
  if (stage === 'credential') return null;
  if (stage === 'tls') return 'tls-error';
  if (stage === 'connect') return code === 'timeout' ? 'blocked' : code === 'mailbox_refused' ? 'refused' : 'unknown';
  return 'unknown';
}
