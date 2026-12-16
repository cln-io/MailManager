// #/accounts: the accounts table, the staged connection test, and (admin) create / edit. Never a password field:
// passwords live only in the server's MAILMANAGER_IMAP_CREDENTIALS; the form shows the key the operator must add.
import { accountPath, api } from '/ui/assets/api.js';
import { badge, button, field, h, loading, set, table, yesNo } from '/ui/assets/dom.js';
import { credentialKeys, formatTime, hasRole } from '/ui/assets/route.js';

export async function accountsPage(view, _route, ctx) {
  set(view, h('h1', {}, 'Accounts'), loading());
  const status = await ctx.refreshStatus();
  if (!ctx.current()) return;
  const isAdmin = hasRole(ctx.me, 'admin');
  const detail = h('div', { class: 'detail' });

  const rows = status.accounts || [];
  const grid = table([
    { label: 'Account', cell: a => h('div', {}, h('strong', {}, a.id), h('div', { class: 'muted small' }, a.name)) },
    { label: 'Enabled', cell: a => yesNo(a.enabled) },
    { label: 'Writes', cell: a => yesNo(a.allow_writes) },
    { label: 'Last ok', cell: a => formatTime(a.last_ok_at) || '—' },
    { label: 'Last error', cell: a => (a.last_error ? h('span', {}, h('code', {}, a.last_error), ` ${formatTime(a.last_error_at)}`) : '—') },
    { label: 'Connection', cell: a => badge(a.connected ? 'connected' : 'idle', a.connected ? 'on' : '') },
    {
      label: 'Open', cell: a => h('div', { class: 'row-actions' },
        h('a', { href: `#/mail/${encodeURIComponent(a.id)}` }, 'Mail'),
        h('a', { href: `#/rules/${encodeURIComponent(a.id)}` }, 'Rules'),
        h('a', { href: `#/runs/${encodeURIComponent(a.id)}` }, 'Rule runs'),
        h('a', { href: `#/webhooks/${encodeURIComponent(a.id)}` }, 'Webhooks')),
    },
    {
      label: 'Actions', cell: a => h('div', { class: 'row-actions' },
        isAdmin ? button('Test connection', () => testConnection(detail, a.id, ctx)) : null,
        isAdmin ? button('Edit', () => editForm(detail, ctx, a.id)) : null),
    },
  ], rows, 'No accounts yet.');

  set(view,
    h('h1', {}, 'Accounts'),
    isAdmin ? h('p', {}, button('New account', () => editForm(detail, ctx, null), { class: 'primary' })) : null,
    grid,
    detail);
}

async function testConnection(detail, id, ctx) {
  set(detail, h('h2', {}, `Connection test: ${id}`), loading());
  try {
    const r = await api.post(accountPath(id, '/test'));
    set(detail,
      h('h2', {}, `Connection test: ${id}`),
      h('p', {}, r.ok ? badge('ok', 'on') : badge(`failed at ${r.stage || '?'}`, 'bad'), ' ', r.code ? h('code', {}, r.code) : null, ` ${r.ms} ms`,
        r.folders !== null && r.folders !== undefined ? ` · ${r.folders} folders` : ''),
      table([
        { label: 'Stage', cell: s => s.stage },
        { label: 'Result', cell: s => (s.ok ? badge('ok', 'on') : badge('failed', 'bad')) },
        { label: 'Time', cell: s => `${s.ms} ms` },
      ], Array.isArray(r.stages) ? r.stages : [], 'No stage ran.'));
    await ctx.refreshStatus();
  } catch (e) {
    set(detail);
    ctx.showError(e);
  }
}

const num = v => (v === '' ? undefined : Number(v));

async function editForm(detail, ctx, id) {
  ctx.clearError();
  let account = null;
  let credential = null;
  if (id) {
    set(detail, loading());
    const r = await api.get(accountPath(id)).catch(e => { ctx.showError(e); return null; });
    if (!r) { set(detail); return; }
    account = r.account;
    credential = r.credential;
  }
  const a = account || { name: '', host: '', port: 993, tls: 'implicit', tls_verify: true, username: '', enabled: true, allow_writes: false, poll_interval_sec: 60 };
  const inputs = {
    id: h('input', { type: 'text', value: id || '', readOnly: !!id, placeholder: 'soc', maxlength: '40' }),
    name: h('input', { type: 'text', value: a.name, maxlength: '200' }),
    host: h('input', { type: 'text', value: a.host, placeholder: 'imap.example.test', maxlength: '253' }),
    port: h('input', { type: 'number', value: a.port, min: '1', max: '65535' }),
    tls: h('select', {}, ['implicit', 'starttls'].map(t => h('option', { value: t, selected: a.tls === t }, t))),
    username: h('input', { type: 'text', value: a.username, maxlength: '320' }),
    tls_verify: h('input', { type: 'checkbox', checked: a.tls_verify }),
    enabled: h('input', { type: 'checkbox', checked: a.enabled }),
    allow_writes: h('input', { type: 'checkbox', checked: a.allow_writes }),
    poll_interval_sec: h('input', { type: 'number', value: a.poll_interval_sec, min: '5', max: '86400' }),
  };
  const keyLine = h('p', { class: 'credkey' });
  const showKey = () => {
    const k = credentialKeys(inputs.username.value, inputs.host.value, Number(inputs.port.value) || null);
    set(keyLine,
      'Credential key for MAILMANAGER_IMAP_CREDENTIALS: ',
      k.key ? h('code', {}, k.key) : h('span', { class: 'muted' }, '(fill in user and host)'),
      k.keyWithPort ? [' or ', h('code', {}, k.keyWithPort)] : null,
      credential ? [' — ', badge(`credential ${credential}`, credential === 'found' ? 'on' : 'bad')] : null,
      h('div', { class: 'muted small' }, 'Passwords are never entered here: the operator adds the key and its password to the server secret. Changing user, host or port needs a new entry.'));
  };
  for (const el of [inputs.username, inputs.host, inputs.port]) el.addEventListener('input', showKey);
  showKey();

  const save = async () => {
    const body = {
      name: inputs.name.value, host: inputs.host.value.trim(), username: inputs.username.value.trim(),
      port: num(inputs.port.value), tls: inputs.tls.value, tls_verify: inputs.tls_verify.checked,
      enabled: inputs.enabled.checked, allow_writes: inputs.allow_writes.checked, poll_interval_sec: num(inputs.poll_interval_sec.value),
    };
    const title = id ? `Save account ${id}?` : `Create account ${inputs.id.value}?`;
    if (!(await ctx.confirm(title, ['The account is stored on the server. No password is sent.']))) return;
    try {
      const r = id ? await api.patch(accountPath(id), body) : await api.post('/accounts', { id: inputs.id.value.trim(), ...body });
      ctx.clearError();
      await editForm(detail, ctx, r.account.id);
      await ctx.refreshStatus();
    } catch (e) { ctx.showError(e); }
  };

  set(detail,
    h('h2', {}, id ? `Edit account ${id}` : 'New account'),
    h('div', { class: 'form' },
      field('Id', inputs.id, id ? null : 'lower-case letters, digits, dashes'),
      field('Name', inputs.name),
      field('Host', inputs.host),
      field('Port', inputs.port),
      field('TLS', inputs.tls),
      field('User name', inputs.username),
      field('Verify TLS certificate', inputs.tls_verify),
      field('Enabled', inputs.enabled),
      field('Allow writes', inputs.allow_writes, 'also needs MAILMANAGER_WRITES_ENABLED and role write'),
      field('Poll interval (s)', inputs.poll_interval_sec)),
    keyLine,
    h('div', { class: 'actions' }, button('Cancel', () => set(detail)), button(id ? 'Save' : 'Create', save, { class: 'primary' })));
}
