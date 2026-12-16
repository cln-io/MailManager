// The web UI shell: header (who am I, switches), error bar, in-page confirmation dialog, hash router.
import { api, ApiError } from '/ui/assets/api.js';
import { badge, button, h, set } from '/ui/assets/dom.js';
import { buildHash, hasRole, parseHash } from '/ui/assets/route.js';
import { accountsPage } from '/ui/assets/page-accounts.js';
import { mailPage, messagePage } from '/ui/assets/page-mail.js';
import { rulesPage } from '/ui/assets/page-rules.js';
import { auditPage, diagnosePage, runsPage } from '/ui/assets/page-admin.js';
import { webhooksPage } from '/ui/assets/page-webhooks.js';

const $ = id => document.getElementById(id);

const ctx = {
  me: null,
  status: null,
  /** Re-reads GET /status (switches, accounts with connection state). */
  async refreshStatus() {
    ctx.status = await api.get('/status');
    renderHeader();
    renderFooter();
    return ctx.status;
  },
  account(id) {
    return (ctx.status?.accounts || []).find(a => a.id === id) || null;
  },
  showError,
  clearError,
  confirm: confirmDialog,
  go(route) { location.hash = buildHash(route); },
};

function showError(e) {
  const bar = $('errorbar');
  if (e instanceof ApiError && e.sessionExpired) {
    set($('errortext'), 'Session expired — reload. ', button('Reload', () => location.reload()));
  } else if (e instanceof ApiError) {
    set($('errortext'), h('code', {}, e.code), ` ${e.message}`, e.requestId ? h('span', { class: 'muted small' }, ' request id ', h('code', {}, e.requestId)) : null);
  } else {
    set($('errortext'), e instanceof Error ? e.message : String(e));
  }
  bar.hidden = false;
}

function clearError() {
  $('errorbar').hidden = true;
}

/** The in-page confirmation (<dialog>, never window.confirm): resolves true on Confirm. */
function confirmDialog(title, lines, confirmLabel = 'Confirm') {
  const dlg = $('confirm');
  return new Promise(resolve => {
    const done = v => { dlg.close(); resolve(v); };
    set(dlg,
      h('h2', {}, title),
      (Array.isArray(lines) ? lines : [lines]).map(l => h('p', {}, l)),
      h('div', { class: 'actions' },
        button('Cancel', () => done(false)),
        button(confirmLabel, () => done(true), { class: 'primary' })));
    dlg.addEventListener('cancel', () => resolve(false), { once: true });
    dlg.showModal();
  });
}

function renderHeader() {
  const me = ctx.me;
  set($('who'), me ? [h('span', { class: 'who-name' }, me.name), ' ', badge(me.role, 'role')] : '');
  const sw = ctx.status?.switches || {};
  set($('switches'),
    badge(`writes ${sw.writes_enabled ? 'on' : 'off'}`, sw.writes_enabled ? 'on' : 'off'),
    badge(`rules ${sw.rules_enabled ? 'on' : 'off'}`, sw.rules_enabled ? 'on' : 'off'),
    badge(`MCP ${sw.mcp_enabled ? 'on' : 'off'}`, sw.mcp_enabled ? 'on' : 'off'),
    badge(`webhooks ${sw.webhooks_enabled ? 'on' : 'off'}`, sw.webhooks_enabled ? 'on' : 'off'));
  const links = [h('a', { href: '#/accounts' }, 'Accounts')];
  if (hasRole(me, 'admin')) links.push(h('a', { href: '#/audit' }, 'Audit'), h('a', { href: '#/diagnose' }, 'Diagnose'));
  set($('nav'), links);
}

/** An absolute http(s) URL as given, else null: never a javascript: or data: link. */
function httpLink(v) {
  if (typeof v !== 'string') return null;
  try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; } catch { return null; }
}

/** Footer: version and where the source code of this running service can be had (AGPL-3.0 §13; GET /status `source`). */
function renderFooter() {
  const st = ctx.status;
  if (!st) return;
  const source = httpLink(st.source);
  set($('footer'),
    `MailManager ${st.version || ''}`.trim(),
    source ? [' · ', h('a', { href: source, rel: 'noopener noreferrer', target: '_blank' }, 'Source code'), ' (AGPL-3.0-or-later)'] : '');
}

let renderSeq = 0;

async function render() {
  const seq = ++renderSeq;
  const route = parseHash(location.hash);
  const main = $('main');
  clearError();
  const pages = { accounts: accountsPage, mail: mailPage, message: messagePage, rules: rulesPage, runs: runsPage, webhooks: webhooksPage, audit: auditPage, diagnose: diagnosePage };
  const page = pages[route.page];
  if (!page) {
    set(main, h('h1', {}, 'Not found'), h('p', {}, h('a', { href: '#/accounts' }, 'Back to the accounts')));
    return;
  }
  const view = h('section', { class: 'page' });
  set(main, view);
  try {
    // a newer navigation wins: a slow page must not paint over the next one
    await page(view, route, { ...ctx, current: () => seq === renderSeq });
  } catch (e) {
    if (seq === renderSeq) showError(e);
  }
}

// The page's own script errors go to the server's error log (POST /client-errors): the class name, the UI file,
// line / column and the page only — never the message or the stack (they can carry what the page showed).
let reported = 0;
function reportClientError(kind, err, filename, line, column) {
  if (reported >= 20) return; // per page load; the server has its own quota
  reported++;
  const name = err && typeof err.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(err.name) ? err.name : 'Error';
  const m = typeof filename === 'string' ? /\/ui\/assets\/([a-z][a-z0-9-]{0,40}\.js)(?:[?#]|$)/.exec(filename) : null;
  const page = parseHash(location.hash).page;
  const body = { name, kind, file: m ? m[1] : null, line: Number.isInteger(line) ? line : null, column: Number.isInteger(column) ? column : null, page: /^[a-z][a-z-]{0,30}$/.test(page) ? page : null };
  if (err instanceof ApiError && err.requestId && /^[A-Za-z0-9._:-]{8,64}$/.test(err.requestId)) body.request_id = err.requestId;
  api.post('/client-errors', body).catch(() => { /* never report the report */ });
}
window.addEventListener('error', e => reportClientError('error', e.error, e.filename, e.lineno, e.colno));
window.addEventListener('unhandledrejection', e => {
  // an API refusal shown to the user is not a script error
  if (e.reason instanceof ApiError) return;
  reportClientError('unhandledrejection', e.reason, null, null, null);
});

async function start() {
  $('errorclose').addEventListener('click', clearError);
  try {
    ctx.me = await api.me();
    await ctx.refreshStatus();
  } catch (e) {
    renderHeader();
    showError(e);
    return;
  }
  window.addEventListener('hashchange', () => { void render(); });
  await render();
}

void start();
