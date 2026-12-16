// #/mail/<account> (folders + message list) and #/mail/<account>/<mid> (read view). Mail content is untrusted: it
// is only ever put into text nodes; HTML bodies are never rendered (the "HTML source" toggle shows them as text),
// URLs are not turned into links and no remote content is loaded.
import { accountPath, api, downloadUrl, query } from '/ui/assets/api.js';
import { badge, button, field, h, loading, set, table } from '/ui/assets/dom.js';
import { buildHash, formatAddresses, formatBytes, formatTime, writeGate } from '/ui/assets/route.js';

const PAGE = 50;

export async function mailPage(view, route, ctx) {
  const id = route.account;
  const p = route.params;
  const folder = p.folder || 'INBOX';
  set(view, h('h1', {}, `Mail: ${id}`), loading());
  const foldersReply = await api.get(accountPath(id, `/folders${query({ counts: 'true' })}`));
  if (!ctx.current()) return;

  const folderList = h('ul', { class: 'folders' }, (foldersReply.folders || []).map(f => h('li', { class: f.path === folder ? 'active' : '' },
    f.selectable === false ? h('span', { class: 'muted' }, f.path)
      : h('a', { href: `#/mail/${encodeURIComponent(id)}${query({ folder: f.path })}` }, f.path),
    f.messages !== undefined ? h('span', { class: 'muted small' }, ` ${f.unseen ?? 0}/${f.messages}`) : null)));

  const filters = {
    unseen: h('input', { type: 'checkbox', checked: p.unseen === '1' }),
    from: h('input', { type: 'text', value: p.from || '', maxlength: '500' }),
    subject: h('input', { type: 'text', value: p.subject || '', maxlength: '500' }),
    text: h('input', { type: 'text', value: p.text || '', maxlength: '500' }),
  };
  const apply = () => ctx.go({ page: 'mail', account: id, params: {
    folder, unseen: filters.unseen.checked ? '1' : '', from: filters.from.value.trim(), subject: filters.subject.value.trim(), text: filters.text.value.trim(),
  } });
  for (const k of ['from', 'subject', 'text']) filters[k].addEventListener('keydown', e => { if (e.key === 'Enter') apply(); });

  const list = h('div');
  const more = h('div', { class: 'more' });
  const rows = [];
  const columns = [
    { label: 'Date', cell: m => formatTime(m.date || m.received_at) },
    { label: 'From', cell: m => formatAddresses(m.from) },
    { label: 'Subject', cell: m => h('a', { href: `#/mail/${encodeURIComponent(id)}/${encodeURIComponent(m.id)}${query({ folder })}` }, m.subject || '(no subject)') },
    { label: 'Size', cell: m => formatBytes(m.size) },
    { label: 'State', cell: m => [m.seen ? null : badge('unseen', 'on'), m.flagged ? badge('flagged', 'warn') : null, m.has_attachments ? badge('attachment') : null] },
  ];
  const load = async before => {
    const r = await api.get(accountPath(id, `/messages${query({
      folder, limit: PAGE, before_uid: before, unseen: p.unseen === '1' ? 'true' : '', from: p.from, subject: p.subject, text: p.text,
    })}`));
    if (!ctx.current()) return;
    rows.push(...(r.messages || []));
    set(list, table(columns, rows, 'No messages.'));
    set(more, r.next_before_uid ? button('Load more', () => { load(r.next_before_uid).catch(ctx.showError); }) : null);
  };

  set(view,
    h('h1', {}, `Mail: ${id}`),
    h('div', { class: 'split' },
      h('aside', {}, h('h2', {}, 'Folders'), folderList),
      h('div', { class: 'grow' },
        h('h2', {}, folder),
        h('div', { class: 'filters' },
          field('Unseen only', filters.unseen), field('From', filters.from), field('Subject', filters.subject), field('Text', filters.text),
          button('Apply', apply, { class: 'primary' })),
        list, more)));
  await load(undefined);
}

export async function messagePage(view, route, ctx) {
  const id = route.account;
  const folder = route.params.folder || 'INBOX';
  const back = `#/mail/${encodeURIComponent(id)}${query({ folder })}`;
  set(view, h('p', {}, h('a', { href: back }, '← Back to the list')), loading());
  const mPath = accountPath(id, `/messages/${encodeURIComponent(route.mid)}`);
  // PGP: decrypted only on the analyst's click (route param decrypt=1), never cached in the browser
  const decrypt = route.params.decrypt === '1';
  const m = await api.get(`${mPath}${query(decrypt ? { include: 'headers', decrypt: 'true' } : { include: 'headers' })}`);
  if (!ctx.current()) return;

  const summary = h('dl', { class: 'kv' },
    [['From', formatAddresses(m.from)], ['To', formatAddresses(m.to)], ['Cc', formatAddresses(m.cc)], ['Date', formatTime(m.date)],
      ['Received', formatTime(m.received_at)], ['Message-ID', m.message_id || ''], ['Size', formatBytes(m.size)], ['Flags', (m.flags || []).join(' ')]]
      .filter(([, v]) => v).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

  const pgp = m.pgp || {};
  const decrypted = pgp.decrypted === true;
  const body = decrypted ? null : h('pre', { class: 'body' }, m.text || '(no text body)');
  let showingHtml = false;
  const htmlToggle = decrypted ? null : button('HTML source', async () => {
    try {
      if (showingHtml) { set(body, m.text || '(no text body)'); showingHtml = false; set(htmlToggle, 'HTML source'); return; }
      const withHtml = await api.get(`${mPath}${query({ include: 'html' })}`);
      set(body, withHtml.html ? withHtml.html : '(no HTML part)', withHtml.html_truncated ? '\n\n[clipped]' : '');
      showingHtml = true;
      set(htmlToggle, 'Text body');
    } catch (e) { ctx.showError(e); }
  });

  const attachments = table([
    { label: 'File', cell: a => a.filename || `attachment ${a.index}` },
    { label: 'Type', cell: a => a.content_type },
    { label: 'Size', cell: a => formatBytes(a.size) },
    { label: 'SHA-256', cell: a => h('code', { class: 'small' }, a.sha256) },
    ...(decrypted ? [{ label: 'Decrypted', cell: a => a.decrypted ? badge('decrypted', 'on') : badge('not encrypted', 'warn') }] : []),
    { label: '', cell: a => h('a', { href: downloadUrl(`${mPath}/attachments/${a.index}${decrypted && a.decrypted ? '?decrypt=true' : ''}`), download: '' }, 'Download') },
  ], m.attachments || [], 'No attachments.');

  set(view,
    h('p', {}, h('a', { href: back }, '← Back to the list')),
    h('h1', { class: 'subject' }, m.subject || '(no subject)'),
    summary,
    await writeActions(id, m, mPath, folder, back, ctx),
    pgpBar(pgp, id, route, folder),
    h('div', { class: 'actions' }, htmlToggle, h('a', { class: 'button', href: downloadUrl(`${mPath}/raw`), download: '' }, 'Download .eml')),
    m.text_truncated && !decrypted ? h('p', { class: 'muted' }, 'The text body is clipped (MAILMANAGER_TEXT_CLIP_CHARS).') : null,
    decrypted ? decryptedBody(m, pgp) : body,
    h('h2', {}, 'Attachments'),
    attachments);
}

/**
 * PGP state above the body (SCOPE §17): "Encrypted (PGP)" badge; a Decrypt button only when this account has a matching
 * key. Signatures are never verified, and a bare "Decrypted" is never shown for a partially encrypted message.
 */
function pgpBar(pgp, id, route, folder) {
  if (!pgp.encrypted) return null;
  const items = [badge('Encrypted (PGP)', 'role')];
  if (pgp.decrypted) {
    items.push(pgp.coverage === 'full' ? badge('Decrypted', 'on') : badge('Partially encrypted — only the boxes marked decrypted were encrypted', 'warn'));
    items.push(h('span', { class: 'muted small' }, 'Decrypted content — signature not verified'));
  } else if (pgp.can_decrypt) {
    const href = buildHash({ page: 'message', account: id, mid: route.mid, params: { folder, decrypt: '1' } });
    items.push(h('a', { class: 'button primary', href }, 'Decrypt'));
    items.push(h('span', { class: 'muted small' }, 'Decrypting is recorded in the audit log.'));
  } else {
    items.push(h('span', { class: 'muted small' }, 'No PGP key of this account matches this message.'));
  }
  if (pgp.signed) items.push(badge('signed — signature not verified', 'off'));
  return h('div', { class: 'actions pgp-bar' }, items);
}

/** Decrypted content and what was NOT encrypted, in separate labelled boxes (labels are ours, text nodes only). */
function decryptedBody(m, pgp) {
  const boxes = [];
  const box = (kind, label, text, clipped) => h('section', { class: `pgp-box ${kind}` },
    h('div', { class: 'pgp-label' }, label),
    h('pre', { class: 'body' }, text),
    clipped ? h('p', { class: 'muted small' }, '[clipped]') : null);
  if (Array.isArray(pgp.blocks)) {
    for (const b of pgp.blocks) {
      boxes.push(b.decrypted
        ? box('decrypted', `Decrypted PGP block ${b.index + 1} of ${pgp.blocks.length} — signature not verified`, b.text || '(empty)', b.text_truncated)
        : box('failed', `PGP block ${b.index + 1} of ${pgp.blocks.length} — not decrypted (${b.code || 'decryption_failed'})`, '', false));
    }
  } else if (pgp.kind === 'mime' || (m.text && m.text.length)) {
    boxes.push(box('decrypted', 'Decrypted content — signature not verified', m.text || '(no text body)', m.text_truncated));
  }
  if (typeof pgp.cleartext_outside === 'string' && pgp.cleartext_outside.trim()) {
    boxes.push(box('outside', 'NOT ENCRYPTED — text outside the PGP block(s); anyone could have written it', pgp.cleartext_outside, pgp.cleartext_outside_truncated));
  }
  const notes = [];
  if (pgp.html_omitted) notes.push('The unencrypted HTML part is not shown.');
  if (pgp.unencrypted_parts_omitted) notes.push(`${pgp.unencrypted_parts_omitted} unencrypted part(s) outside the encrypted container are not shown.`);
  return h('div', { class: 'pgp-content' }, boxes, notes.map(n => h('p', { class: 'muted small' }, n)));
}

/** Move / seen / flag, only when role write + the global switch + the account's allow_writes are all on. */
async function writeActions(id, m, mPath, folder, back, ctx) {
  const gate = writeGate(ctx.me, ctx.status?.switches, ctx.account(id));
  if (!gate.allowed) return h('p', { class: 'muted' }, gate.reason);
  const expect = m.message_id ? { expect_message_id: m.message_id } : {};
  const flags = async (add, remove, label) => {
    if (!(await ctx.confirm(`${label}?`, [`Message: ${m.subject || '(no subject)'}`, `Account ${id}, folder ${folder}.`]))) return;
    try {
      await api.post(`${mPath}/flags`, { add, remove, ...expect });
      location.reload();
    } catch (e) { ctx.showError(e); }
  };
  const folders = await api.get(accountPath(id, '/folders')).catch(() => ({ folders: [] }));
  const dest = h('select', {}, (folders.folders || []).filter(f => f.selectable !== false && f.path !== folder).map(f => h('option', { value: f.path }, f.path)));
  const move = async () => {
    if (!dest.value) return;
    if (!(await ctx.confirm('Move this message?', [`Message: ${m.subject || '(no subject)'}`, `From ${folder} to ${dest.value} (account ${id}).`], 'Move'))) return;
    try {
      await api.post(`${mPath}/move`, { destination: dest.value, ...expect });
      location.hash = back;
    } catch (e) { ctx.showError(e); }
  };
  return h('div', { class: 'actions' },
    m.seen ? button('Mark unseen', () => flags([], ['\\Seen'], 'Mark unseen')) : button('Mark seen', () => flags(['\\Seen'], [], 'Mark seen')),
    m.flagged ? button('Unflag', () => flags([], ['\\Flagged'], 'Remove the flag')) : button('Flag', () => flags(['\\Flagged'], [], 'Flag')),
    h('span', { class: 'move' }, dest, button('Move to folder…', move)));
}
