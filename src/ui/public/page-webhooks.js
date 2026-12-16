// #/webhooks/<account>: the webhooks of one account (state, last result), create / edit (name, folder picker, URL,
// payload) and "Send test" for an admin without an account restriction, "Turn off" for any admin, and the delivery
// outbox with Retry. The URL is shown as the server returns it: everything after the origin is "/…" unless the
// caller is an unrestricted admin (docs/WEBHOOKS.md).
import { accountPath, api, query } from '/ui/assets/api.js';
import { badge, button, field, h, loading, set, table } from '/ui/assets/dom.js';
import { formatTime, hasRole, isUnrestrictedAdmin, webhookFormBody } from '/ui/assets/route.js';

const STATE_KIND = { active: 'on', disabled: 'off', blocked_host: 'bad', no_secret: 'bad', engine_off: 'warn' };
const STATE_HINT = {
  blocked_host: 'Its host is not in MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: nothing is sent.',
  no_secret: 'No signing secret in MAILMANAGER_WEBHOOK_SECRETS: nothing is sent.',
  engine_off: 'MAILMANAGER_WEBHOOKS_ENABLED is false: arrivals are not watched (Send test still works).',
};
const DELIVERY_KIND = { delivered: 'on', pending: 'warn', held: 'warn', failed: 'bad' };

export async function webhooksPage(view, route, ctx) {
  const id = route.account;
  set(view, h('h1', {}, `Webhooks: ${id}`), loading());
  const [hooks, deliveries] = await Promise.all([api.get(accountPath(id, '/webhooks')), api.get(accountPath(id, '/webhook-deliveries') + query({ limit: 50 }))]);
  if (!ctx.current()) return;
  const isAdmin = hasRole(ctx.me, 'admin');
  const full = isUnrestrictedAdmin(ctx.me);
  const detail = h('div', { class: 'detail' });
  const reload = () => webhooksPage(view, route, ctx).catch(ctx.showError);
  const list = hooks.webhooks || [];
  const nameOf = wid => list.find(w => w.id === wid)?.name || String(wid);

  set(view,
    h('h1', {}, `Webhooks: ${id}`),
    h('p', { class: 'muted' }, 'When mail arrives in the folder, MailManager posts a signed notice to the URL. ',
      ctx.status?.switches?.webhooks_enabled ? '' : 'The webhook watcher is off on the server (MAILMANAGER_WEBHOOKS_ENABLED=false): nothing is sent except tests.'),
    full ? h('p', {}, button('New webhook', () => editor(detail, id, null, ctx, reload), { class: 'primary' })) : null,
    table([
      { label: 'Id', cell: w => String(w.id) },
      { label: 'Name', cell: w => w.name },
      { label: 'State', cell: w => h('span', { title: STATE_HINT[w.state] || '' }, badge(w.state.replace('_', ' '), STATE_KIND[w.state] || '')) },
      { label: 'Folder', cell: w => w.folder },
      { label: 'Payload', cell: w => w.payload },
      { label: 'URL', cell: w => h('code', {}, w.url) },
      {
        label: 'Last delivery', cell: w => (w.last_delivery_at
          ? h('span', {}, w.last_error ? [h('code', {}, w.last_error), ' '] : null, w.last_status_code ? `HTTP ${w.last_status_code} ` : '', formatTime(w.last_delivery_at),
            w.consecutive_failures ? ` · ${w.consecutive_failures} failed in a row` : '')
          : '—'),
      },
      {
        label: 'Actions', cell: w => h('div', { class: 'row-actions' },
          full ? button('Edit', () => editor(detail, id, w, ctx, reload)) : null,
          full ? button('Send test', () => sendTest(detail, id, w, ctx, reload)) : null,
          isAdmin && w.enabled ? button('Turn off', () => turnOff(id, w, ctx, reload)) : null,
          full ? button('Delete', () => removeHook(id, w, ctx, reload), { class: 'danger' }) : null),
      },
    ], list, 'No webhooks for this account.'),
    detail,
    h('h2', {}, 'Deliveries'),
    table([
      { label: 'Id', cell: d => String(d.id) },
      { label: 'Created', cell: d => formatTime(d.created_at) },
      { label: 'Webhook', cell: d => nameOf(d.webhook_id) },
      { label: 'UID', cell: d => String(d.uid) },
      { label: 'Status', cell: d => badge(d.status, DELIVERY_KIND[d.status] || '') },
      { label: 'Attempts', cell: d => String(d.attempts) },
      { label: 'Result', cell: d => h('span', {}, d.last_status_code ? `HTTP ${d.last_status_code} ` : '', d.last_error ? h('code', {}, d.last_error) : '') },
      { label: 'Next try', cell: d => formatTime(d.next_attempt_at) || '—' },
      { label: '', cell: d => (full && d.status === 'failed' ? button('Retry', () => retry(id, d, ctx, reload)) : '') },
    ], deliveries.deliveries || [], 'No deliveries yet.'));
}

async function editor(detail, id, w, ctx, reload) {
  const folders = await api.get(accountPath(id, '/folders')).catch(() => ({ folders: [] }));
  const paths = (folders.folders || []).map(f => f.path);
  const current = w ? w.folder : 'INBOX';
  if (!paths.includes(current)) paths.unshift(current);
  const f = {
    name: h('input', { type: 'text', value: w ? w.name : '', placeholder: 'pipeline', maxlength: '40' }),
    url: h('input', { type: 'text', value: w ? w.url : '', placeholder: 'the receiver URL (https)', maxlength: '2048' }),
    folder: h('select', {}, paths.map(p => h('option', { value: p, selected: p === current }, p))),
    payload: h('select', {}, ['ids', 'envelope'].map(p => h('option', { value: p, selected: (w ? w.payload : 'ids') === p }, p))),
    enabled: h('input', { type: 'checkbox', checked: w ? w.enabled : true }),
  };
  const msg = h('p', { class: 'error-text' });
  const save = async () => {
    const body = webhookFormBody({ name: f.name.value, url: f.url.value, folder: f.folder.value, payload: f.payload.value, enabled: f.enabled.checked });
    if (w) {
      // send only what changed
      for (const k of Object.keys(body)) if (body[k] === w[k]) delete body[k];
      if (!Object.keys(body).length) { set(detail); return; }
    }
    if (!(await ctx.confirm(w ? `Save webhook ${w.name}?` : 'Create this webhook?', [
      body.payload === 'envelope' || (!body.payload && w?.payload === 'envelope')
        ? 'Payload envelope: subject, addresses and date of each arriving message are sent to the URL.'
        : 'Payload ids: only message ids are sent; the receiver reads the rest through the API.',
    ]))) return;
    try {
      if (w) await api.patch(accountPath(id, `/webhooks/${w.id}`), body);
      else await api.post(accountPath(id, '/webhooks'), body);
      await reload();
    } catch (e) {
      set(msg, e && e.code ? [h('code', {}, e.code), ` ${e.message}`] : String(e));
    }
  };
  set(detail,
    h('h2', {}, w ? `Webhook ${w.name}` : 'New webhook'),
    field('Name', f.name, 'a-z, 0-9 and -; the signing secret is looked up as "<account>/<name>" (or "*")'),
    field('URL', f.url, 'https; the host must be in MAILMANAGER_WEBHOOK_ALLOWED_HOSTS; no user:password@, no #fragment'),
    field('Folder', f.folder),
    field('Payload', f.payload, 'ids: no mail content · envelope: subject, addresses, date, Message-ID, size, flags'),
    field('Enabled', f.enabled),
    msg,
    h('div', { class: 'actions' }, button('Close', () => set(detail)), button(w ? 'Save' : 'Create', save, { class: 'primary' })));
}

async function sendTest(detail, id, w, ctx, reload) {
  set(detail, h('h2', {}, `Test of webhook ${w.name}`), loading());
  try {
    const r = await api.post(accountPath(id, `/webhooks/${w.id}/test`));
    set(detail,
      h('h2', {}, `Test of webhook ${w.name}`),
      h('p', {}, r.ok ? badge('ok', 'on') : badge('failed', 'bad'), ' ', r.status_code ? `HTTP ${r.status_code} ` : '', r.code ? h('code', {}, r.code) : null, ` ${r.ms} ms`),
      h('div', { class: 'actions' }, button('Close', () => set(detail)), button('Reload', reload)));
  } catch (e) {
    set(detail);
    ctx.showError(e);
  }
}

async function turnOff(id, w, ctx, reload) {
  if (!(await ctx.confirm(`Turn webhook ${w.name} off?`, ['Its deliveries are held until it is turned on again.'], 'Turn off'))) return;
  try {
    await api.patch(accountPath(id, `/webhooks/${w.id}`), { enabled: false });
    await reload();
  } catch (e) { ctx.showError(e); }
}

async function removeHook(id, w, ctx, reload) {
  if (!(await ctx.confirm(`Delete webhook ${w.name}?`, [`Its deliveries on account ${id} are deleted with it.`], 'Delete'))) return;
  try {
    await api.del(accountPath(id, `/webhooks/${w.id}`));
    await reload();
  } catch (e) { ctx.showError(e); }
}

async function retry(id, d, ctx, reload) {
  try {
    await api.post(accountPath(id, `/webhook-deliveries/${d.id}/retry`));
    await reload();
  } catch (e) { ctx.showError(e); }
}
