// #/runs/<account> (what the rules did), #/audit (admin) and #/diagnose (admin): tables with "Load more"
// (keyset before_id) and the paste-safe diagnose report.
import { accountPath, api, query } from '/ui/assets/api.js';
import { badge, button, h, loading, set, table } from '/ui/assets/dom.js';
import { formatBytes, formatTime, hasRole } from '/ui/assets/route.js';

const PAGE = 50;

/** A keyset-paged table: fetchPage(before) → { rows, next }. */
async function pagedTable(container, columns, fetchPage, empty, ctx) {
  const list = h('div');
  const more = h('div', { class: 'more' });
  const rows = [];
  const load = async before => {
    const r = await fetchPage(before);
    if (!ctx.current()) return;
    rows.push(...r.rows);
    set(list, table(columns, rows, empty));
    set(more, r.next ? button('Load more', () => { load(r.next).catch(ctx.showError); }) : null);
  };
  set(container, list, more);
  await load(undefined);
}

const describeAction = a => (a.type === 'move' || a.type === 'copy' ? `${a.type} → ${a.folder}` : a.flags ? `${a.type} ${a.flags.join(' ')}` : a.type);
const outcomeKind = { applied: 'on', dry_run: '', skipped_writes_off: 'warn', failed: 'bad', ok: 'on', started: '', error: 'bad', refused: 'warn' };

export async function runsPage(view, route, ctx) {
  const id = route.account;
  const body = h('div', {}, loading());
  set(view, h('h1', {}, `Rule runs: ${id}`), h('p', {}, h('a', { href: `#/rules/${encodeURIComponent(id)}` }, 'The rules of this account')), body);
  await pagedTable(body, [
    { label: 'At', cell: r => formatTime(r.at) },
    { label: 'Rule', cell: r => String(r.rule_id) },
    { label: 'Folder', cell: r => r.folder },
    { label: 'UID', cell: r => String(r.uid) },
    { label: 'Subject', cell: r => r.subject || '' },
    { label: 'Outcome', cell: r => badge(r.outcome, outcomeKind[r.outcome] || '') },
    { label: 'Actions', cell: r => (r.actions || []).map(describeAction).join(', ') },
    { label: 'Code', cell: r => (r.code ? h('code', {}, r.code) : '') },
  ], async before => {
    const r = await api.get(accountPath(id, `/rule-runs${query({ limit: PAGE, before_id: before })}`));
    return { rows: r.runs || [], next: r.next_before_id };
  }, 'No rule runs yet.', ctx);
}

export async function auditPage(view, _route, ctx) {
  if (!hasRole(ctx.me, 'admin')) { set(view, h('h1', {}, 'Audit'), h('p', {}, 'The audit log needs role admin.')); return; }
  const body = h('div', {}, loading());
  set(view, h('h1', {}, 'Audit'), body);
  await pagedTable(body, [
    { label: 'At', cell: r => formatTime(r.at) },
    { label: 'Who', cell: r => h('span', {}, r.actor, h('span', { class: 'muted small' }, ` ${r.actor_kind} · ${r.via}`)) },
    { label: 'Action', cell: r => h('code', {}, r.action) },
    { label: 'Account', cell: r => r.account_id || '—' },
    { label: 'Outcome', cell: r => badge(r.outcome, outcomeKind[r.outcome] || '') },
    { label: 'Code', cell: r => (r.code ? h('code', {}, r.code) : '') },
    { label: 'Time', cell: r => (r.ms === null || r.ms === undefined ? '' : `${r.ms} ms`) },
    // one caller's events are folded per 60 s (a successful change only when identical): count and the time of the latest
    { label: 'Count', cell: r => (r.count > 1 ? h('span', {}, `×${r.count}`, h('span', { class: 'muted small' }, r.last_at ? ` until ${formatTime(r.last_at)}` : '')) : '') },
  ], async before => {
    const r = await api.get(`/audit${query({ limit: PAGE, before_id: before })}`);
    return { rows: r.entries || [], next: r.next_before_id };
  }, 'No audit rows.', ctx);
}

function section(title, value) {
  return h('details', { class: 'section' }, h('summary', {}, title), h('pre', { class: 'json' }, JSON.stringify(value, null, 2)));
}

export async function diagnosePage(view, _route, ctx) {
  // UI users have no account restriction (docs/UI.md): an admin here is always an unrestricted admin
  if (!hasRole(ctx.me, 'admin')) { set(view, h('h1', {}, 'Diagnose'), h('p', {}, 'The diagnose report needs role admin without an account restriction.')); return; }
  set(view, h('h1', {}, 'Diagnose'), loading());
  const report = await api.get('/diagnose');
  if (!ctx.current()) return;
  const copied = h('span', { class: 'muted small' });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      set(copied, ' copied');
    } catch { set(copied, ' copy failed (clipboard not available)'); }
  };
  const findings = report.findings || [];
  const errorsPanel = h('div', {}, loading());
  const storagePanel = h('div', {}, loading());
  set(view,
    h('h1', {}, 'Diagnose'),
    h('p', {}, button('Copy report', copy, { class: 'primary' }), copied, h('span', { class: 'muted small' }, ' The report is paste-safe: no host names, user names, addresses or secrets.')),
    h('h2', {}, 'Findings'),
    table([
      { label: 'Level', cell: f => badge(f.level, f.level === 'error' ? 'bad' : f.level === 'warn' ? 'warn' : '') },
      { label: 'Code', cell: f => h('code', {}, f.code) },
      { label: 'Account', cell: f => f.account || '' },
      { label: 'What', cell: f => f.message },
      { label: 'Fix', cell: f => f.fix },
    ], findings, 'No findings.'),
    h('h2', {}, 'Errors'),
    errorsPanel,
    h('h2', {}, 'Storage'),
    storagePanel,
    h('h2', {}, 'Report'),
    Object.entries(report).filter(([k]) => k !== 'findings').map(([k, v]) => section(k, v)));
  await Promise.all([loadErrors(errorsPanel, ctx), loadStorage(storagePanel, ctx)]);
}

const stateKind = { open: 'bad', acknowledged: 'warn', resolved: 'on' };

/** The error log (GET /diagnose/errors): open and acknowledged groups, with Acknowledge / Resolve. */
async function loadErrors(panel, ctx) {
  const r = await api.get(`/diagnose/errors${query({ limit: PAGE })}`);
  if (!ctx.current()) return;
  const setState = (g, state) => async () => {
    try {
      await api.patch(`/diagnose/errors/${g.id}`, { state });
      await loadErrors(panel, ctx);
    } catch (e) { ctx.showError(e); }
  };
  const groups = (r.groups || []).filter(g => g.state !== 'resolved');
  const c = r.counts || {};
  set(panel,
    h('p', { class: 'muted small' }, `${c.open || 0} open · ${c.acknowledged || 0} acknowledged · ${c.resolved || 0} resolved. One row per distinct error; a resolved one reopens when it happens again.`),
    table([
      { label: 'State', cell: g => badge(g.state, stateKind[g.state] || '') },
      { label: 'Last seen', cell: g => formatTime(g.last_seen) },
      { label: 'Count', cell: g => String(g.count) },
      { label: 'Where', cell: g => h('span', {}, h('code', {}, g.ch), g.code ? h('code', {}, ` ${g.code}`) : '') },
      { label: 'What', cell: g => g.template },
      { label: 'Account', cell: g => g.account_id || '—' },
      { label: 'Request', cell: g => (g.last_request_id ? h('code', {}, g.last_request_id) : '') },
      { label: '', cell: g => h('span', {}, g.state === 'open' ? button('Acknowledge', setState(g, 'acknowledged')) : null, ' ', button('Resolve', setState(g, 'resolved'))) },
    ], groups, 'No open errors.'));
}

/** Per-file sizes (GET /diagnose/storage, without the page check). */
async function loadStorage(panel, ctx) {
  const r = await api.get('/diagnose/storage?quick_check=false');
  if (!ctx.current()) return;
  set(panel, table([
    { label: 'File', cell: f => h('code', {}, f.file) },
    { label: 'Size', cell: f => (f.file_bytes === null ? 'memory' : formatBytes(f.file_bytes)) },
    { label: 'WAL', cell: f => formatBytes(f.wal_bytes || 0) },
    { label: 'Free pages', cell: f => String(f.freelist_count ?? '') },
    { label: 'Schema', cell: f => `${f.schema_version}/${f.schema_current}` },
  ], r.files || [], 'No database files.'));
}
