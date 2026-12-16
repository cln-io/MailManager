/**
 * The four diagnose answers as plain functions (routes.ts wires them to Express; tests call them directly).
 * Every answer is built field by field from allow-listed values (docs/DIAGNOSE.md).
 */
import type { RoleRule } from '../auth/principal.js';
import { ACCOUNT_ID_RE, ERROR_STATUS, MailError, type Deps, type ErrorCode, type Principal } from '../types.js';
import { addPgpKeyFacts } from './pgp.js';
import { buildDiagnoseReport, type DiagnoseReport, type ReportOptions } from './report.js';
import { getLogRing, isLevel, MAX_QUERY_LIMIT, type RingLine, type RingQuery } from './ring.js';
import { safeCapabilities } from './redact.js';
import { verdictOfAccountTest, type NetworkVerdict } from './network.js';

/** The report plus the PGP key check (async: it needs the PGP library, loaded only while PGP is on). */
export async function diagnoseReport(deps: Deps, principal: Principal | null, opts?: ReportOptions): Promise<DiagnoseReport> {
  return addPgpKeyFacts(buildDiagnoseReport(deps, principal, opts), deps, opts?.now);
}

// ---------------------------------------------------------------- whoami

export type RoleSource = RoleRule | 'unknown';
const ROLE_RULES: readonly RoleRule[] = ['group_admin', 'group_write', 'group_read', 'read_open', 'api_key'];

export interface WhoAmI {
  kind: Principal['kind'];
  role: Principal['role'];
  /** Which rule gave the role (SCOPE §2). */
  role_source: RoleSource;
  /** The API key's configured name (kind api_key only); a user's name is never returned. */
  api_key_name: string | null;
  groups: string[];
  scopes: string[];
  /** Account ids the caller is limited to; null = all. */
  accounts: string[] | null;
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/@-]{0,99}$/;
const labels = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && LABEL.test(x)).slice(0, 100) : []);

/** The rule the auth chain recorded (`authRule`, from authInfoOf(res)), else derived from the principal. */
export function roleSource(p: Principal, deps: Pick<Deps, 'config'>, authRule?: unknown): RoleSource {
  if (typeof authRule === 'string' && (ROLE_RULES as readonly string[]).includes(authRule)) return authRule as RoleRule;
  if (p.kind === 'api_key') return 'api_key';
  const a = deps.config.auth;
  const groups = Array.isArray(p.groups) ? p.groups : [];
  if (p.role === 'admin' && a.groupAdmin && groups.includes(a.groupAdmin)) return 'group_admin';
  if (p.role === 'write' && a.groupWrite && groups.includes(a.groupWrite)) return 'group_write';
  if (p.role === 'read' && a.groupRead && groups.includes(a.groupRead)) return 'group_read';
  if (p.role === 'read' && !a.groupRead) return 'read_open';
  return 'unknown';
}

export function whoami(p: Principal, deps: Pick<Deps, 'config'>, authRule?: unknown): WhoAmI {
  return {
    kind: p.kind === 'api_key' ? 'api_key' : 'user',
    role: p.role,
    role_source: roleSource(p, deps, authRule),
    api_key_name: p.kind === 'api_key' && typeof p.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p.name) ? p.name : null,
    groups: labels(p.groups),
    scopes: labels(p.scopes),
    accounts: Array.isArray(p.accounts) ? p.accounts.filter(id => typeof id === 'string' && ACCOUNT_ID_RE.test(id)) : null,
  };
}

// ---------------------------------------------------------------- logs

export interface LogsReply {
  ring: boolean;
  lines: RingLine[];
  last_seq: number;
  truncated: boolean;
}

const first = (v: unknown): string | undefined => {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === 'string' ? x : undefined;
};

/** Parses `level`, `ch`, `since` (ISO time), `request_id`, `run_id`, `after` (sequence number), `limit` (1..1000); throws invalid_argument. */
export function parseLogsQuery(q: Record<string, unknown>): RingQuery {
  const out: RingQuery = {};
  const level = first(q.level);
  if (level !== undefined && level !== '') {
    if (!isLevel(level)) throw new MailError('invalid_argument', 'level must be debug, info, warn or error.');
    out.level = level;
  }
  const ch = first(q.ch);
  if (ch !== undefined && ch !== '') {
    if (!/^[a-z]{1,20}$/.test(ch)) throw new MailError('invalid_argument', 'ch must be a log channel name.');
    out.ch = ch;
  }
  const since = first(q.since);
  if (since !== undefined && since !== '') {
    const t = Date.parse(since);
    if (Number.isNaN(t)) throw new MailError('invalid_argument', 'since must be an ISO 8601 time.');
    out.since = new Date(t).toISOString();
  }
  for (const k of ['request_id', 'run_id'] as const) {
    const v = first(q[k]);
    if (v === undefined || v === '') continue;
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(v)) throw new MailError('invalid_argument', `${k} is not valid.`);
    out[k] = v;
  }
  const after = first(q.after);
  if (after !== undefined && after !== '') {
    if (!/^\d{1,15}$/.test(after)) throw new MailError('invalid_argument', 'after must be a line sequence number.');
    out.after = Number(after);
  }
  const limit = first(q.limit);
  if (limit !== undefined && limit !== '') {
    if (!/^\d{1,5}$/.test(limit) || Number(limit) < 1 || Number(limit) > MAX_QUERY_LIMIT) throw new MailError('invalid_argument', 'limit must be between 1 and 1000.');
    out.limit = Number(limit);
  }
  return out;
}

export function logs(q: RingQuery): LogsReply {
  const ring = getLogRing();
  if (!ring) return { ring: false, lines: [], last_seq: 0, truncated: false };
  return { ring: true, ...ring.query(q) };
}

// ---------------------------------------------------------------- account test

export interface AccountTestReply {
  account: string;
  ok: boolean;
  stage: 'credential' | 'connect' | 'tls' | 'login' | 'list' | null;
  code: ErrorCode | null;
  folders: number | null;
  capabilities: string[];
  ms: number;
  /** The steps MailService ran, in order (AccountTestResult.stages); [] when it reported none. */
  stages: Array<{ stage: Stage; ms: number; ok: boolean }>;
  /** The same vocabulary as GET /diagnose/network (null: failed before the network, e.g. no credential). */
  verdict: NetworkVerdict | null;
}

const STAGES = ['credential', 'connect', 'tls', 'login', 'list'] as const;
type Stage = typeof STAGES[number];
const isStage = (v: unknown): v is Stage => typeof v === 'string' && (STAGES as readonly string[]).includes(v);

export async function accountTest(deps: Deps, principal: Principal, accountId: string, signal?: AbortSignal): Promise<AccountTestReply> {
  if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) throw new MailError('invalid_argument', 'The account id is not valid.');
  const r = await deps.mail.testAccount(principal, accountId, { via: 'rest', ...(signal ? { signal } : {}) });
  // Allow-listed field by field (stage names from the closed list, numbers, booleans; nothing else passes)
  const stages: AccountTestReply['stages'] = [];
  for (const x of Array.isArray(r.stages) ? r.stages.slice(0, STAGES.length + 1) : []) {
    if (x && isStage(x.stage) && typeof x.ms === 'number' && Number.isFinite(x.ms) && x.ms >= 0) stages.push({ stage: x.stage, ms: Math.round(x.ms), ok: x.ok === true });
  }
  const stage = isStage(r.stage) ? r.stage : null;
  const code = typeof r.code === 'string' && Object.hasOwn(ERROR_STATUS, r.code) ? r.code : null;
  return {
    account: accountId,
    ok: r.ok === true,
    stage,
    code,
    folders: typeof r.folders === 'number' && Number.isFinite(r.folders) ? r.folders : null,
    capabilities: safeCapabilities(r.capabilities),
    ms: typeof r.ms === 'number' && Number.isFinite(r.ms) ? Math.round(r.ms) : 0,
    stages,
    verdict: r.ok === true ? 'reachable' : verdictOfAccountTest(stage, code),
  };
}
