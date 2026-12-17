/**
 * THE command table: help text and dispatch both come from here (docs/CLI.md). Each command is a thin call of one
 * REST route plus its human rendering; with --json the reply is printed as the server sent it.
 */
import type { Account, AccountTestResult, AuditEntry, FolderInfo, FolderStatus, MessageDetail, MessagePage, Rule, RuleRun, Webhook, WebhookDelivery, WebhookSendResult } from '../types.js';
import { CliError, EXIT, enc, usageError } from './client.js';
import type { Command, Ctx, OptSpec, Values } from './context.js';
import { clean, cleanBlock, cut, facts, generic, paint, table, type Paint } from './output.js';

// ---------------------------------------------------------------- small helpers

const str = (v: Values, k: string): string | undefined => {
  const x = v[k];
  return typeof x === 'string' && x !== '' ? x : undefined;
};
const strs = (v: Values, k: string): string[] => {
  const x = v[k];
  return Array.isArray(x) ? x : typeof x === 'string' ? [x] : [];
};
const bool = (v: Values, k: string): boolean | undefined => (typeof v[k] === 'boolean' ? v[k] as boolean : undefined);

function int(v: Values, k: string, min: number, max: number): number | undefined {
  const x = str(v, k);
  if (x === undefined) return undefined;
  if (!/^\d+$/.test(x) || Number(x) < min || Number(x) > max) throw usageError(`--${k} must be a whole number from ${min} to ${max}`);
  return Number(x);
}

// ---------------------------------------------------------------- webhooks

const WEBHOOK_OPTIONS: Record<string, OptSpec> = {
  'hook-url': { type: 'string', arg: 'url', desc: 'the receiver: an https URL on a host in MAILMANAGER_WEBHOOK_ALLOWED_HOSTS (no user:password@, no #fragment); --url stays the MailManager server' },
  folder: { type: 'string', arg: 'folder', desc: 'folder to watch (default INBOX)' },
  payload: { type: 'string', arg: 'ids|envelope', desc: 'ids (default; no mail content) or envelope (subject, addresses, date, …)' },
  enabled: { type: 'boolean', desc: 'webhook enabled (--no-enabled to turn off)' },
};

function webhookBody(v: Values): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (str(v, 'hook-url') !== undefined) body.url = str(v, 'hook-url');
  for (const k of ['folder', 'payload'] as const) if (str(v, k) !== undefined) body[k] = str(v, k);
  if (bool(v, 'enabled') !== undefined) body.enabled = bool(v, 'enabled');
  return body;
}

/**
 * The server's exact reply shapes (docs/API.md). `field` reads one key of an object reply and refuses anything
 * else: the CLI never guesses a shape (tests/cli/e2e.test.ts runs every command against the real app).
 */
interface AccountReply { account: Account; credential: 'found' | 'missing' | 'unreadable'; pgp?: 'configured' | 'missing' | 'disabled' }

interface PgpKeyReply {
  account: string;
  keys: Array<{ index: number; fingerprint: string | null; key_ids: string[]; algorithm: string | null; created_at: string | null; expires_at: string | null; usable: boolean; reason: string | null }>;
}
interface RuleRunsReply { runs: RuleRun[]; next_before_id: number | null }
interface AuditReply { entries: AuditEntry[]; next_before_id: number | null }
type WebhookView = Webhook & { state: string; url_has_query: boolean };
interface WebhookDeliveriesReply { deliveries: Array<WebhookDelivery & { created_at: string }>; next_before_id: number | null }
interface RuleTestReply { rule_id: number; folder: string; uidvalidity: number; messages: Array<{ id: string; uid: number; subject: string; matched: boolean; actions: Array<{ type: string }> }> }

function field<T>(json: unknown, key: string, kind: 'array' | 'object'): T {
  const v = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>)[key] : undefined;
  const ok = kind === 'array' ? Array.isArray(v) : !!v && typeof v === 'object' && !Array.isArray(v);
  if (!ok) throw new CliError(EXIT.api, `unexpected reply from the server: no "${key}" ${kind === 'array' ? 'list' : 'object'} (a different server version?)`);
  return v as T;
}

const yn = (b: unknown): string => (b === true ? 'yes' : b === false ? 'no' : '-');
const mib = (n: unknown): string => (typeof n === 'number' ? `${(n / 1_048_576).toFixed(2)} MiB` : '?');
type DbFacts = { size_bytes?: unknown; wal_bytes?: unknown; tables?: Record<string, unknown>; bounds?: Record<string, unknown> } | undefined;
/** ", 0.42 MiB (wal 0.00 MiB)" — the diagnose report's database size. */
const dbSize = (db: DbFacts): string => (db?.size_bytes === undefined ? '' : `, ${mib(db.size_bytes)}${typeof db.wal_bytes === 'number' ? ` (wal ${mib(db.wal_bytes)})` : ''}`);
/** "audit 120/5000 (floor 24 h), rule_runs 40/5000, 30 days" — rows of the two log tables against their caps. */
const dbRows = (db: DbFacts): string => {
  const cap = (v: unknown): string => (v === 0 ? 'no cap' : String(v ?? '?'));
  const b = db?.bounds ?? {};
  const floor = typeof b.audit_min_keep_hours === 'number' && b.audit_min_keep_hours > 0 ? ` (floor ${b.audit_min_keep_hours} h)` : '';
  return `audit ${db?.tables?.audit ?? '?'}/${cap(b.audit_max_rows)}${floor}, rule_runs ${db?.tables?.rule_runs ?? '?'}/${cap(b.rule_runs_max_rows)}, ${b.retention_days === 0 ? 'no age bound' : `${b.retention_days ?? '?'} days`}`;
};

const addr = (list: unknown): string => (Array.isArray(list)
  ? list.map(a => { const x = a as { name?: string; address?: string }; return x.name ? `${x.name} <${x.address ?? ''}>` : (x.address ?? ''); }).join(', ')
  : '');

const LEVEL_COLOR: Record<string, Paint> = { error: 'red', warn: 'yellow', info: 'blue', debug: 'gray' };

function out(ctx: Ctx, json: unknown, human: () => void): void {
  if (ctx.json) ctx.printJson(json); else human();
}

async function readJsonInput(ctx: Ctx, file: string | undefined): Promise<unknown> {
  let text: string;
  if (file) {
    try { text = ctx.io.readFile(file); } catch { throw usageError('cannot read the --file'); }
  } else if (!ctx.io.stdinIsTTY) {
    text = await ctx.io.readStdin();
  } else {
    throw usageError('give the rule as JSON with --file rule.json or on stdin');
  }
  try { return JSON.parse(text) as unknown; } catch { throw usageError('the rule is not valid JSON'); }
}

async function confirmOrStop(ctx: Ctx, question: string): Promise<boolean> {
  if (await ctx.confirm(question)) return true;
  ctx.io.stderr.write('aborted: nothing was changed\n');
  return false;
}

// ---------------------------------------------------------------- options shared by several commands

const ACCOUNT_OPTS: Record<string, OptSpec> = {
  name: { type: 'string', arg: 'text', desc: 'display name (create: defaults to the id)' },
  host: { type: 'string', arg: 'host', desc: 'IMAP server host name' },
  port: { type: 'string', arg: 'n', desc: 'IMAP port (default 993)' },
  user: { type: 'string', arg: 'name', desc: 'IMAP user name (the password comes from MAILMANAGER_IMAP_CREDENTIALS)' },
  tls: { type: 'string', arg: 'implicit|starttls', desc: 'TLS mode' },
  'tls-verify': { type: 'boolean', desc: 'check the server certificate (--no-tls-verify to turn off)' },
  enabled: { type: 'boolean', desc: 'account enabled (--no-enabled to disable)' },
  'allow-writes': { type: 'boolean', desc: 'allow move / copy / flags on this account (--no-allow-writes)' },
  'poll-interval': { type: 'string', arg: 'sec', desc: 'rule engine poll interval in seconds' },
};

function accountBody(v: Values): Record<string, unknown> {
  const b: Record<string, unknown> = {};
  const name = str(v, 'name'); if (name !== undefined) b.name = name;
  const host = str(v, 'host'); if (host !== undefined) b.host = host;
  const port = int(v, 'port', 1, 65535); if (port !== undefined) b.port = port;
  const user = str(v, 'user'); if (user !== undefined) b.username = user;
  const tls = str(v, 'tls');
  if (tls !== undefined) {
    if (tls !== 'implicit' && tls !== 'starttls') throw usageError('--tls must be implicit or starttls');
    b.tls = tls;
  }
  const tv = bool(v, 'tls-verify'); if (tv !== undefined) b.tls_verify = tv;
  const en = bool(v, 'enabled'); if (en !== undefined) b.enabled = en;
  const aw = bool(v, 'allow-writes'); if (aw !== undefined) b.allow_writes = aw;
  const pi = int(v, 'poll-interval', 1, 86_400); if (pi !== undefined) b.poll_interval_sec = pi;
  return b;
}

const EXPECT: Record<string, OptSpec> = {
  'expect-message-id': { type: 'string', arg: '<id@host>', desc: 'refuse (409 message_changed) unless the message has this Message-ID' },
};

// ---------------------------------------------------------------- renderers

/** diagnose: PGP switch and key counts (counts and reason codes only, as the report carries). */
function pgpDiag(p: unknown): string {
  const g = p as { enabled?: boolean; accounts?: Array<{ account: string; pgp_keys: number; usable: number | null }> } | undefined;
  if (!g?.enabled) return 'off';
  const parts = (g.accounts ?? []).filter(a => a.pgp_keys > 0).map(a => `${clean(a.account)} ${a.usable ?? '?'}/${a.pgp_keys} usable`);
  return `on${parts.length ? `: ${parts.join(', ')}` : ', no keys'}`;
}

/** One line of PGP state for `messages get` (never says "verified": signatures are not checked). */
function pgpLine(m: MessageDetail): string | null {
  const g = m.pgp;
  if (!g?.encrypted) return null;
  const parts = [`encrypted (${g.kind ?? '?'})`];
  if (g.decrypted) parts.push(g.coverage === 'full' ? 'decrypted' : 'PARTIALLY encrypted — decrypted parts only');
  else parts.push(g.can_decrypt ? 'can decrypt: use --decrypt' : 'no matching key');
  if (g.signed) parts.push('signed, signature not verified');
  return parts.join('; ');
}

/** The decrypted content, never mixed with what was not encrypted (SCOPE §17). */
function printDecrypted(ctx: Ctx, m: MessageDetail): void {
  const g = m.pgp;
  if (g.coverage !== 'full') {
    ctx.print('PARTIALLY ENCRYPTED — text outside the PGP block was not encrypted');
    ctx.print();
  }
  if (g.blocks) {
    for (const b of g.blocks) {
      ctx.print(`--- decrypted PGP block ${b.index} (signature not verified) ---`);
      ctx.print(b.decrypted ? cleanBlock(b.text) : `[not decrypted: ${clean(b.code ?? 'decryption_failed')}]`);
      if (b.text_truncated) ctx.print('[text cut at MAILMANAGER_TEXT_CLIP_CHARS]');
    }
  } else {
    ctx.print('--- decrypted content (signature not verified) ---');
    ctx.print(cleanBlock(m.text));
    if (m.text_truncated) ctx.print('[text cut at MAILMANAGER_TEXT_CLIP_CHARS]');
  }
  if (typeof g.cleartext_outside === 'string' && g.cleartext_outside.trim()) {
    ctx.print();
    ctx.print('--- NOT ENCRYPTED: text outside the PGP block(s) (anyone could have written it) ---');
    ctx.print(cleanBlock(g.cleartext_outside));
    if (g.cleartext_outside_truncated) ctx.print('[text cut]');
  }
  if (g.html_omitted) ctx.print('[the unencrypted HTML part is not shown]');
  if (g.unencrypted_parts_omitted) ctx.print(`[${g.unencrypted_parts_omitted} unencrypted part(s) outside the encrypted container not shown]`);
}

function printAccountsTable(ctx: Ctx, list: Account[]): void {
  ctx.printLines(table(['ID', 'ENABLED', 'WRITES', 'TLS', 'LAST_OK', 'LAST_ERROR', 'NAME'],
    list.map(a => [a.id, yn(a.enabled), yn(a.allow_writes), a.tls, a.last_ok_at, a.last_error, a.name]), { width: ctx.width, color: ctx.color, keep: [0] }));
}

function printLogLine(ctx: Ctx, l: Record<string, unknown>): void {
  const extra = Object.entries(l).filter(([k]) => !['t', 'level', 'ch', 'msg', 'seq'].includes(k)).map(([k, x]) => `${clean(k)}=${clean(x)}`).join(' ');
  const level = clean(l.level).toUpperCase().padEnd(5);
  ctx.print(cut(`${clean(l.t)} ${paint(ctx.color, LEVEL_COLOR[String(l.level)] ?? 'gray', level)} ${clean(l.ch).padEnd(5)} ${clean(l.msg)}${extra ? ` ${extra}` : ''}`, ctx.width + (ctx.color ? 9 : 0)));
}

interface ErrorGroupView {
  id: number; state: string; level: string; ch: string; code: string | null; template: string; frame: string | null; count: number;
  first_seen: string; last_seen: string; versions: string[]; last_request_id: string | null; last_run_id: string | null; account_id: string | null;
  state_at: string | null; state_by: string | null; samples?: Array<{ at: string; request_id: string | null; run_id: string | null; account_id: string | null; fields: Record<string, unknown> }>;
}

function printErrorGroup(ctx: Ctx, g: ErrorGroupView): void {
  ctx.printLines(facts([
    ['id', g.id], ['state', `${g.state}${g.state_by ? ` (${g.state_by}, ${g.state_at ?? '-'})` : ''}`], ['what', g.template], ['channel', g.ch], ['code', g.code ?? '-'],
    ['where', g.frame ?? '-'], ['count', g.count], ['first seen', g.first_seen], ['last seen', g.last_seen], ['versions', (g.versions ?? []).join(', ')],
    ['account', g.account_id ?? '-'], ['last request', g.last_request_id ?? '-'], ['last run', g.last_run_id ?? '-'],
  ], ctx.width));
  for (const x of g.samples ?? []) {
    ctx.print(`sample ${clean(x.at)}${x.request_id ? ` request ${clean(x.request_id)}` : ''}${x.run_id ? ` run ${clean(x.run_id)}` : ''}: ${Object.entries(x.fields ?? {}).map(([k, val]) => `${clean(k)}=${clean(val)}`).join(' ')}`);
  }
}

interface Finding { level: string; code: string; message: string; fix: string; account?: string }

function printFindings(ctx: Ctx, list: Finding[]): void {
  if (!list.length) { ctx.print(paint(ctx.color, 'green', 'no findings')); return; }
  for (const f of list) {
    const lv = clean(f.level).toUpperCase().padEnd(5);
    ctx.print(`${paint(ctx.color, LEVEL_COLOR[f.level] ?? 'gray', lv)} ${clean(f.code)}${f.account ? ` [account ${clean(f.account)}]` : ''}`);
    ctx.print(`      ${clean(f.message)}`);
    ctx.print(`      fix: ${clean(f.fix)}`);
  }
}

// ---------------------------------------------------------------- the table

export const COMMANDS: Command[] = [
  {
    name: 'status', args: [], summary: 'accounts with connection state, switches, rule engine state',
    example: 'mailmanager status',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/status');
      out(ctx, r.json, () => ctx.printLines(generic(r.json, ctx.width)));
    },
  },
  {
    name: 'whoami', args: [], summary: 'how the server authenticated this token: kind, role, the rule that gave it',
    example: 'mailmanager whoami',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/diagnose/whoami');
      out(ctx, r.json, () => ctx.printLines(generic(r.json, ctx.width)));
    },
  },
  {
    name: 'diagnose', args: [], summary: 'the paste-safe diagnose report: config check, accounts, findings (admin)',
    example: 'mailmanager diagnose',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/diagnose');
      out(ctx, r.json, () => {
        const d = r.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rendering a known reply
        ctx.printLines(facts([
          ['generated', d.generated_at],
          ['version', `${d.build?.version ?? '-'}${d.build?.git_sha ? ` (${d.build.git_sha})` : ''}, node ${d.build?.node ?? '-'}`],
          ['config', d.config?.ok ? 'ok' : `${d.config?.errors ?? '?'} error(s): ${(d.config?.variables_in_errors ?? []).join(', ') || '-'}`],
          ['writes', d.switches?.writes_enabled ? 'on' : 'off'],
          ['rules engine', `${d.rule_engine?.enabled ? 'enabled' : 'off'}${d.rule_engine?.running ? ', running' : ''}`],
          ['mcp', d.switches?.mcp_enabled ? 'on' : 'off'],
          ['pgp', pgpDiag(d.pgp)],
          ['login', `oidc ${d.switches?.oidc_configured ? 'configured' : 'not configured'}, ${d.switches?.api_keys ?? 0} API key(s)`],
          ['database', `${d.db?.writable === false ? 'NOT writable' : 'writable'}, schema ${d.db?.schema_version ?? '?'}${dbSize(d.db)}`],
          ['database rows', dbRows(d.db)],
        ], ctx.width));
        ctx.print();
        ctx.print('accounts:');
        const accts = Array.isArray(d.accounts) ? d.accounts as Array<Record<string, any>> : []; // eslint-disable-line @typescript-eslint/no-explicit-any
        ctx.printLines(table(['ID', 'ENABLED', 'WRITES', 'HOST', 'CREDENTIAL', 'CONNECTED', 'LAST_OK', 'LAST_ERROR', 'RULES'],
          accts.map(a => [a.id, yn(a.enabled), yn(a.allow_writes), a.host, a.credential, yn(a.connected), a.last_ok_at, a.last_error, `${a.rules?.enabled ?? 0}/${a.rules?.total ?? 0}`]),
          { width: ctx.width, color: ctx.color, flex: 8 }));
        ctx.print();
        ctx.print('findings:');
        printFindings(ctx, Array.isArray(d.findings) ? d.findings as Finding[] : []);
      });
    },
  },
  {
    name: 'logs', args: [], summary: 'recent log lines from the server\'s in-memory ring (admin)',
    example: 'mailmanager logs --level warn --follow',
    options: {
      level: { type: 'string', arg: 'debug|info|warn|error', desc: 'minimum level' },
      ch: { type: 'string', arg: 'channel', desc: 'one channel: app, api, mcp, tool, mail, rules, audit, auth, db, webhooks' },
      since: { type: 'string', arg: 'iso-time', desc: 'only lines at or after this time' },
      limit: { type: 'string', arg: 'n', desc: 'at most n lines (1-1000, default 200)' },
      'request-id': { type: 'string', arg: 'id', desc: 'only the lines of this request (X-Request-Id / request_id of an error reply)' },
      'run-id': { type: 'string', arg: 'id', desc: 'only the lines of this background run' },
      follow: { type: 'boolean', short: 'f', desc: 'keep polling every 2 s for new lines (Ctrl-C stops)' },
    },
    async run(ctx, _pos, v) {
      const level = str(v, 'level');
      if (level && !['debug', 'info', 'warn', 'error'].includes(level)) throw usageError('--level must be debug, info, warn or error');
      const query = { level, ch: str(v, 'ch'), since: str(v, 'since'), limit: int(v, 'limit', 1, 1000), request_id: str(v, 'request-id'), run_id: str(v, 'run-id') };
      let r = await ctx.client.request('GET', '/diagnose/logs', { query });
      type LogsReply = { ring?: boolean; lines?: Array<Record<string, unknown>>; last_seq?: number };
      const show = (reply: LogsReply): void => {
        if (ctx.json) { for (const l of reply.lines ?? []) ctx.print(JSON.stringify(l)); return; }
        for (const l of reply.lines ?? []) printLogLine(ctx, l);
      };
      const first = r.json as LogsReply;
      if (!v.follow) {
        if (ctx.json) ctx.printJson(first); else {
          if (first.ring === false) ctx.io.stderr.write('note: the server keeps no log ring (MAILMANAGER_LOG_RING_SIZE=0)\n');
          show(first);
        }
        return;
      }
      show(first);
      let after = typeof first.last_seq === 'number' ? first.last_seq : 0;
      let since = query.since;
      const lastT = (first.lines ?? []).at(-1)?.t;
      if (typeof lastT === 'string') since = lastT;
      const signal = ctx.io.signal;
      while (!signal?.aborted) {
        await ctx.io.sleep(2000, signal);
        if (signal?.aborted) break;
        try {
          r = await ctx.client.request('GET', '/diagnose/logs', { query: { level: query.level, ch: query.ch, request_id: query.request_id, run_id: query.run_id, since, after, limit: 1000 } });
        } catch (e) {
          if (signal?.aborted) break;
          throw e;
        }
        const page = r.json as LogsReply;
        show(page);
        if (typeof page.last_seq === 'number') after = page.last_seq;
        const t = (page.lines ?? []).at(-1)?.t;
        if (typeof t === 'string') since = t;
      }
    },
  },

  {
    name: 'diagnose state', args: [], summary: 'what the server is doing now: connections, folder progress, rules, webhooks, process (admin)',
    example: 'mailmanager diagnose state',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/diagnose/state');
      out(ctx, r.json, () => {
        const d = r.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rendering a known reply
        const accts = field<Array<Record<string, any>>>(d, 'accounts', 'array'); // eslint-disable-line @typescript-eslint/no-explicit-any
        ctx.print(clean(d.summary));
        if (d.next_step) ctx.print(`next step: ${clean(d.next_step)}`);
        if (d.scoped) ctx.print('(limited to your accounts: instance-level sections are not shown)');
        for (const k of ['process', 'rules', 'watcher', 'sender', 'diagnostics']) {
          const sec = d[k];
          if (!sec) continue;
          ctx.print();
          ctx.print(`${k}: ${clean(sec.summary)}`);
          if (sec.next_step) ctx.print(`  next step: ${clean(sec.next_step)}`);
        }
        ctx.print();
        ctx.printLines(table(['ACCOUNT', 'STATE', 'FAILS', 'LAST_ERROR', 'LAST_OK', 'SUMMARY'],
          accts.map(a => [a.id, a.connection?.state, a.connection?.consecutive_failures, a.connection?.last_error_code ?? '-', a.connection?.last_ok_at ?? '-', a.summary]), { width: ctx.width, color: ctx.color, flex: 5 }));
        const rows: unknown[][] = [];
        for (const a of accts) for (const [who, x] of [['rules', a.rules], ['webhooks', a.webhooks]] as const) {
          for (const f of x?.folders ?? []) rows.push([a.id, who, f.folder, f.cursor_uid ?? '-', f.uidnext ?? '-', f.lag ?? '-', f.last_poll_at ?? '-', f.last_code ?? '-']);
        }
        if (rows.length) {
          ctx.print();
          ctx.printLines(table(['ACCOUNT', 'BY', 'FOLDER', 'CURSOR', 'UIDNEXT', 'LAG', 'LAST_POLL', 'LAST_CODE'], rows, { width: ctx.width, color: ctx.color, flex: 2 }));
        }
      });
    },
  },
  {
    name: 'diagnose network', args: [], summary: 'can the server reach its mail servers, OIDC and webhook hosts? DNS, TCP, TLS, greeting (admin)',
    example: 'mailmanager diagnose network',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/diagnose/network', { timeoutMs: 180_000 });
      out(ctx, r.json, () => {
        const d = r.json as { summary: string; next_step: string | null; targets: Array<Record<string, any>>; firewall_request: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
        const list = field<Array<Record<string, any>>>(d, 'targets', 'array'); // eslint-disable-line @typescript-eslint/no-explicit-any
        ctx.print(clean(d.summary));
        ctx.printLines(table(['TARGET', 'PORT', 'KIND', 'VERDICT', 'STAGES', 'TLS', 'CERT DAYS', 'DETAIL'], list.map(x => [
          x.target, x.port, x.kind, x.verdict,
          (Array.isArray(x.stages) ? x.stages : []).map((s: { stage: string; ok: boolean; ms: number }) => `${s.stage}${s.ok ? '' : '!'} ${s.ms}ms`).join(' '),
          x.tls ? `${x.tls.protocol ?? '-'}${x.tls.trusted ? '' : ' untrusted'}${x.tls.hostname_match === false ? ' name-mismatch' : ''}` : '-',
          x.tls?.expires_in_days ?? '-', x.detail,
        ]), { width: ctx.width, color: ctx.color, flex: 7 }));
        if (d.firewall_request) { ctx.print(); ctx.print(cleanBlock(d.firewall_request)); }
        if (d.next_step) ctx.print(`next step: ${clean(d.next_step)}`);
      });
    },
  },
  {
    name: 'doctor', args: [], local: true,
    summary: 'offline check of the data directory (read-only; for a server that does not start); exit 0 ok, 1 problems, 4 nothing readable',
    example: 'mailmanager doctor --data-dir /data --bundle -o bundle.json',
    options: {
      'data-dir': { type: 'string', arg: 'dir', desc: 'the data volume (default: the directory of MAILMANAGER_DB_PATH, /data)' },
      bundle: { type: 'boolean', desc: 'write the paste-safe bundle (same format as GET /api/v1/diagnose/bundle)' },
      output: { type: 'string', short: 'o', arg: 'file', desc: 'with --bundle: write it to this file (else stdout)' },
      'quick-check': { type: 'boolean', desc: 'also run PRAGMA quick_check on every file (reads every page)' },
    },
    async run(ctx, _pos, v) {
      const { runDoctor, doctorBundle } = await import('../diagnose/doctor.js');
      const r = runDoctor({ env: ctx.io.env as NodeJS.ProcessEnv, dataDir: str(v, 'data-dir'), quickCheck: v['quick-check'] === true });
      try {
        if (v.bundle === true) {
          const bytes = new TextEncoder().encode(`${JSON.stringify(doctorBundle(r, ctx.io.env as NodeJS.ProcessEnv), null, 2)}\n`);
          const file = str(v, 'output');
          if (file) {
            try { ctx.io.writeFile(file, bytes); } catch { throw new CliError(EXIT.usage, 'cannot write the -o file'); }
            ctx.io.stderr.write(`wrote ${bytes.length} bytes (paste-safe)\n`);
          } else ctx.io.stdout.write(bytes);
          return r.exit;
        }
        if (ctx.json) { ctx.printJson(r.report); return r.exit; }
        const rep = r.report;
        ctx.print(`data directory ${rep.data_dir}${rep.server_running ? ' (a server is running on it)' : ''}`);
        ctx.printLines(table(['FILE', 'OPENED', 'BYTES', 'WAL', 'SCHEMA', 'CHECK'], rep.files.map(f => [f.file, f.opened ?? (f.present ? `error ${f.error}` : 'missing'), String(f.bytes ?? '-'), String(f.wal_bytes ?? '-'), f.schema_version === null ? '-' : `${f.schema_version}/${f.schema_current}`, f.quick_check ?? '-']), { width: ctx.width, color: ctx.color }));
        if (rep.last_runs.length) {
          ctx.print();
          ctx.printLines(table(['RUN', 'STATE', 'STARTED', 'LAST SEEN', 'ENDED', 'REASON', 'VERSION'], rep.last_runs.map(x => [String(x.id), x.state, x.started_at, x.last_seen_at, x.ended_at ?? '-', x.end_reason ?? '-', x.version]), { width: ctx.width, color: ctx.color }));
        }
        ctx.print();
        ctx.printLines(table(['CHECK', 'OK', 'DETAIL'], rep.checks.map(c => [c.check, c.ok ? 'yes' : 'NO', c.detail]), { width: ctx.width, color: ctx.color, flex: 2 }));
        if (rep.errors?.groups.length) {
          ctx.print();
          ctx.printLines(table(['ERROR', 'STATE', 'COUNT', 'LAST', 'TEMPLATE'], (rep.errors.groups as Array<{ id: number; state: string; count: number; last_at: string; template: string }>).map(g => [String(g.id), g.state, String(g.count), g.last_at, g.template]), { width: ctx.width, color: ctx.color, flex: 4 }));
        }
        if (rep.logs.length) {
          ctx.print(); ctx.print('recent warn / error lines:');
          for (const l of (rep.logs as Array<{ at: string; level: string; ch: string; msg: string; code?: string | null }>).slice(0, 20)) ctx.print(`  ${l.at} ${l.level} ${l.ch} ${clean(l.msg)}${l.code ? ` (${l.code})` : ''}`);
        }
        ctx.print();
        if (!rep.findings.length) ctx.print('no problem found');
        for (const f of rep.findings) ctx.print(`${f.level.toUpperCase()} ${f.code}: ${f.message}\n  next: ${f.fix}`);
        return r.exit;
      } finally { r.close(); }
    },
  },
  {
    name: 'diagnose bundle', args: [], summary: 'the paste-safe diagnostic bundle as one JSON file (unrestricted admin; audited)',
    example: 'mailmanager diagnose bundle -o bundle.json',
    options: {
      output: { type: 'string', short: 'o', arg: 'file', desc: 'write the bundle to this file (else stdout)' },
      network: { type: 'boolean', desc: 'run a fresh network check for it' },
      logs: { type: 'string', arg: 'warn|all', desc: 'log lines: warn and above (default) or all' },
      since: { type: 'string', arg: 'iso-time', desc: 'log lines at or after this time' },
    },
    async run(ctx, _pos, v) {
      const logs = str(v, 'logs');
      if (logs && logs !== 'warn' && logs !== 'all') throw usageError('--logs must be warn or all');
      const r = await ctx.client.request('GET', '/diagnose/bundle', { binary: true, timeoutMs: 180_000, query: { network: v.network === true ? '1' : undefined, logs, since: str(v, 'since') } });
      const bytes = r.bytes ?? new Uint8Array();
      const file = str(v, 'output');
      if (file) {
        try { ctx.io.writeFile(file, bytes); } catch { throw new CliError(EXIT.usage, 'cannot write the -o file'); }
        ctx.io.stderr.write(`wrote ${bytes.length} bytes (paste-safe: private values are tokens; the legend is mailmanager diagnose legend)\n`);
      } else {
        ctx.io.stdout.write(bytes);
      }
    },
  },
  {
    name: 'diagnose legend', args: [], summary: 'token → value for this installation; keep it private, never paste it (unrestricted admin; audited)',
    example: 'mailmanager diagnose legend',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/diagnose/bundle/legend');
      out(ctx, r.json, () => {
        const list = field<Array<{ token: string; class: string; value: string }>>(r.json, 'entries', 'array');
        ctx.printLines(table(['TOKEN', 'CLASS', 'VALUE'], list.map(e => [e.token, e.class, e.value]), { width: ctx.width, color: ctx.color, flex: 2 }));
      });
    },
  },
  {
    name: 'logs history', args: [], summary: 'log lines kept in diag.db across restarts: filter by request, run, account, time, text (admin)',
    example: 'mailmanager logs history --request-id req-0123456789abcdef',
    options: {
      level: { type: 'string', arg: 'debug|info|warn|error', desc: 'minimum level' },
      ch: { type: 'string', arg: 'channel', desc: 'one channel' },
      account: { type: 'string', arg: 'id', desc: 'only lines naming this account' },
      'request-id': { type: 'string', arg: 'id', desc: 'only the lines of this request' },
      'run-id': { type: 'string', arg: 'id', desc: 'only the lines of this background run' },
      since: { type: 'string', arg: 'iso-time', desc: 'only lines at or after this time' },
      until: { type: 'string', arg: 'iso-time', desc: 'only lines at or before this time' },
      grep: { type: 'string', arg: 'text', desc: 'only lines whose message contains this text' },
      limit: { type: 'string', arg: 'n', desc: '1-1000 (default 200)' },
      'before-id': { type: 'string', arg: 'id', desc: 'next page: only lines with a lower id' },
    },
    async run(ctx, _pos, v) {
      const query = { level: str(v, 'level'), ch: str(v, 'ch'), account: str(v, 'account'), request_id: str(v, 'request-id'), run_id: str(v, 'run-id'),
        since: str(v, 'since'), until: str(v, 'until'), q: str(v, 'grep'), limit: int(v, 'limit', 1, 1000), before_id: int(v, 'before-id', 1, Number.MAX_SAFE_INTEGER) };
      const r = await ctx.client.request('GET', '/diagnose/logs/history', { query });
      type Reply = { enabled: boolean; lines: Array<Record<string, unknown>>; next_before_id: number | null };
      out(ctx, r.json, () => {
        const reply = r.json as Reply;
        const lines = field<Reply['lines']>(reply, 'lines', 'array');
        if (reply.enabled === false) ctx.io.stderr.write('note: the server keeps no log history (MAILMANAGER_LOG_HISTORY_MAX_LINES=0)\n');
        // newest first from the server; printed oldest first like a log
        for (const l of [...lines].reverse()) printLogLine(ctx, Object.fromEntries(Object.entries(l).filter(([k]) => k !== 'id')));
        if (reply.next_before_id !== null) ctx.print(`older: --before-id ${clean(reply.next_before_id)}`);
      });
    },
  },
  {
    name: 'errors list', args: [], summary: 'the error log: one row per distinct error with its count and state (admin; scoped to your accounts)',
    example: 'mailmanager errors list --state open',
    options: {
      state: { type: 'string', arg: 'open|acknowledged|resolved', desc: 'only this state' },
      ch: { type: 'string', arg: 'channel', desc: 'only this channel' },
      account: { type: 'string', arg: 'id', desc: 'only this account' },
      since: { type: 'string', arg: 'iso-time', desc: 'only groups seen at or after this time' },
      limit: { type: 'string', arg: 'n', desc: '1-500 (default 50)' },
      'before-id': { type: 'string', arg: 'id', desc: 'next page: only groups with a lower id' },
    },
    async run(ctx, _pos, v) {
      const query = { state: str(v, 'state'), ch: str(v, 'ch'), account: str(v, 'account'), since: str(v, 'since'), limit: int(v, 'limit', 1, 500), before_id: int(v, 'before-id', 1, Number.MAX_SAFE_INTEGER) };
      const r = await ctx.client.request('GET', '/diagnose/errors', { query });
      out(ctx, r.json, () => {
        const reply = r.json as { groups: ErrorGroupView[]; counts: Record<string, number>; next_before_id: number | null };
        const list = field<ErrorGroupView[]>(reply, 'groups', 'array');
        const c = field<Record<string, number>>(reply, 'counts', 'object');
        ctx.print(`${clean(c.open ?? 0)} open, ${clean(c.acknowledged ?? 0)} acknowledged, ${clean(c.resolved ?? 0)} resolved`);
        ctx.printLines(table(['ID', 'STATE', 'LAST SEEN', 'COUNT', 'CH', 'CODE', 'WHAT', 'ACCOUNT'],
          list.map(g => [g.id, g.state, g.last_seen, g.count, g.ch, g.code ?? '-', g.template, g.account_id ?? '-']), { width: ctx.width, color: ctx.color, flex: 6 }));
        if (reply.next_before_id !== null) ctx.print(`older: --before-id ${clean(reply.next_before_id)}`);
      });
    },
  },
  {
    name: 'errors show', args: ['id'], summary: 'one error group with its recent samples (admin)',
    example: 'mailmanager errors show 12',
    async run(ctx, [id]) {
      const r = await ctx.client.request('GET', `/diagnose/errors/${enc(id)}`);
      out(ctx, r.json, () => printErrorGroup(ctx, field<ErrorGroupView>(r.json, 'error_group', 'object')));
    },
  },
  {
    name: 'errors ack', args: ['id'], summary: 'acknowledge an error group: seen, being looked at (admin; audited)',
    example: 'mailmanager errors ack 12',
    async run(ctx, [id]) {
      const r = await ctx.client.request('PATCH', `/diagnose/errors/${enc(id)}`, { body: { state: 'acknowledged' } });
      out(ctx, r.json, () => ctx.print(`error group ${clean(field<ErrorGroupView>(r.json, 'error_group', 'object').id)} acknowledged`));
    },
  },
  {
    name: 'errors resolve', args: ['id'], summary: 'resolve an error group; it reopens if the error happens again (admin; audited)',
    example: 'mailmanager errors resolve 12',
    async run(ctx, [id]) {
      const r = await ctx.client.request('PATCH', `/diagnose/errors/${enc(id)}`, { body: { state: 'resolved' } });
      out(ctx, r.json, () => ctx.print(`error group ${clean(field<ErrorGroupView>(r.json, 'error_group', 'object').id)} resolved`));
    },
  },
  {
    name: 'errors export', args: [], summary: 'every visible error group with its samples as NDJSON (admin; audited); -o writes a file',
    example: 'mailmanager errors export -o errors.ndjson',
    options: { output: { type: 'string', short: 'o', arg: 'file', desc: 'write the NDJSON to this file' } },
    async run(ctx, _pos, v) {
      const r = await ctx.client.request('GET', '/diagnose/errors/export', { binary: true });
      const bytes = r.bytes ?? new Uint8Array();
      const file = str(v, 'output');
      if (file) {
        try { ctx.io.writeFile(file, bytes); } catch { throw new CliError(EXIT.usage, 'cannot write the -o file'); }
        ctx.io.stderr.write(`wrote ${bytes.length} bytes\n`);
      } else {
        ctx.io.stdout.write(bytes);
      }
    },
  },

  // ---- accounts
  {
    name: 'accounts list', args: [], summary: 'accounts this token may see',
    example: 'mailmanager accounts list',
    async run(ctx) {
      const r = await ctx.client.request('GET', '/accounts');
      out(ctx, r.json, () => printAccountsTable(ctx, field<Account[]>(r.json, 'accounts', 'array')));
    },
  },
  {
    name: 'accounts get', args: ['id'], summary: 'one account, with credential found / missing',
    example: 'mailmanager accounts get soc',
    async run(ctx, [id]) {
      const r = await ctx.client.request('GET', `/accounts/${enc(id)}`);
      out(ctx, r.json, () => {
        const reply = r.json as AccountReply;
        ctx.printLines(generic({ ...field<Account>(reply, 'account', 'object'), credential: reply.credential, pgp: reply.pgp }, ctx.width));
      });
    },
  },
  {
    name: 'accounts pgp', args: ['id'], summary: 'the configured PGP keys of an account: fingerprint, usable, reason (admin)',
    example: 'mailmanager accounts pgp soc',
    async run(ctx, [id]) {
      const r = await ctx.client.request('GET', `/accounts/${enc(id)}/pgp`);
      out(ctx, r.json, () => {
        const keys = field<PgpKeyReply['keys']>(r.json, 'keys', 'array');
        if (!keys.length) { ctx.print('no PGP key configured for this account (MAILMANAGER_PGP_KEYS)'); return; }
        ctx.printLines(table(['#', 'USABLE', 'REASON', 'ALGORITHM', 'CREATED', 'EXPIRES', 'FINGERPRINT'],
          keys.map(k => [k.index, yn(k.usable), k.reason, k.algorithm, k.created_at, k.expires_at, k.fingerprint]), { width: ctx.width, color: ctx.color, keep: [6] }));
      });
    },
  },
  {
    name: 'accounts create', args: ['id'], summary: 'create an account (admin); --host and --user are required',
    example: 'mailmanager accounts create soc --host imap.example.test --user soc@example.test --name "SOC box"',
    options: ACCOUNT_OPTS,
    async run(ctx, [id], v) {
      const body: Record<string, unknown> = { id, ...accountBody(v) };
      if (!body.host || !body.username) throw usageError('accounts create needs --host and --user');
      if (!body.name) body.name = id;
      if (!(await confirmOrStop(ctx, `Create account ${id}?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', '/accounts', { body });
      out(ctx, r.json, () => {
        const reply = r.json as AccountReply;
        ctx.print(`created account ${clean(field<Account>(reply, 'account', 'object').id)} (credential: ${clean(reply.credential)})`);
      });
    },
  },
  {
    name: 'accounts update', args: ['id'], summary: 'change fields of an account (admin); only the options given are sent',
    example: 'mailmanager accounts update soc --allow-writes --poll-interval 120',
    options: ACCOUNT_OPTS,
    async run(ctx, [id], v) {
      const body = accountBody(v);
      if (!Object.keys(body).length) throw usageError('accounts update needs at least one field option');
      if (!(await confirmOrStop(ctx, `Change ${Object.keys(body).join(', ')} of account ${id}?`))) return EXIT.ok;
      const r = await ctx.client.request('PATCH', `/accounts/${enc(id)}`, { body });
      out(ctx, r.json, () => {
        const reply = r.json as AccountReply;
        ctx.print(`updated account ${clean(field<Account>(reply, 'account', 'object').id)}: ${Object.keys(body).join(', ')} (credential: ${clean(reply.credential)})`);
      });
    },
  },
  {
    name: 'accounts delete', args: ['id'], summary: 'remove an account with its rules and cursors (admin; mail is untouched)',
    example: 'mailmanager accounts delete old-box --yes',
    async run(ctx, [id]) {
      if (!(await confirmOrStop(ctx, `Delete account ${id} and its rules?`))) return EXIT.ok;
      const r = await ctx.client.request('DELETE', `/accounts/${enc(id)}`);
      out(ctx, r.json, () => ctx.print(`deleted account ${clean(id)}`));
    },
  },
  {
    name: 'accounts test', args: ['id'], summary: 'connect, log in, list folders; shows the stage that failed (admin)',
    example: 'mailmanager accounts test soc',
    async run(ctx, [id]) {
      const r = await ctx.client.request('POST', `/diagnose/accounts/${enc(id)}/test`, { timeoutMs: 120_000 });
      out(ctx, r.json, () => {
        const t = r.json as AccountTestResult & { account: string };
        if (t.ok) ctx.print(`${paint(ctx.color, 'green', 'ok')} — ${t.folders ?? '?'} folder(s), ${t.ms} ms`);
        else ctx.print(`${paint(ctx.color, 'red', 'FAILED')} at stage ${clean(t.stage)}: ${clean(t.code)} (${t.ms} ms)${(t as { verdict?: unknown }).verdict ? ` — network: ${clean((t as { verdict?: unknown }).verdict)}` : ''}`);
        if (t.stages?.length) ctx.print(`stages: ${t.stages.map(s => `${clean(s.stage)} ${s.ok ? 'ok' : 'FAILED'} ${clean(s.ms)} ms`).join(', ')}`);
        if (t.capabilities?.length) ctx.print(cut(`capabilities: ${t.capabilities.map(clean).join(' ')}`, ctx.width));
      });
    },
  },
  {
    name: 'accounts trace', args: ['id'], summary: 'time-boxed mailbox trace: start (--minutes N), show (--show), stop (--stop) (unrestricted admin; audited)',
    example: 'mailmanager accounts trace soc --minutes 10',
    options: {
      minutes: { type: 'string', arg: 'n', desc: 'start a trace for n minutes (1-30)' },
      show: { type: 'boolean', desc: 'show the latest trace and its events' },
      stop: { type: 'boolean', desc: 'stop the running trace' },
      'after-id': { type: 'string', arg: 'id', desc: 'with --show: only events after this id' },
    },
    async run(ctx, [id], v) {
      const minutes = int(v, 'minutes', 1, 30);
      const picked = [minutes !== undefined, v.show === true, v.stop === true].filter(Boolean).length;
      if (picked !== 1) throw usageError('give exactly one of --minutes N, --show, --stop');
      type T = { id: number; active: boolean; started_at: string; expires_at: string; ended_at: string | null; events: number; dropped: number };
      const line = (t: T): string => `trace ${clean(t.id)}: ${t.active ? `running until ${clean(t.expires_at)}` : `ended ${clean(t.ended_at)}`}, ${clean(t.events)} event(s)${t.dropped ? `, ${clean(t.dropped)} dropped` : ''}`;
      if (minutes !== undefined) {
        const r = await ctx.client.request('POST', `/diagnose/accounts/${enc(id)}/trace`, { body: { minutes } });
        out(ctx, r.json, () => ctx.print(line(field<T>(r.json, 'trace', 'object'))));
        return;
      }
      if (v.stop === true) {
        const r = await ctx.client.request('DELETE', `/diagnose/accounts/${enc(id)}/trace`);
        out(ctx, r.json, () => ctx.print(line(field<T>(r.json, 'trace', 'object'))));
        return;
      }
      const r = await ctx.client.request('GET', `/diagnose/accounts/${enc(id)}/trace`, { query: { after_id: int(v, 'after-id', 0, Number.MAX_SAFE_INTEGER), limit: 1000 } });
      out(ctx, r.json, () => {
        const reply = r.json as { trace: T | null; events: Array<Record<string, unknown>>; next_after_id: number | null };
        const events = field<Array<Record<string, unknown>>>(reply, 'events', 'array');
        if (!reply.trace) { ctx.print('no trace for this account'); return; }
        ctx.print(line(reply.trace));
        ctx.printLines(table(['ID', 'AT', 'OP', 'STATUS', 'CODE', 'MS', 'BYTES_IN', 'FOLDER', 'REQUEST'],
          events.map(e => [e.id, e.at, e.op, e.status, e.code ?? '-', e.ms, e.bytes_in ?? '-', e.folder ?? '-', e.request_id ?? e.run_id ?? '-']), { width: ctx.width, color: ctx.color, flex: 8 }));
        if (reply.next_after_id !== null) ctx.print(`more: --after-id ${clean(reply.next_after_id)}`);
      });
    },
  },

  // ---- folders and messages
  {
    name: 'folders', args: ['account'], summary: 'folders of an account',
    example: 'mailmanager folders soc --counts',
    options: { counts: { type: 'boolean', desc: 'add message and unseen counts' } },
    async run(ctx, [account], v) {
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/folders`, { query: { counts: v.counts === true } });
      out(ctx, r.json, () => {
        const list = field<FolderInfo[]>(r.json, 'folders', 'array');
        const counts = v.counts === true;
        ctx.printLines(table(counts ? ['PATH', 'SPECIAL', 'MESSAGES', 'UNSEEN'] : ['PATH', 'SPECIAL', 'SELECTABLE'],
          list.map(f => (counts ? [f.path, f.special_use, f.messages, f.unseen] : [f.path, f.special_use, yn(f.selectable)])), { width: ctx.width, color: ctx.color, flex: 0 }));
      });
    },
  },
  {
    name: 'folders status', args: ['account'], summary: 'one folder: UIDVALIDITY, UIDNEXT, message count',
    example: 'mailmanager folders status soc --folder INBOX',
    options: { folder: { type: 'string', arg: 'path', desc: 'folder (default INBOX)' } },
    async run(ctx, [account], v) {
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/folder-status`, { query: { folder: str(v, 'folder') } });
      out(ctx, r.json, () => {
        const st = r.json as FolderStatus;
        ctx.printLines(table(['FOLDER', 'UIDVALIDITY', 'UIDNEXT', 'MESSAGES'],
          [[st.folder, st.uidvalidity, st.uidnext, st.messages]], { width: ctx.width, color: ctx.color, flex: 0 }));
      });
    },
  },
  {
    name: 'messages list', args: ['account'], summary: 'list / search messages, newest first (--after-uid: oldest first)',
    example: 'mailmanager messages list soc --folder INBOX --unseen --from example.test --limit 20',
    options: {
      folder: { type: 'string', arg: 'path', desc: 'folder (default INBOX)' },
      limit: { type: 'string', arg: 'n', desc: '1-200 (default 50)' },
      'before-uid': { type: 'string', arg: 'uid', desc: 'next page: only UIDs below this' },
      'after-uid': { type: 'string', arg: 'uid', desc: 'oldest first: only UIDs above this (0 = from the start)' },
      unseen: { type: 'boolean', desc: 'only unseen' },
      flagged: { type: 'boolean', desc: 'only flagged' },
      from: { type: 'string', arg: 'text', desc: 'From contains' },
      to: { type: 'string', arg: 'text', desc: 'To contains' },
      subject: { type: 'string', arg: 'text', desc: 'Subject contains' },
      text: { type: 'string', arg: 'text', desc: 'body or headers contain' },
      since: { type: 'string', arg: 'date', desc: 'on or after this date (YYYY-MM-DD)' },
      before: { type: 'string', arg: 'date', desc: 'before this date' },
      'message-id': { type: 'string', arg: '<id@host>', desc: 'exact Message-ID' },
    },
    async run(ctx, [account], v) {
      const query = {
        folder: str(v, 'folder'), limit: int(v, 'limit', 1, 200), before_uid: int(v, 'before-uid', 1, 4_294_967_295),
        after_uid: int(v, 'after-uid', 0, 4_294_967_295),
        unseen: v.unseen === true, flagged: v.flagged === true, from: str(v, 'from'), to: str(v, 'to'), subject: str(v, 'subject'),
        text: str(v, 'text'), since: str(v, 'since'), before: str(v, 'before'), message_id: str(v, 'message-id'),
      };
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/messages`, { query });
      out(ctx, r.json, () => {
        const page = r.json as MessagePage;
        const list = field<MessagePage['messages']>(page, 'messages', 'array');
        ctx.printLines(table(['RECEIVED', 'FLAGS', 'FROM', 'ID', 'SUBJECT'],
          list.map(m => [m.received_at ?? m.date, `${m.seen ? '-' : 'N'}${m.flagged ? 'F' : '-'}${m.has_attachments ? 'A' : '-'}`, cut(addr(m.from), 32), m.id, m.subject]),
          { width: ctx.width, color: ctx.color, keep: [3] }));
        if (page.next_before_uid !== null) ctx.print(`next page: --before-uid ${clean(page.next_before_uid)}`);
        if (page.next_after_uid !== undefined && page.next_after_uid !== null) ctx.print(`next page: --after-uid ${clean(page.next_after_uid)}`);
      });
    },
  },
  {
    name: 'messages get', args: ['account', 'mid'], summary: 'one parsed message (text body; --html, --headers, --decrypt)',
    example: 'mailmanager messages get soc m_WyJJTkJPWCIsMSw0Ml0 --headers',
    options: {
      html: { type: 'boolean', desc: 'include the HTML part (as text)' }, headers: { type: 'boolean', desc: 'include all headers' },
      decrypt: { type: 'boolean', desc: 'PGP: show the decrypted content (audited; signatures are not verified)' },
    },
    async run(ctx, [account, mid], v) {
      const include = [v.html === true ? 'html' : '', v.headers === true ? 'headers' : ''].filter(Boolean).join(',');
      const query: Record<string, string> = { include };
      if (v.decrypt === true) query.decrypt = 'true';
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/messages/${enc(mid)}`, { query });
      out(ctx, r.json, () => {
        const m = r.json as MessageDetail;
        ctx.printLines(facts([
          ['id', m.id], ['message-id', m.message_id], ['date', m.date], ['received', m.received_at],
          ['from', addr(m.from)], ['to', addr(m.to)], ['cc', addr(m.cc)], ['subject', m.subject],
          ['flags', (m.flags ?? []).join(' ')], ['size', m.size], ['pgp', pgpLine(m)],
        ], ctx.width));
        if (m.attachments?.length) {
          ctx.print();
          const dec = m.pgp?.decrypted === true;
          ctx.printLines(table(dec ? ['INDEX', 'DECRYPTED', 'TYPE', 'SIZE', 'FILENAME'] : ['INDEX', 'TYPE', 'SIZE', 'FILENAME'],
            m.attachments.map(a => dec ? [a.index, yn(a.decrypted === true), a.content_type, a.size, a.filename] : [a.index, a.content_type, a.size, a.filename]), { width: ctx.width, color: ctx.color }));
        }
        if (m.headers) {
          ctx.print();
          for (const [k, vals] of Object.entries(m.headers)) for (const x of vals) ctx.print(cut(`${clean(k)}: ${clean(x)}`, ctx.width));
        }
        ctx.print();
        if (m.pgp?.decrypted === true) printDecrypted(ctx, m);
        else {
          ctx.print(cleanBlock(m.text));
          if (m.text_truncated) ctx.print('[text cut at MAILMANAGER_TEXT_CLIP_CHARS]');
        }
        if (typeof m.html === 'string') {
          ctx.print();
          ctx.print('--- html (as text, not rendered) ---');
          ctx.print(cleanBlock(m.html));
          if (m.html_truncated) ctx.print('[html cut]');
        }
      });
    },
  },
  {
    name: 'messages decrypted', args: ['account', 'mid'], summary: 'only the decrypted bytes (PGP/MIME entity or one inline block; audited); -o writes a file',
    example: 'mailmanager messages decrypted soc m_WyJJTkJPWCIsMSw0Ml0 -o decrypted.eml',
    options: {
      output: { type: 'string', short: 'o', arg: 'file', desc: 'write the bytes to this file' },
      block: { type: 'string', arg: '<n>', desc: 'inline PGP with several blocks: which block (0-based)' },
    },
    async run(ctx, [account, mid], v) {
      const file = str(v, 'output');
      if (!file && ctx.io.stdout.isTTY) throw usageError('refusing to write decrypted bytes to a terminal: use -o file (or pipe the output)');
      const block = int(v, 'block', 0, 1000);
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/messages/${enc(mid)}/decrypted`, { binary: true, query: block === undefined ? {} : { block: String(block) } });
      const bytes = r.bytes ?? new Uint8Array();
      if (file) {
        try { ctx.io.writeFile(file, bytes); } catch { throw new CliError(EXIT.usage, 'cannot write the -o file'); }
        ctx.io.stderr.write(`wrote ${bytes.length} bytes (decrypted; signature not verified)\n`);
      } else {
        ctx.io.stdout.write(bytes);
      }
    },
  },
  {
    name: 'messages raw', args: ['account', 'mid'], summary: 'the message as message/rfc822 bytes (audited); -o writes a file',
    example: 'mailmanager messages raw soc m_WyJJTkJPWCIsMSw0Ml0 -o message.eml',
    options: { output: { type: 'string', short: 'o', arg: 'file', desc: 'write the bytes to this file' } },
    async run(ctx, [account, mid], v) {
      const file = str(v, 'output');
      if (!file && ctx.io.stdout.isTTY) throw usageError('refusing to write a raw message to a terminal: use -o file.eml (or pipe the output)');
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/messages/${enc(mid)}/raw`, { binary: true });
      const bytes = r.bytes ?? new Uint8Array();
      if (file) {
        try { ctx.io.writeFile(file, bytes); } catch { throw new CliError(EXIT.usage, 'cannot write the -o file'); }
        ctx.io.stderr.write(`wrote ${bytes.length} bytes\n`);
      } else {
        ctx.io.stdout.write(bytes);
      }
    },
  },
  {
    name: 'messages move', args: ['account', 'mid', 'folder'], summary: 'move a message to another folder (role write; writes must be on)',
    example: 'mailmanager messages move soc m_WyJJTkJPWCIsMSw0Ml0 Archive/2026',
    options: EXPECT,
    async run(ctx, [account, mid, folder], v) {
      if (!(await confirmOrStop(ctx, `Move the message to ${folder}?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/messages/${enc(mid)}/move`, { body: { destination: folder, expect_message_id: str(v, 'expect-message-id') } });
      out(ctx, r.json, () => ctx.print(`moved; new id: ${clean((r.json as { new_id?: unknown })?.new_id ?? null)}`));
    },
  },
  {
    name: 'messages copy', args: ['account', 'mid', 'folder'], summary: 'copy a message to another folder (role write; writes must be on)',
    example: 'mailmanager messages copy soc m_WyJJTkJPWCIsMSw0Ml0 Evidence',
    options: EXPECT,
    async run(ctx, [account, mid, folder], v) {
      if (!(await confirmOrStop(ctx, `Copy the message to ${folder}?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/messages/${enc(mid)}/copy`, { body: { destination: folder, expect_message_id: str(v, 'expect-message-id') } });
      out(ctx, r.json, () => ctx.print(`copied; new id: ${clean((r.json as { new_id?: unknown })?.new_id ?? null)}`));
    },
  },
  {
    name: 'messages flag', args: ['account', 'mid'], summary: 'add / remove flags (\\Seen, \\Flagged, keywords; role write)',
    example: 'mailmanager messages flag soc m_WyJJTkJPWCIsMSw0Ml0 --add \'\\Seen\' --remove \'\\Flagged\'',
    options: {
      add: { type: 'string', multiple: true, arg: 'flag', desc: 'flag to add (repeatable)' },
      remove: { type: 'string', multiple: true, arg: 'flag', desc: 'flag to remove (repeatable)' },
      ...EXPECT,
    },
    async run(ctx, [account, mid], v) {
      const add = strs(v, 'add'); const remove = strs(v, 'remove');
      if (!add.length && !remove.length) throw usageError('messages flag needs --add and/or --remove');
      if (!(await confirmOrStop(ctx, `Change flags (+${add.join(' +') || '-'} / -${remove.join(' -') || '-'})?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/messages/${enc(mid)}/flags`, { body: { add, remove, expect_message_id: str(v, 'expect-message-id') } });
      out(ctx, r.json, () => ctx.print('flags changed'));
    },
  },
  {
    name: 'messages subject-prefix', args: ['account', 'mid', 'prefix'], summary: 'put a prefix in front of the Subject: the message is replaced by a changed copy (role write)',
    example: 'mailmanager messages subject-prefix soc m_WyJJTkJPWCIsMSw0Ml0 \'[PHISHING]\' --dry-run',
    options: {
      'dry-run': { type: 'boolean', desc: 'write nothing; say what the changed message would be' },
      'expect-sha256': { type: 'string', arg: 'hex', desc: 'refuse (409) unless the changed message has this SHA-256 (from a dry run)' },
      ...EXPECT,
    },
    async run(ctx, [account, mid, prefix], v) {
      const dryRun = bool(v, 'dry-run') === true;
      if (!dryRun && !(await confirmOrStop(ctx, 'Replace the message by a copy with the prefixed Subject (new id, new size, DKIM signature no longer valid)?'))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/messages/${enc(mid)}/subject-prefix`, {
        body: { prefix, expect_message_id: str(v, 'expect-message-id'), dry_run: dryRun ? true : undefined, expect_sha256: str(v, 'expect-sha256') },
      });
      out(ctx, r.json, () => {
        const j = r.json as { changed?: unknown; dry_run?: unknown; new_id?: unknown; uid?: unknown; size?: unknown; sha256?: unknown; recovered?: unknown };
        if (j.changed !== true) ctx.print('unchanged: the subject already starts with the prefix');
        else if (j.dry_run === true) ctx.print(`would change; size: ${clean(j.size ?? null)}; sha256: ${clean(j.sha256 ?? null)}`);
        else ctx.print(`subject prefixed${j.recovered === true ? ' (an earlier half-done change was finished)' : ''}; new id: ${clean(j.new_id ?? null)}; uid: ${clean(j.uid ?? null)}; size: ${clean(j.size ?? null)}`);
      });
    },
  },

  // ---- rules
  {
    name: 'rules list', args: ['account'], summary: 'rules of an account',
    example: 'mailmanager rules list soc',
    async run(ctx, [account]) {
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/rules`);
      out(ctx, r.json, () => ctx.printLines(table(['ID', 'ENABLED', 'MODE', 'PRIO', 'FOLDER', 'ACTIONS', 'NAME'],
        field<Rule[]>(r.json, 'rules', 'array').map(x => [x.id, yn(x.enabled), x.mode, x.priority, x.folder, (x.actions ?? []).map(a => a.type).join(','), x.name]),
        { width: ctx.width, color: ctx.color })));
    },
  },
  {
    name: 'rules get', args: ['account', 'rid'], summary: 'one rule, printed as JSON (the shape --file takes)',
    example: 'mailmanager rules get soc 3 > rule.json',
    async run(ctx, [account, rid]) {
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/rules/${enc(rid)}`);
      ctx.printJson(r.json);
    },
  },
  {
    name: 'rules create', args: ['account'], summary: 'create a rule from JSON (--file or stdin; admin)',
    example: 'mailmanager rules create soc --file rule.json',
    options: { file: { type: 'string', arg: 'rule.json', desc: 'the rule as JSON (default: stdin)' } },
    async run(ctx, [account], v) {
      const body = await readJsonInput(ctx, str(v, 'file'));
      if (!(await confirmOrStop(ctx, `Create a rule on account ${account}?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/rules`, { body });
      out(ctx, r.json, () => ctx.print(`created rule ${clean((r.json as Rule).id)} (mode ${clean((r.json as Rule).mode)})`));
    },
  },
  {
    name: 'rules update', args: ['account', 'rid'], summary: 'change a rule from JSON (--file or stdin; admin)',
    example: 'mailmanager rules update soc 3 --file rule.json',
    options: { file: { type: 'string', arg: 'rule.json', desc: 'the fields to change as JSON (default: stdin)' } },
    async run(ctx, [account, rid], v) {
      const body = await readJsonInput(ctx, str(v, 'file'));
      if (!(await confirmOrStop(ctx, `Change rule ${rid} of account ${account}?`))) return EXIT.ok;
      const r = await ctx.client.request('PATCH', `/accounts/${enc(account)}/rules/${enc(rid)}`, { body });
      out(ctx, r.json, () => ctx.print(`updated rule ${clean((r.json as Rule).id)}`));
    },
  },
  {
    name: 'rules delete', args: ['account', 'rid'], summary: 'delete a rule (admin)',
    example: 'mailmanager rules delete soc 3 --yes',
    async run(ctx, [account, rid]) {
      if (!(await confirmOrStop(ctx, `Delete rule ${rid} of account ${account}?`))) return EXIT.ok;
      const r = await ctx.client.request('DELETE', `/accounts/${enc(account)}/rules/${enc(rid)}`);
      out(ctx, r.json, () => ctx.print(`deleted rule ${clean(rid)}`));
    },
  },
  {
    name: 'rules test', args: ['account', 'rid'], summary: 'evaluate a rule against the newest messages of its folder; never acts (admin)',
    example: 'mailmanager rules test soc 3 --limit 50',
    options: { limit: { type: 'string', arg: 'n', desc: 'how many of the newest messages, 1-100 (default 25)' } },
    async run(ctx, [account, rid], v) {
      const limit = int(v, 'limit', 1, 100);
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/rules/${enc(rid)}/test`, { body: limit === undefined ? {} : { limit } });
      out(ctx, r.json, () => {
        const reply = r.json as RuleTestReply;
        const list = field<RuleTestReply['messages']>(reply, 'messages', 'array');
        ctx.print(`rule ${clean(reply.rule_id)} on folder ${clean(reply.folder)}: ${list.filter(m => m.matched).length} of ${list.length} newest message(s) match (nothing was done)`);
        ctx.printLines(table(['UID', 'MATCH', 'WOULD DO', 'ID', 'SUBJECT'],
          list.map(m => [m.uid, yn(m.matched), (m.actions ?? []).map(a => a.type).join(','), m.id, m.subject]), { width: ctx.width, color: ctx.color, keep: [3] }));
      });
    },
  },
  {
    name: 'rule-runs', args: ['account'], summary: 'what the rule engine did / would have done',
    example: 'mailmanager rule-runs soc --limit 20',
    options: {
      limit: { type: 'string', arg: 'n', desc: '1-200 (default 50)' },
      'before-id': { type: 'string', arg: 'id', desc: 'next page: only runs with a lower id' },
      rule: { type: 'string', arg: 'rid', desc: 'only this rule' },
    },
    async run(ctx, [account], v) {
      const query = { limit: int(v, 'limit', 1, 200), before_id: int(v, 'before-id', 1, Number.MAX_SAFE_INTEGER), rule_id: int(v, 'rule', 1, Number.MAX_SAFE_INTEGER) };
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/rule-runs`, { query });
      out(ctx, r.json, () => {
        const reply = r.json as RuleRunsReply;
        const list = field<RuleRun[]>(reply, 'runs', 'array');
        ctx.printLines(table(['ID', 'AT', 'RULE', 'UIDVALIDITY', 'UID', 'OUTCOME', 'CODE', 'ACTIONS', 'SUBJECT'],
          list.map(x => [x.id, x.at, x.rule_id, x.uidvalidity, x.uid, x.outcome, x.code, (x.actions ?? []).map(a => a.type).join(','), x.subject]), { width: ctx.width, color: ctx.color }));
        if (reply.next_before_id !== null) ctx.print(`older: --before-id ${clean(reply.next_before_id)}`);
      });
    },
  },
  {
    name: 'webhooks list', args: ['account'], summary: 'webhooks of an account with their state (URL query masked unless unrestricted admin)',
    example: 'mailmanager webhooks list soc',
    async run(ctx, [account]) {
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/webhooks`);
      out(ctx, r.json, () => ctx.printLines(table(['ID', 'NAME', 'STATE', 'FOLDER', 'PAYLOAD', 'LAST', 'FAILS', 'URL'],
        field<WebhookView[]>(r.json, 'webhooks', 'array').map(w => [w.id, w.name, w.state, w.folder, w.payload, w.last_error ?? w.last_status_code ?? '-', w.consecutive_failures, w.url]),
        { width: ctx.width, color: ctx.color })));
    },
  },
  {
    name: 'webhooks get', args: ['account', 'wid'], summary: 'one webhook',
    example: 'mailmanager webhooks get soc 1',
    async run(ctx, [account, wid]) {
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/webhooks/${enc(wid)}`);
      out(ctx, r.json, () => {
        const w = r.json as WebhookView;
        ctx.printLines(facts([['id', w.id], ['name', w.name], ['state', w.state], ['enabled', yn(w.enabled)], ['folder', w.folder], ['payload', w.payload], ['url', w.url],
          ['last delivery', w.last_delivery_at ?? '-'], ['last status', w.last_status_code ?? '-'], ['last error', w.last_error ?? '-'], ['consecutive failures', w.consecutive_failures]], ctx.width));
      });
    },
  },
  {
    name: 'webhooks create', args: ['account', 'name'], summary: 'create a webhook (admin without an account restriction); --hook-url is required',
    example: 'mailmanager webhooks create soc pipeline --hook-url https://hooks.example.test/mailmanager --folder INBOX --payload ids',
    options: WEBHOOK_OPTIONS,
    async run(ctx, [account, name], v) {
      const body = webhookBody(v);
      if (body.url === undefined) throw usageError('--hook-url is required');
      if (!(await confirmOrStop(ctx, `Create webhook ${name} on account ${account}?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/webhooks`, { body: { name, ...body } });
      out(ctx, r.json, () => ctx.print(`created webhook ${clean((r.json as WebhookView).id)} (state ${clean((r.json as WebhookView).state)})`));
    },
  },
  {
    name: 'webhooks update', args: ['account', 'wid'], summary: 'change a webhook; only the options given are sent (anything but --no-enabled needs an unrestricted admin)',
    example: 'mailmanager webhooks update soc 1 --no-enabled',
    options: { ...WEBHOOK_OPTIONS, name: { type: 'string', arg: 'name', desc: 'new name (a-z, 0-9, -)' } },
    async run(ctx, [account, wid], v) {
      const body = { ...webhookBody(v), ...(str(v, 'name') !== undefined ? { name: str(v, 'name') } : {}) };
      if (!Object.keys(body).length) throw usageError('nothing to change: give at least one option');
      if (!(await confirmOrStop(ctx, `Change webhook ${wid} of account ${account}?`))) return EXIT.ok;
      const r = await ctx.client.request('PATCH', `/accounts/${enc(account)}/webhooks/${enc(wid)}`, { body });
      out(ctx, r.json, () => ctx.print(`updated webhook ${clean((r.json as WebhookView).id)} (state ${clean((r.json as WebhookView).state)})`));
    },
  },
  {
    name: 'webhooks delete', args: ['account', 'wid'], summary: 'delete a webhook and its deliveries (admin without an account restriction)',
    example: 'mailmanager webhooks delete soc 1 --yes',
    async run(ctx, [account, wid]) {
      if (!(await confirmOrStop(ctx, `Delete webhook ${wid} of account ${account} with its deliveries?`))) return EXIT.ok;
      const r = await ctx.client.request('DELETE', `/accounts/${enc(account)}/webhooks/${enc(wid)}`);
      out(ctx, r.json, () => ctx.print(`deleted webhook ${clean(wid)}`));
    },
  },
  {
    name: 'webhooks test', args: ['account', 'wid'], summary: 'send a signed ping now and show the result (admin without an account restriction)',
    example: 'mailmanager webhooks test soc 1',
    async run(ctx, [account, wid]) {
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/webhooks/${enc(wid)}/test`);
      const res = r.json as WebhookSendResult;
      out(ctx, r.json, () => ctx.print(res.ok
        ? `ok: HTTP ${clean(res.status_code)} in ${clean(res.ms)} ms`
        : `failed: ${clean(res.code)}${res.status_code ? ` (HTTP ${clean(res.status_code)})` : ''} in ${clean(res.ms)} ms`));
      return res.ok ? EXIT.ok : EXIT.api;
    },
  },
  {
    name: 'webhook-deliveries retry', args: ['account', 'did'], summary: 'queue a failed delivery again (admin without an account restriction)',
    example: 'mailmanager webhook-deliveries retry soc 42',
    async run(ctx, [account, did]) {
      if (!(await confirmOrStop(ctx, `Retry delivery ${did} of account ${account}?`))) return EXIT.ok;
      const r = await ctx.client.request('POST', `/accounts/${enc(account)}/webhook-deliveries/${enc(did)}/retry`);
      out(ctx, r.json, () => ctx.print(`delivery ${clean(did)} queued again`));
    },
  },
  {
    name: 'webhook-deliveries', args: ['account'], summary: 'the webhook delivery outbox, newest first',
    example: 'mailmanager webhook-deliveries soc --status failed',
    options: {
      status: { type: 'string', arg: 'status', desc: 'pending | delivered | failed | held' },
      webhook: { type: 'string', arg: 'wid', desc: 'only this webhook' },
      limit: { type: 'string', arg: 'n', desc: '1-200 (default 50)' },
      'before-id': { type: 'string', arg: 'id', desc: 'next page: only rows with a lower id' },
    },
    async run(ctx, [account], v) {
      const query = { status: str(v, 'status'), webhook_id: int(v, 'webhook', 1, Number.MAX_SAFE_INTEGER), limit: int(v, 'limit', 1, 200), before_id: int(v, 'before-id', 1, Number.MAX_SAFE_INTEGER) };
      const r = await ctx.client.request('GET', `/accounts/${enc(account)}/webhook-deliveries`, { query });
      out(ctx, r.json, () => {
        const reply = r.json as WebhookDeliveriesReply;
        const list = field<WebhookDeliveriesReply['deliveries']>(reply, 'deliveries', 'array');
        ctx.printLines(table(['ID', 'CREATED', 'WEBHOOK', 'UID', 'STATUS', 'ATTEMPTS', 'HTTP', 'ERROR', 'NEXT'],
          list.map(d => [d.id, d.created_at, d.webhook_id, d.uid, d.status, d.attempts, d.last_status_code ?? '-', d.last_error ?? '-', d.next_attempt_at ?? '-']), { width: ctx.width, color: ctx.color }));
        if (reply.next_before_id !== null) ctx.print(`older: --before-id ${clean(reply.next_before_id)}`);
      });
    },
  },
  {
    name: 'audit', args: [], summary: 'audit rows: writes, downloads, account and rule changes, refusals; COUNT = folded events (admin)',
    example: 'mailmanager audit --action message.move --limit 50',
    options: {
      actor: { type: 'string', arg: 'name', desc: 'only this actor' },
      action: { type: 'string', arg: 'action', desc: 'only this action (message.move, account.create, …)' },
      account: { type: 'string', arg: 'id', desc: 'only this account' },
      limit: { type: 'string', arg: 'n', desc: '1-500 (default 50)' },
      'before-id': { type: 'string', arg: 'id', desc: 'next page: only rows with a lower id' },
    },
    async run(ctx, _pos, v) {
      const query = { actor: str(v, 'actor'), action: str(v, 'action'), account: str(v, 'account'), limit: int(v, 'limit', 1, 500), before_id: int(v, 'before-id', 1, Number.MAX_SAFE_INTEGER) };
      const r = await ctx.client.request('GET', '/audit', { query });
      out(ctx, r.json, () => {
        const reply = r.json as AuditReply;
        const list = field<AuditEntry[]>(reply, 'entries', 'array');
        // COUNT > 1: one caller's events folded per 60 s (a successful change only when identical); LAST = the latest of them
        ctx.printLines(table(['ID', 'AT', 'ACTOR', 'VIA', 'ACTION', 'ACCOUNT', 'OUTCOME', 'CODE', 'COUNT', 'LAST'],
          list.map(x => [x.id, x.at, x.actor, x.via, x.action, x.account_id, x.outcome, x.code, x.count ?? 1, x.last_at ?? null]), { width: ctx.width, color: ctx.color, flex: 2 }));
        if (reply.next_before_id !== null) ctx.print(`older: --before-id ${clean(reply.next_before_id)}`);
      });
    },
  },
];
