// Pure helpers of the web UI (no DOM access at load: tests/ui/route.test.ts imports this file in Node).
//
// Hash routes (a pasted link lands on the same view):
//   #/accounts · #/mail/<account>?folder=…&unseen=1&from=…&subject=…&text=… · #/mail/<account>/<mid>?folder=…
//   #/rules/<account> · #/runs/<account> · #/webhooks/<account> · #/audit · #/diagnose

export const ROLE_RANK = { read: 1, write: 2, admin: 3 };

const ACCOUNT_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const MID_RE = /^m_[A-Za-z0-9_-]{4,2048}$/;
export const MAIL_PARAMS = ['folder', 'unseen', 'from', 'subject', 'text', 'decrypt'];

function decode(part) {
  try { return decodeURIComponent(part); } catch { return null; }
}

/** '#/mail/soc?folder=INBOX' → { page: 'mail', account: 'soc', params: { folder: 'INBOX' } }; unknown → page 'notfound'. */
export function parseHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const q = raw.indexOf('?');
  const pathPart = q >= 0 ? raw.slice(0, q) : raw;
  const params = {};
  if (q >= 0) {
    for (const [k, v] of new URLSearchParams(raw.slice(q + 1))) {
      if (MAIL_PARAMS.includes(k) && v !== '') params[k] = v;
    }
  }
  const parts = pathPart.split('/').filter(Boolean).map(decode);
  if (parts.some(p => p === null)) return { page: 'notfound', params: {} };
  const [page, account, mid, ...rest] = parts;
  if (!page) return { page: 'accounts', params: {} };
  if (rest.length) return { page: 'notfound', params: {} };
  if ((page === 'accounts' || page === 'audit' || page === 'diagnose') && !account) return { page, params: {} };
  if ((page === 'rules' || page === 'runs' || page === 'webhooks') && account && ACCOUNT_RE.test(account) && !mid) return { page, account, params: {} };
  if (page === 'mail' && account && ACCOUNT_RE.test(account)) {
    if (!mid) return { page: 'mail', account, params };
    if (MID_RE.test(mid)) return { page: 'message', account, mid, params };
  }
  return { page: 'notfound', params: {} };
}

/** The inverse of parseHash. */
export function buildHash(route) {
  const params = new URLSearchParams();
  for (const k of MAIL_PARAMS) {
    const v = route.params && route.params[k];
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  const enc = encodeURIComponent;
  switch (route.page) {
    case 'mail': return `#/mail/${enc(route.account)}${qs ? `?${qs}` : ''}`;
    case 'message': return `#/mail/${enc(route.account)}/${enc(route.mid)}${qs ? `?${qs}` : ''}`;
    case 'rules': return `#/rules/${enc(route.account)}`;
    case 'runs': return `#/runs/${enc(route.account)}`;
    case 'webhooks': return `#/webhooks/${enc(route.account)}`;
    case 'audit': return '#/audit';
    case 'diagnose': return '#/diagnose';
    default: return '#/accounts';
  }
}

/**
 * May this caller create / change / test webhooks? Only an admin WITHOUT an account restriction (the server checks
 * again; a restricted admin may only turn a webhook off).
 */
export function isUnrestrictedAdmin(me) {
  return hasRole(me, 'admin') && (me.accounts === null || me.accounts === undefined);
}

/** The webhook form's fields as the API body; '' url / name mean "not given". */
export function webhookFormBody(form) {
  const body = {};
  if (form.name) body.name = String(form.name).trim();
  if (form.url) body.url = String(form.url).trim();
  if (form.folder) body.folder = String(form.folder);
  if (form.payload === 'ids' || form.payload === 'envelope') body.payload = form.payload;
  if (typeof form.enabled === 'boolean') body.enabled = form.enabled;
  return body;
}

export function hasRole(me, role) {
  return !!me && (ROLE_RANK[me.role] || 0) >= ROLE_RANK[role];
}

/**
 * May this caller change mail in this account from the UI? Needs role write AND the global switch AND the
 * account's allow_writes (the server checks all three again). `reason` says which one is missing.
 */
export function writeGate(me, switches, account) {
  if (!hasRole(me, 'write')) return { allowed: false, reason: 'Changes are off: your role is read-only.' };
  if (!switches || switches.writes_enabled !== true) return { allowed: false, reason: 'Changes are off: MAILMANAGER_WRITES_ENABLED is false on the server.' };
  if (!account || account.allow_writes !== true) return { allowed: false, reason: 'Changes are off for this account (allow_writes is false).' };
  return { allowed: true, reason: '' };
}

/**
 * The MAILMANAGER_IMAP_CREDENTIALS keys that would match an account (the server's rule: user with the domain part
 * lower-cased, host lower-cased; `user@host:port` wins over `user@host`).
 */
export function credentialKeys(username, host, port) {
  const user = String(username || '');
  const at = user.lastIndexOf('@');
  const u = at < 0 ? user : `${user.slice(0, at)}@${user.slice(at + 1).toLowerCase()}`;
  let h = String(host || '').trim().replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (h.includes(':')) h = `[${h}]`;
  if (!u || !h) return { key: '', keyWithPort: '' };
  return { key: `${u}@${h}`, keyWithPort: port ? `${u}@${h}:${port}` : '' };
}

export function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

/** ISO time → 'YYYY-MM-DD HH:MM' (UTC), '' for null / junk. */
export function formatTime(iso) {
  if (typeof iso !== 'string') return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toISOString().slice(0, 16).replace('T', ' ');
}

/** Addresses → 'Name <a@b>' list (shown as text only). */
export function formatAddresses(list) {
  if (!Array.isArray(list)) return '';
  return list.map(a => (a && a.name ? `${a.name} <${a.address || ''}>` : (a && a.address) || '')).filter(Boolean).join(', ');
}

/** The editable fields of a rule, for the JSON textarea. */
export function ruleEditable(rule) {
  const r = rule || {};
  return {
    name: r.name ?? 'new rule',
    enabled: r.enabled ?? false,
    priority: r.priority ?? 100,
    folder: r.folder ?? 'INBOX',
    mode: r.mode ?? 'dry_run',
    stop: r.stop ?? false,
    match: r.match ?? { mode: 'all', conditions: [{ field: 'from', op: 'domain_is', value: 'example.test' }] },
    actions: r.actions ?? [{ type: 'add_flags', flags: ['\\Flagged'] }],
  };
}

/** Parses the rule textarea: { value } or { error } (a JSON syntax problem; the server validates the rest). */
export function parseRuleJson(text) {
  let v;
  try { v = JSON.parse(text); } catch (e) { return { error: `Not valid JSON: ${e instanceof Error ? e.message : 'parse error'}` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'The rule must be a JSON object.' };
  return { value: v };
}
