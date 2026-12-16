/**
 * The CLI in process (main(argv, io)) against a tiny node:http server that plays the REST API. Nothing from the
 * other modules is needed: argument parsing, URL / query building, the auth header, exit codes, table output, the
 * confirmation prompt, and the rule that the token is never printed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { main, type CliIo } from '../../src/cli/main.js';

const TOKEN = 'mm_testtoken0123456789abcdefghijklmnopqrstu';

interface Seen { method: string; path: string; query: URLSearchParams; auth: string | undefined; body: string }
let seen: Seen[] = [];
type Handler = (s: Seen) => { status?: number; json?: unknown; raw?: Buffer; type?: string };
let routes: Record<string, Handler> = {};
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://x');
      const s: Seen = { method: req.method ?? '', path: u.pathname, query: u.searchParams, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(s);
      const h = routes[`${s.method} ${s.path}`];
      if (!h) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not_found', message: 'No such route.', retryable: false })); return; }
      const r = h(s);
      if (r.raw) { res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'message/rfc822' }); res.end(r.raw); return; }
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(r.json === undefined ? '' : JSON.stringify(r.json));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

beforeEach(() => { seen = []; routes = {}; });

interface RunOpts { env?: Record<string, string>; tty?: boolean; stdinTTY?: boolean; stdin?: string; answer?: string; columns?: number; signal?: AbortSignal; onSleep?: () => void }

async function run(argv: string[], o: RunOpts = {}): Promise<{ code: number; out: string; err: string; bytes: Uint8Array[]; prompts: string[]; written: Record<string, Uint8Array> }> {
  let out = ''; let err = '';
  const bytes: Uint8Array[] = [];
  const prompts: string[] = [];
  const written: Record<string, Uint8Array> = {};
  const io: CliIo = {
    env: { MAILMANAGER_URL: base, MAILMANAGER_TOKEN: TOKEN, ...(o.env ?? {}) },
    stdout: { write: c => { if (typeof c === 'string') out += c; else bytes.push(c); }, isTTY: o.tty ?? false, columns: o.columns },
    stderr: { write: c => { err += c; } },
    stdinIsTTY: o.stdinTTY ?? false,
    readStdin: async () => o.stdin ?? '',
    prompt: async q => { prompts.push(q); return o.answer ?? ''; },
    readFile: p => fs.readFileSync(p, 'utf8'),
    writeFile: (p, b) => { written[p] = b; },
    sleep: async () => { o.onSleep?.(); await new Promise(r => setTimeout(r, 1)); },
    signal: o.signal,
  };
  const code = await main(argv, io);
  return { code, out, err, bytes, prompts, written };
}

describe('target, token, auth header', () => {
  it('sends the bearer token and builds /api/v1 URLs from MAILMANAGER_URL', async () => {
    routes['GET /api/v1/diagnose/whoami'] = () => ({ json: { kind: 'api_key', role: 'admin', role_source: 'api_key', groups: [], scopes: [] } });
    const r = await run(['whoami']);
    expect(r.code).toBe(0);
    expect(seen[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(r.out).toContain('role_source');
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it('accepts --url with a trailing /api/v1 and a path prefix', async () => {
    routes['GET /prefix/api/v1/status'] = () => ({ json: { ok: true } });
    expect((await run(['--url', `${base}/prefix/api/v1/`, 'status'])).code).toBe(0);
    expect(seen[0].path).toBe('/prefix/api/v1/status');
  });

  it('reads a --token starting with / from that file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cli-'));
    const file = path.join(dir, 'token');
    fs.writeFileSync(file, 'mm_fromfile0123456789abcdefghijklmnopqrs\n');
    routes['GET /api/v1/status'] = () => ({ json: {} });
    await run(['status', '--token', file]);
    expect(seen[0].auth).toBe('Bearer mm_fromfile0123456789abcdefghijklmnopqrs');
    fs.rmSync(dir, { recursive: true });
  });

  it('no token is a usage error (2), without a request', async () => {
    const r = await run(['status'], { env: { MAILMANAGER_TOKEN: '' } });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/no token/);
    expect(seen).toHaveLength(0);
  });

  it('an unreadable token file is a usage error that does not print the token', async () => {
    const r = await run(['status', '--token', '/nonexistent/token-file']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/cannot read the token file/);
  });

  it('defaults to http://127.0.0.1:$PORT when no URL is given', async () => {
    const r = await run(['status'], { env: { MAILMANAGER_URL: '', PORT: '1' } });
    expect(r.code).toBe(3);
    expect(r.err).toBe('error: cannot reach http://127.0.0.1:1\n');
  });
});

describe('exit codes and error output', () => {
  it('an API error prints code — message, the retryable hint, exit 1', async () => {
    routes['GET /api/v1/status'] = () => ({ status: 503, json: { error: 'mailbox_unavailable', message: 'The mailbox server cannot be reached.', retryable: true } });
    const r = await run(['status']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('error: mailbox_unavailable — The mailbox server cannot be reached.');
    expect(r.err).toContain('hint: retryable');
  });

  it('a non-JSON error is still exit 1', async () => {
    routes['GET /api/v1/status'] = () => ({ status: 502, raw: Buffer.from('<html>bad gateway</html>'), type: 'text/html' });
    const r = await run(['status']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/http_502/);
  });

  it('a network failure is exit 3 naming only the origin', async () => {
    const r = await run(['status', '--url', 'http://127.0.0.1:1/some/path?x=secret']);
    expect(r.code).toBe(3);
    expect(r.err).toBe('error: cannot reach http://127.0.0.1:1\n');
  });

  it('usage errors are exit 2: unknown command, unknown option, missing argument, bad number', async () => {
    expect((await run(['frobnicate'])).code).toBe(2);
    expect((await run(['status', '--bogus'])).code).toBe(2);
    expect((await run(['accounts', 'get'])).code).toBe(2);
    expect((await run(['accounts'])).err).toMatch(/needs a subcommand/);
    expect((await run(['messages', 'list', 'soc', '--limit', '999'])).code).toBe(2);
    expect((await run(['--url', 'ftp://x.example.test', 'status'])).code).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it('the token never appears, even when the server echoes it or it is passed as an argument', async () => {
    routes['GET /api/v1/status'] = s => ({ status: 401, json: { error: 'unauthorized', message: `bad ${s.auth}`, retryable: false } });
    const r1 = await run(['status', '--token', TOKEN]);
    expect(r1.code).toBe(1);
    expect(r1.err).not.toContain(TOKEN);
    const r2 = await run(['status', `--token=${TOKEN}`, '--nonsense']);
    expect(r2.code).toBe(2);
    expect(r2.out + r2.err).not.toContain(TOKEN);
    const r3 = await run(['accounts', 'get', TOKEN, 'extra']);
    expect(r3.out + r3.err).not.toContain(TOKEN);
  });
});

describe('help', () => {
  it('help lists every command; help <command> shows options and an example', async () => {
    const all = await run(['help']);
    expect(all.code).toBe(0);
    for (const c of ['status', 'whoami', 'diagnose', 'logs', 'accounts create', 'messages raw', 'rules test', 'rule-runs', 'audit']) expect(all.out).toContain(c);
    const one = await run(['help', 'messages', 'list']);
    expect(one.out).toContain('--before-uid');
    expect(one.out).toContain('example: mailmanager messages list');
    expect((await run(['messages', 'flag', '--help'])).out).toContain('--add <flag>');
    const none = await run([]);
    expect(none.code).toBe(2);
    expect(none.out).toContain('usage: mailmanager');
  });
});

describe('queries and bodies', () => {
  it('messages list builds the query and prints an aligned table with the subject cut to the width', async () => {
    routes['GET /api/v1/accounts/soc/messages'] = () => ({ json: {
      folder: 'INBOX', uidvalidity: 1, next_before_uid: 41,
      messages: [{ id: 'm_WyJJTkJPWCIsMSw0Ml0', received_at: '2026-12-16T09:00:00.000Z', seen: false, flagged: true, has_attachments: false, from: [{ name: 'Alice', address: 'alice@example.test' }], subject: `Quarterly report ${'x'.repeat(200)}\u001b[31mred` }],
    } });
    const r = await run(['messages', 'list', 'soc', '--folder', 'Archive/2026', '--unseen', '--from', 'alice', '--limit', '20', '--before-uid', '100'], { columns: 100 });
    expect(r.code).toBe(0);
    const q = seen[0].query;
    expect(Object.fromEntries(q)).toEqual({ folder: 'Archive/2026', unseen: 'true', from: 'alice', limit: '20', before_uid: '100' });
    const lines = r.out.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^RECEIVED\s+FLAGS\s+FROM\s+ID\s+SUBJECT$/);
    expect(lines[1]).toContain('m_WyJJTkJPWCIsMSw0Ml0');
    expect(lines[1]).toContain('NF-');
    expect(lines[1].length).toBeLessThanOrEqual(100);
    expect(lines[1].endsWith('…')).toBe(true);
    expect(r.out).not.toContain('\u001b');
    expect(r.out).toContain('next page: --before-uid 41');
  });

  it('--json prints the server reply as is', async () => {
    const reply = { accounts: [{ id: 'soc', name: 'SOC', enabled: true }] };
    routes['GET /api/v1/accounts'] = () => ({ json: reply });
    const r = await run(['accounts', 'list', '--json']);
    expect(JSON.parse(r.out)).toEqual(reply);
  });

  it('accounts list renders a table', async () => {
    routes['GET /api/v1/accounts'] = () => ({ json: { accounts: [{ id: 'soc', name: 'SOC box', enabled: true, allow_writes: false, tls: 'implicit', last_ok_at: null, last_error: 'timeout' }] } });
    const r = await run(['accounts', 'list']);
    expect(r.out.split('\n')[0]).toMatch(/^ID\s+ENABLED\s+WRITES\s+TLS\s+LAST_OK\s+LAST_ERROR\s+NAME$/);
    expect(r.out).toMatch(/soc\s+yes\s+no\s+implicit\s+-\s+timeout\s+SOC box/);
  });

  it('accounts create sends the mapped body (with --yes)', async () => {
    routes['POST /api/v1/accounts'] = () => ({ status: 201, json: { account: { id: 'soc' }, credential: 'found' } });
    const r = await run(['accounts', 'create', 'soc', '--host', 'imap.example.test', '--user', 'soc@example.test', '--port', '993', '--no-tls-verify', '--allow-writes', '--yes']);
    expect(r.code).toBe(0);
    expect(JSON.parse(seen[0].body)).toEqual({ id: 'soc', name: 'soc', host: 'imap.example.test', username: 'soc@example.test', port: 993, tls_verify: false, allow_writes: true });
  });

  it('accounts update sends only the given fields; none is a usage error', async () => {
    routes['PATCH /api/v1/accounts/soc'] = () => ({ json: { account: { id: 'soc' }, credential: 'found' } });
    await run(['accounts', 'update', 'soc', '--no-enabled', '--poll-interval', '120', '-y']);
    expect(JSON.parse(seen[0].body)).toEqual({ enabled: false, poll_interval_sec: 120 });
    expect((await run(['accounts', 'update', 'soc', '-y'])).code).toBe(2);
  });

  it('messages flag sends repeatable --add / --remove', async () => {
    routes['POST /api/v1/accounts/soc/messages/m_x/flags'] = () => ({ json: { ok: true, new_id: null } });
    await run(['messages', 'flag', 'soc', 'm_x', '--add', '\\Seen', '--add', 'triaged', '--remove', '\\Flagged', '--yes']);
    expect(JSON.parse(seen[0].body)).toEqual({ add: ['\\Seen', 'triaged'], remove: ['\\Flagged'] });
  });

  it('messages move sends destination and expect_message_id; ids are URL-encoded', async () => {
    routes['POST /api/v1/accounts/soc/messages/m_a%2Fb/move'] = () => ({ json: { ok: true, new_id: 'm_new' } });
    const r = await run(['messages', 'move', 'soc', 'm_a/b', 'Archive', '--expect-message-id', '<1@example.test>', '--yes']);
    expect(r.code).toBe(0);
    expect(JSON.parse(seen[0].body)).toEqual({ destination: 'Archive', expect_message_id: '<1@example.test>' });
    expect(r.out).toContain('new id: m_new');
  });

  it('audit and rule-runs pass their filters', async () => {
    routes['GET /api/v1/audit'] = () => ({ json: { entries: [{ id: 7, at: '2026-12-16T10:00:00Z', actor: 'op', via: 'rest', action: 'message.move', account_id: 'soc', outcome: 'ok', code: null }], next_before_id: 7 } });
    const a = await run(['audit', '--actor', 'op', '--action', 'message.move', '--account', 'soc', '--before-id', '50']);
    expect(Object.fromEntries(seen[0].query)).toEqual({ actor: 'op', action: 'message.move', account: 'soc', before_id: '50' });
    expect(a.out).toContain('older: --before-id 7');
    routes['GET /api/v1/accounts/soc/rule-runs'] = () => ({ json: { runs: [], next_before_id: null } });
    await run(['rule-runs', 'soc', '--rule', '3', '--limit', '5']);
    expect(Object.fromEntries(seen[1].query)).toEqual({ rule_id: '3', limit: '5' });
  });

  it('a reply without the expected list is an API error, not an empty table', async () => {
    routes['GET /api/v1/accounts'] = () => ({ json: [{ id: 'soc' }] });
    const r = await run(['accounts', 'list']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('unexpected reply from the server: no "accounts" list');
  });

  it('rules create reads JSON from --file or stdin; bad JSON is a usage error', async () => {
    routes['POST /api/v1/accounts/soc/rules'] = s => ({ status: 201, json: { id: 3, ...JSON.parse(s.body) } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cli-'));
    const file = path.join(dir, 'rule.json');
    fs.writeFileSync(file, JSON.stringify({ name: 'r', match: { mode: 'all', conditions: [] }, actions: [] }));
    expect((await run(['rules', 'create', 'soc', '--file', file, '--yes'])).out).toContain('created rule 3');
    expect(JSON.parse(seen[0].body)).toMatchObject({ name: 'r' });
    expect((await run(['rules', 'create', 'soc', '--yes'], { stdin: '{"name":"s","match":{"mode":"any","conditions":[]},"actions":[]}' })).code).toBe(0);
    expect(JSON.parse(seen[1].body)).toMatchObject({ name: 's' });
    expect((await run(['rules', 'create', 'soc', '--yes'], { stdin: '{nope' })).code).toBe(2);
    expect((await run(['rules', 'create', 'soc', '--yes'], { stdinTTY: true })).code).toBe(2);
    fs.rmSync(dir, { recursive: true });
  });
});

describe('confirmation', () => {
  beforeEach(() => { routes['DELETE /api/v1/accounts/old'] = () => ({ status: 204 }); });

  it('without --yes and not on a terminal: refuses with exit 2 and sends nothing', async () => {
    const r = await run(['accounts', 'delete', 'old']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/pass --yes/);
    expect(seen).toHaveLength(0);
  });

  it('on a terminal: asks; "n" aborts, "y" proceeds', async () => {
    const no = await run(['accounts', 'delete', 'old'], { stdinTTY: true, answer: 'n' });
    expect(no.code).toBe(0);
    expect(no.prompts[0]).toMatch(/Delete account old.*\[y\/N\]/);
    expect(seen).toHaveLength(0);
    const yes = await run(['accounts', 'delete', 'old'], { stdinTTY: true, answer: 'y' });
    expect(yes.code).toBe(0);
    expect(seen.map(s => s.method)).toEqual(['DELETE']);
  });

  it('--yes skips the prompt', async () => {
    const r = await run(['accounts', 'delete', 'old', '--yes'], { stdinTTY: true });
    expect(r.prompts).toEqual([]);
    expect(seen).toHaveLength(1);
  });
});

describe('raw downloads', () => {
  const RAW = Buffer.from('From: a@example.test\r\nSubject: x\r\n\r\nbody\u0000ÿ');
  beforeEach(() => { routes['GET /api/v1/accounts/soc/messages/m_1/raw'] = () => ({ raw: RAW }); });

  it('-o writes the bytes to the file', async () => {
    const r = await run(['messages', 'raw', 'soc', 'm_1', '-o', 'out.eml']);
    expect(r.code).toBe(0);
    expect(Buffer.from(r.written['out.eml'])).toEqual(RAW);
  });

  it('refuses to write binary to a terminal', async () => {
    const r = await run(['messages', 'raw', 'soc', 'm_1'], { tty: true });
    expect(r.code).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it('writes the bytes to a pipe', async () => {
    const r = await run(['messages', 'raw', 'soc', 'm_1']);
    expect(Buffer.concat(r.bytes)).toEqual(RAW);
  });
});

describe('diagnose and logs', () => {
  it('diagnose prints facts, accounts and findings', async () => {
    routes['GET /api/v1/diagnose'] = () => ({ json: {
      generated_at: '2026-12-16T10:00:00.000Z', build: { version: '0.1.0', git_sha: null, node: 'v26' },
      config: { ok: true, errors: 0, variables_in_errors: [] }, switches: { writes_enabled: false, mcp_enabled: false, oidc_configured: true, api_keys: 1 },
      rule_engine: { enabled: false, running: false }, db: { writable: true, schema_version: 1 },
      accounts: [{ id: 'soc', enabled: true, allow_writes: false, host: 'host-0a1b2c3d', credential: 'missing', connected: false, last_ok_at: null, last_error: null, rules: { enabled: 1, total: 2 } }],
      findings: [{ level: 'error', code: 'account_no_credential', message: 'No entry matches.', fix: 'Add one.', account: 'soc' }],
    } });
    const r = await run(['diagnose']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/host-0a1b2c3d\s+missing/);
    expect(r.out).toContain('ERROR account_no_credential [account soc]');
    expect(r.out).toContain('fix: Add one.');
  });

  it('colour only on a terminal and never with NO_COLOR', async () => {
    routes['GET /api/v1/diagnose/logs'] = () => ({ json: { ring: true, last_seq: 1, lines: [{ seq: 1, t: '2026-12-16T10:00:00.000Z', level: 'warn', ch: 'mail', msg: 'mailbox unavailable', account: 'soc' }] } });
    expect((await run(['logs'], { tty: true })).out).toContain('\u001b[33m');
    expect((await run(['logs'], { tty: true, env: { NO_COLOR: '1' } })).out).not.toContain('\u001b');
    const plain = await run(['logs', '--level', 'warn', '--ch', 'mail', '--limit', '10']);
    expect(plain.out).toBe('2026-12-16T10:00:00.000Z WARN  mail  mailbox unavailable account=soc\n');
    expect(Object.fromEntries(seen.at(-1)!.query)).toEqual({ level: 'warn', ch: 'mail', limit: '10' });
  });

  it('logs --follow polls with since + after until interrupted', async () => {
    let n = 0;
    routes['GET /api/v1/diagnose/logs'] = () => {
      n++;
      return { json: { ring: true, last_seq: n, lines: [{ seq: n, t: `2026-12-16T10:00:0${n}.000Z`, level: 'info', ch: 'app', msg: `line ${n}` }] } };
    };
    const ac = new AbortController();
    let sleeps = 0;
    const r = await run(['logs', '--follow'], { signal: ac.signal, onSleep: () => { if (++sleeps === 3) ac.abort(); } });
    expect(r.code).toBe(0);
    expect(r.out).toContain('line 1');
    expect(r.out).toContain('line 3');
    expect(seen[1].query.get('after')).toBe('1');
    expect(seen[1].query.get('since')).toBe('2026-12-16T10:00:01.000Z');
    expect(seen[2].query.get('after')).toBe('2');
  });

  it('accounts test uses the diagnose route and shows the failed stage', async () => {
    routes['POST /api/v1/diagnose/accounts/soc/test'] = () => ({ json: { account: 'soc', ok: false, stage: 'login', code: 'mailbox_auth_failed', folders: null, capabilities: ['IMAP4REV1'], ms: 230, stages: [{ stage: 'credential', ms: 2, ok: true }, { stage: 'login', ms: 228, ok: false }] } });
    const r = await run(['accounts', 'test', 'soc']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('FAILED at stage login: mailbox_auth_failed (230 ms)');
    expect(r.out).toContain('stages: credential ok 2 ms, login FAILED 228 ms');
  });
});
