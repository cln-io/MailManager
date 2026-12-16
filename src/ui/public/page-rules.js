// #/rules/<account>: the rules of one account. Create / edit is a JSON textarea (the server's schema is the one
// validator; its error message is shown as is), "Test against newest 25" evaluates without acting, delete (admin).
import { accountPath, api } from '/ui/assets/api.js';
import { badge, button, h, loading, set, table } from '/ui/assets/dom.js';
import { hasRole, parseRuleJson, ruleEditable } from '/ui/assets/route.js';

export async function rulesPage(view, route, ctx) {
  const id = route.account;
  set(view, h('h1', {}, `Rules: ${id}`), loading());
  const r = await api.get(accountPath(id, '/rules'));
  if (!ctx.current()) return;
  const isAdmin = hasRole(ctx.me, 'admin');
  const detail = h('div', { class: 'detail' });
  const reload = () => rulesPage(view, route, ctx).catch(ctx.showError);

  set(view,
    h('h1', {}, `Rules: ${id}`),
    h('p', {}, h('a', { href: `#/runs/${encodeURIComponent(id)}` }, 'What the rules did (rule runs)'),
      ctx.status?.switches?.rules_enabled ? '' : ' · the rule engine is off on the server (MAILMANAGER_RULES_ENABLED=false): no rule runs'),
    isAdmin ? h('p', {}, button('New rule', () => editor(detail, id, null, ctx, reload), { class: 'primary' })) : null,
    table([
      { label: 'Id', cell: x => String(x.id) },
      { label: 'Name', cell: x => x.name },
      { label: 'Mode', cell: x => (x.mode === 'live' ? badge('live', 'warn') : badge('dry run')) },
      { label: 'Enabled', cell: x => badge(x.enabled ? 'yes' : 'no', x.enabled ? 'on' : 'off') },
      { label: 'Priority', cell: x => String(x.priority) },
      { label: 'Folder', cell: x => x.folder },
      {
        label: 'Actions', cell: x => h('div', { class: 'row-actions' },
          button(isAdmin ? 'Edit' : 'View', () => editor(detail, id, x, ctx, reload)),
          isAdmin ? button('Test against newest 25', () => testRule(detail, id, x, ctx)) : null,
          isAdmin ? button('Delete', () => removeRule(id, x, ctx, reload), { class: 'danger' }) : null),
      },
    ], r.rules || [], 'No rules for this account.'),
    detail);
}

function editor(detail, id, rule, ctx, reload) {
  const isAdmin = hasRole(ctx.me, 'admin');
  const area = h('textarea', { class: 'json', rows: '22', spellcheck: 'false', readOnly: !isAdmin });
  area.value = JSON.stringify(ruleEditable(rule), null, 2);
  const msg = h('p', { class: 'error-text' });
  const save = async () => {
    const parsed = parseRuleJson(area.value);
    if (parsed.error) { set(msg, parsed.error); return; }
    if (!(await ctx.confirm(rule ? `Save rule ${rule.id}?` : 'Create this rule?', [
      parsed.value.mode === 'live' ? 'Mode live: when the engine runs, its actions change mail.' : 'Mode dry run: it only records what it would do.',
    ]))) return;
    try {
      if (rule) await api.patch(accountPath(id, `/rules/${rule.id}`), parsed.value);
      else await api.post(accountPath(id, '/rules'), parsed.value);
      await reload();
    } catch (e) {
      // the schema's message, as the server wrote it (fixed text naming the field)
      set(msg, e && e.code ? [h('code', {}, e.code), ` ${e.message}`] : String(e));
    }
  };
  set(detail,
    h('h2', {}, rule ? `Rule ${rule.id}` : 'New rule'),
    h('p', { class: 'muted small' }, 'Fields: name, enabled, priority, folder, mode (dry_run | live), stop, match { mode: all | any, conditions: [{ field, op, value }] }, actions [{ type: move | copy | add_flags | remove_flags | mark_seen, … }]. See docs/API.md.'),
    area, msg,
    h('div', { class: 'actions' }, button('Close', () => set(detail)), isAdmin ? button(rule ? 'Save' : 'Create', save, { class: 'primary' }) : null));
}

async function testRule(detail, id, rule, ctx) {
  set(detail, h('h2', {}, `Test of rule ${rule.id}`), loading());
  try {
    const r = await api.post(accountPath(id, `/rules/${rule.id}/test`), { limit: 25 });
    const describe = a => (a.type === 'move' || a.type === 'copy' ? `${a.type} → ${a.folder}` : a.flags ? `${a.type} ${a.flags.join(' ')}` : a.type);
    set(detail,
      h('h2', {}, `Test of rule ${rule.id} on the newest messages of ${r.folder}`),
      h('p', { class: 'muted' }, 'Nothing was changed: this only evaluates the rule.'),
      table([
        { label: 'UID', cell: m => String(m.uid) },
        { label: 'Subject', cell: m => m.subject || '(no subject)' },
        { label: 'Matched', cell: m => (m.matched ? badge('match', 'on') : badge('no', 'off')) },
        { label: 'Actions', cell: m => (m.matched ? (m.actions || []).map(describe).join(', ') : '') },
      ], r.messages || [], 'The folder is empty.'));
  } catch (e) {
    set(detail);
    ctx.showError(e);
  }
}

async function removeRule(id, rule, ctx, reload) {
  if (!(await ctx.confirm(`Delete rule ${rule.id}?`, [`"${rule.name}" on account ${id}.`], 'Delete'))) return;
  try {
    await api.del(accountPath(id, `/rules/${rule.id}`));
    await reload();
  } catch (e) { ctx.showError(e); }
}
