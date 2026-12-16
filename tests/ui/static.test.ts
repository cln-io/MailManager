/**
 * The web UI's files (src/ui/public; docs/UI.md): no HTML sink in any script (mail content is attacker-controlled
 * and only ever goes into text nodes), no inline script / style / handler and nothing remote in the page, the
 * served allow list equals the folder, the build copies the folder; the pure helpers of route.js run in Node; the
 * identity-header stripper leaves exactly the UI paths to the UI router.
 */
import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Request, Response } from 'express';
import { UI_ASSETS, UI_HTML } from '../../src/ui/routes.js';
import { isUiPath, stripIdentityHeaders } from '../../src/mcp/endpoint.js';
import { parseGroupsHeader, proxySecretMatches, uiSub } from '../../src/ui/gate.js';
import { sha256Hex } from '../../src/config.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PUBLIC = path.join(ROOT, 'src/ui/public');
const files = readdirSync(PUBLIC).sort();
const scripts = files.filter(f => f.endsWith('.js'));

describe('UI files', () => {
  it('no script uses an HTML sink or evaluates strings', () => {
    const banned = [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/, /\bsetTimeout\s*\(\s*['"`]/, /\bcreateContextualFragment\b/, /\bDOMParser\b/, /\bsrcdoc\b/];
    expect(scripts.length).toBeGreaterThan(3);
    for (const f of scripts) {
      const text = readFileSync(path.join(PUBLIC, f), 'utf8');
      for (const re of banned) expect([f, re.source, re.test(text)]).toEqual([f, re.source, false]);
    }
  });

  it('nothing remote is loaded and no URL from mail becomes a link target', () => {
    for (const f of files.filter(n => !/\.(svg|png)$/.test(n))) {
      const text = readFileSync(path.join(PUBLIC, f), 'utf8');
      expect([f, /https?:\/\//.test(text)]).toEqual([f, false]);
      expect([f, /@import|url\(/.test(text)]).toEqual([f, false]);
    }
  });

  it('the icons are plain images: SVGs with a title and nothing that loads or runs, PNGs by their signature', () => {
    const svgs = files.filter(f => f.endsWith('.svg'));
    const pngs = files.filter(f => f.endsWith('.png'));
    expect(svgs).toEqual(['favicon.svg', 'mark-small-dark.svg', 'mark-small.svg']);
    expect(pngs).toEqual(['apple-touch-icon.png', 'favicon-32.png']);
    for (const f of svgs) {
      const text = readFileSync(path.join(PUBLIC, f), 'utf8');
      expect(text.startsWith('<svg xmlns="http://www.w3.org/2000/svg" ')).toBe(true);
      expect(text).toMatch(/<title>[^<]+<\/title>/);
      const rest = text.replace('xmlns="http://www.w3.org/2000/svg"', '');
      for (const re of [/https?:/, /href/i, /<script/i, /<style/i, /<image/i, /<foreignObject/i, /\son[a-z]+=/i, /url\(/]) expect([f, re.source, re.test(rest)]).toEqual([f, re.source, false]);
    }
    for (const f of pngs) expect(readFileSync(path.join(PUBLIC, f)).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const html = readFileSync(path.join(PUBLIC, UI_HTML), 'utf8');
    for (const f of [...svgs, ...pngs]) expect(html).toContain(`/ui/assets/${f}`);
  });

  it('the page has no inline script, style or handler', () => {
    const html = readFileSync(path.join(PUBLIC, UI_HTML), 'utf8');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/<form/i);
    expect(html).toContain('<script type="module" src="/ui/assets/app.js"></script>');
  });

  it('the served allow list is exactly the folder, and every import names a listed file', () => {
    expect([UI_HTML, ...Object.keys(UI_ASSETS)].sort()).toEqual(files);
    for (const f of scripts) {
      const text = readFileSync(path.join(PUBLIC, f), 'utf8');
      for (const m of text.matchAll(/from\s+'([^']+)'/g)) {
        expect(m[1]).toMatch(/^\/ui\/assets\/[a-z-]+\.js$/);
        expect(Object.keys(UI_ASSETS)).toContain(m[1].slice('/ui/assets/'.length));
      }
    }
  });

  it('the build copies src/ui/public to dist/ui/public, in the image too', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toBe('tsc -p tsconfig.build.json && node scripts/copy-ui-assets.mjs');
    const copy = readFileSync(path.join(ROOT, 'scripts/copy-ui-assets.mjs'), 'utf8');
    expect(copy).toContain("'../src/ui/public/'");
    expect(copy).toContain("'../dist/ui/public/'");
    const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    const build = dockerfile.slice(0, dockerfile.indexOf('\nFROM ', dockerfile.indexOf('\nFROM ') + 1));
    expect(build).toContain('COPY src ./src');
    expect(build).toContain('COPY scripts/copy-ui-assets.mjs ./scripts/copy-ui-assets.mjs');
    expect(build.indexOf('COPY scripts/copy-ui-assets.mjs')).toBeLessThan(build.indexOf('RUN npm run build'));
    expect(readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')).toContain('!scripts/copy-ui-assets.mjs');
    expect(dockerfile).toContain('COPY --from=build /app/dist ./dist');
  });
});

describe('route.js (pure helpers, imported in Node)', () => {
  it('parses and builds the hash routes', async () => {
    const r = await import(pathToFileURL(path.join(PUBLIC, 'route.js')).href);
    expect(r.parseHash('')).toEqual({ page: 'accounts', params: {} });
    expect(r.parseHash('#/accounts')).toEqual({ page: 'accounts', params: {} });
    expect(r.parseHash('#/mail/soc?folder=INBOX%2FSub&unseen=1&from=a&bogus=x')).toEqual({ page: 'mail', account: 'soc', params: { folder: 'INBOX/Sub', unseen: '1', from: 'a' } });
    expect(r.parseHash('#/mail/soc/m_AbCd12')).toEqual({ page: 'message', account: 'soc', mid: 'm_AbCd12', params: {} });
    expect(r.parseHash('#/rules/soc')).toEqual({ page: 'rules', account: 'soc', params: {} });
    expect(r.parseHash('#/runs/hr')).toEqual({ page: 'runs', account: 'hr', params: {} });
    expect(r.parseHash('#/webhooks/soc')).toEqual({ page: 'webhooks', account: 'soc', params: {} });
    expect(r.parseHash('#/audit').page).toBe('audit');
    expect(r.parseHash('#/diagnose').page).toBe('diagnose');
    for (const bad of ['#/mail/BAD', '#/mail/soc/not-an-id', '#/rules', '#/audit/x', '#/mail/%E0%A4%A', '#/nope', '#/mail/soc/m_AbCd12/extra', '#/webhooks', '#/webhooks/soc/1']) {
      expect([bad, r.parseHash(bad).page]).toEqual([bad, 'notfound']);
    }
    const routes = [
      { page: 'accounts', params: {} },
      { page: 'mail', account: 'soc', params: { folder: 'Läger & Co/2026', subject: 'a b' } },
      { page: 'message', account: 'soc', mid: 'm_AbCd12', params: { folder: 'INBOX' } },
      { page: 'rules', account: 'hr', params: {} },
      { page: 'runs', account: 'hr', params: {} },
      { page: 'webhooks', account: 'soc', params: {} },
      { page: 'audit', params: {} },
      { page: 'diagnose', params: {} },
    ];
    for (const route of routes) expect(r.parseHash(r.buildHash(route))).toEqual(route);
  });

  it('webhook helpers: who may change webhooks, the form body', async () => {
    const r = await import(pathToFileURL(path.join(PUBLIC, 'route.js')).href);
    expect(r.isUnrestrictedAdmin({ role: 'admin', accounts: null })).toBe(true);
    expect(r.isUnrestrictedAdmin({ role: 'admin', accounts: ['soc'] })).toBe(false);
    expect(r.isUnrestrictedAdmin({ role: 'write', accounts: null })).toBe(false);
    expect(r.isUnrestrictedAdmin(null)).toBe(false);
    expect(r.webhookFormBody({ name: ' pipeline ', url: ' https://hooks.example.test/x ', folder: 'INBOX', payload: 'envelope', enabled: false }))
      .toEqual({ name: 'pipeline', url: 'https://hooks.example.test/x', folder: 'INBOX', payload: 'envelope', enabled: false });
    expect(r.webhookFormBody({ name: '', url: '', payload: 'bogus' })).toEqual({});
  });

  it('write gate, credential keys and rule JSON', async () => {
    const r = await import(pathToFileURL(path.join(PUBLIC, 'route.js')).href);
    const on = { writes_enabled: true };
    expect(r.writeGate({ role: 'write' }, on, { allow_writes: true })).toEqual({ allowed: true, reason: '' });
    expect(r.writeGate({ role: 'read' }, on, { allow_writes: true }).allowed).toBe(false);
    expect(r.writeGate({ role: 'admin' }, { writes_enabled: false }, { allow_writes: true }).reason).toMatch(/MAILMANAGER_WRITES_ENABLED/);
    expect(r.writeGate({ role: 'admin' }, on, { allow_writes: false }).reason).toMatch(/allow_writes/);
    expect(r.credentialKeys('Svc@Example.TEST', 'IMAP.example.test', 993)).toEqual({ key: 'Svc@example.test@imap.example.test', keyWithPort: 'Svc@example.test@imap.example.test:993' });
    expect(r.credentialKeys('', 'h', 1)).toEqual({ key: '', keyWithPort: '' });
    expect(r.parseRuleJson('{"name":"x"}')).toEqual({ value: { name: 'x' } });
    expect(r.parseRuleJson('[1]').error).toMatch(/object/);
    expect(r.parseRuleJson('{').error).toMatch(/Not valid JSON/);
    expect(Object.keys(r.ruleEditable(null))).toEqual(['name', 'enabled', 'priority', 'folder', 'mode', 'stop', 'match', 'actions']);
    expect(r.formatTime('2026-12-16T10:11:12Z')).toBe('2026-12-16 10:11');
    expect(r.formatTime(null)).toBe('');
    expect(r.formatAddresses([{ name: 'A', address: 'a@example.test' }, { name: '', address: 'b@example.test' }])).toBe('A <a@example.test>, b@example.test');
  });
});

describe('forward-auth gate helpers and the stripper', () => {
  it('UI paths are /ui and below, case-insensitive like Express mounts', () => {
    for (const p of ['/ui', '/ui/', '/ui/api/v1/status', '/UI/assets/app.js']) expect([p, isUiPath(p)]).toEqual([p, true]);
    for (const p of ['/uix', '/api/v1/ui', '/mcp', '/', '/u/i', '/%75i/']) expect([p, isUiPath(p)]).toEqual([p, false]);
  });

  it('stripIdentityHeaders removes the headers everywhere except under /ui (both directions)', () => {
    const run = (p: string): Record<string, unknown> => {
      const headers: Record<string, unknown> = { 'x-authentik-username': 'u', 'x-mailmanager-proxy-secret': 's', 'x-litellm-api-key': 'k', accept: 'a' };
      const req = { path: p, headers, rawHeaders: ['X-Authentik-Username', 'u', 'X-MailManager-Proxy-Secret', 's', 'x-litellm-api-key', 'k', 'Accept', 'a'] } as unknown as Request;
      let called = false;
      stripIdentityHeaders(req, {} as Response, () => { called = true; });
      expect(called).toBe(true);
      return { headers: req.headers, raw: req.rawHeaders };
    };
    expect(run('/api/v1/status')).toEqual({ headers: { accept: 'a' }, raw: ['Accept', 'a'] });
    expect(run('/mcp')).toEqual({ headers: { accept: 'a' }, raw: ['Accept', 'a'] });
    expect(Object.keys(run('/ui/api/v1/status').headers as object)).toEqual(['x-authentik-username', 'x-mailmanager-proxy-secret', 'x-litellm-api-key', 'accept']);
  });

  it('proxy secret compare, sub and group parsing', () => {
    const secret = 'x'.repeat(40);
    expect(proxySecretMatches(secret, sha256Hex(secret))).toBe(true);
    expect(proxySecretMatches(`${secret}y`, sha256Hex(secret))).toBe(false);
    expect(proxySecretMatches('', sha256Hex(''))).toBe(false);
    expect(proxySecretMatches(secret, '')).toBe(false);
    expect(uiSub({ username: 'someone', uid: 'abc123' })).toBe('ui:abc123');
    expect(uiSub({ username: 'someone', uid: '' })).toMatch(/^ui:user-[0-9a-f]{16}$/);
    expect(uiSub({ username: 'someone', uid: 'has space' })).not.toContain('someone');
    expect(parseGroupsHeader('a, b|c||  d ')).toEqual(['a, b', 'c', 'd']);
    expect(parseGroupsHeader('')).toEqual([]);
  });
});
