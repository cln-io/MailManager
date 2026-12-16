/**
 * npx tsx scripts/ui-dev-proxy.ts — open the web UI locally without Traefik / Authentik (docs/UI.md "Local viewing").
 *
 * A tiny reverse proxy on 127.0.0.1 that does what Traefik + Authentik do in production: it removes any identity
 * headers the browser sent, adds X-MailManager-Proxy-Secret and a FAKE identity (X-Authentik-Username / -Uid /
 * -Groups), and forwards to a MailManager on loopback. The server has no dev switch: it trusts these headers only
 * because the proxy knows the secret, exactly as in production. For development only — never expose it.
 *
 *   MAILMANAGER_UI_PROXY_SECRET=<same value as the server> npx tsx scripts/ui-dev-proxy.ts \
 *     [--target http://127.0.0.1:3000] [--port 3001] [--user dev-admin] [--uid dev-admin-1] [--groups mm-admin]
 *
 * Start the server with MAILMANAGER_UI_ENABLED=true, the same secret, and MAILMANAGER_PUBLIC_URL set to THIS proxy's
 * address (http://127.0.0.1:3001): the browser's Origin is the proxy's, and the UI's cross-site check compares them.
 * The Host header is passed through unchanged for the same reason. Then open http://127.0.0.1:3001/ui/.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: 'http://127.0.0.1:3000' },
    port: { type: 'string', default: '3001' },
    user: { type: 'string', default: 'dev-admin' },
    uid: { type: 'string', default: 'dev-admin-1' },
    groups: { type: 'string', default: 'mm-admin' },
  },
});

function fail(msg: string): never {
  process.stderr.write(`ui-dev-proxy: ${msg}\n`);
  process.exit(2);
}

const rawSecret = (process.env.MAILMANAGER_UI_PROXY_SECRET ?? '').trim();
const secret = rawSecret.startsWith('/') ? readFileSync(rawSecret, 'utf8').replace(/\r?\n+$/, '') : rawSecret;
if (secret.length < 32) fail('set MAILMANAGER_UI_PROXY_SECRET (the server\'s value, at least 32 characters; a value starting with / is a file)');

const target = new URL(values.target);
if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) fail('--target must be http:// on loopback (the secret never leaves this machine)');
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be 1-65535');

const isIdentity = (name: string): boolean => {
  const n = name.toLowerCase();
  return n.startsWith('x-authentik-') || n === 'x-mailmanager-proxy-secret' || n === 'x-litellm-api-key' || n === 'authorization';
};

const server = http.createServer((req, res) => {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !isIdentity(k)) headers[k] = v;
  headers['x-mailmanager-proxy-secret'] = secret;
  headers['x-authentik-username'] = values.user;
  headers['x-authentik-uid'] = values.uid;
  headers['x-authentik-groups'] = values.groups;
  const upstream = http.request({ hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || 80, method: req.method, path: req.url, headers }, up => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('ui-dev-proxy: MailManager is not reachable at the target\n');
  });
  req.pipe(upstream);
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`ui-dev-proxy: http://127.0.0.1:${port}/ui/ → ${target.origin} as a fake user in group(s) "${values.groups}" (development only)\n`);
});
