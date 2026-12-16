// #/runs/<account> (what the rules did), #/audit (admin) and #/diagnose (admin): tables with "Load more"
// (keyset before_id) and the paste-safe diagnose report.
import { accountPath, api, query } from '/ui/assets/api.js';
import { badge, button, h, loading, set, table } from '/ui/assets/dom.js';
import { formatTime, hasRole } from '/ui/assets/route.js';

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
    h('h2', {}, 'Report'),
    Object.entries(report).filter(([k]) => k !== 'findings').map(([k, v]) => section(k, v)));
}
