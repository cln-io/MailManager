/**
 * An in-test webhook receiver: node:http on 127.0.0.1 (no other network). Records every request (method, path,
 * headers, raw body) and every TCP connection, answers with `respond` (default 200 "ok").
 *
 *   const rx = await startReceiver();
 *   rx.allowEntry            // 'http://127.0.0.1:<port>' for MAILMANAGER_WEBHOOK_ALLOWED_HOSTS
 *   rx.url('/hook?token=x')  // a webhook URL on it
 *   rx.respond = () => ({ status: 500 });
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReceivedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  raw: string;
  json: any;
}

export interface Receiver {
  port: number;
  allowEntry: string;
  url: (path?: string) => string;
  requests: ReceivedRequest[];
  connections: number;
  respond: (req: ReceivedRequest) => { status: number; headers?: Record<string, string>; body?: string };
  close: () => Promise<void>;
}

export async function startReceiver(): Promise<Receiver> {
  const rx: Partial<Receiver> & { requests: ReceivedRequest[]; connections: number } = { requests: [], connections: 0 };
  rx.respond = () => ({ status: 200, body: 'ok' });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json: unknown;
      try { json = JSON.parse(raw); } catch { json = null; }
      const r: ReceivedRequest = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, raw, json };
      rx.requests.push(r);
      const out = rx.respond!(r);
      res.writeHead(out.status, out.headers ?? { 'Content-Type': 'text/plain' });
      res.end(out.body ?? '');
    });
  });
  server.on('connection', () => { rx.connections++; });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  rx.port = port;
  rx.allowEntry = `http://127.0.0.1:${port}`;
  rx.url = (path = '/hook') => `http://127.0.0.1:${port}${path}`;
  rx.close = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return rx as Receiver;
}

/** The receiver-side check of docs/WEBHOOKS.md: recompute the HMAC over timestamp + "." + raw body. */
export function verifySignature(secret: string, r: ReceivedRequest): boolean {
  const ts = String(r.headers['x-mailmanager-timestamp'] ?? '');
  const sig = String(r.headers['x-mailmanager-signature'] ?? '');
  const expected = `v1=${crypto.createHmac('sha256', secret).update(`${ts}.${r.raw}`).digest('hex')}`;
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}
