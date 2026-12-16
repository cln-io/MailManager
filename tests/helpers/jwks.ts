/** A local JWKS server and token minting (loopback only; the config allows plain http to 127.0.0.1). */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWTPayload } from 'jose';

export const HOST = 'mailmanager.example.test';
/** MAILMANAGER_PUBLIC_URL of the harness = the REST token audience. */
export const PUBLIC_URL = `https://${HOST}`;
export const API_AUDIENCE = PUBLIC_URL;
/** MAILMANAGER_MCP_RESOURCE_URL default (public URL + /mcp) = the MCP token audience. */
export const RESOURCE = `https://${HOST}/mcp`;
export const ISSUER = 'https://auth.example.test/application/o/mailmanager/';

export interface Keys {
  rsa: { privateKey: CryptoKey; kid: string };
  ec: { privateKey: CryptoKey; kid: string };
  other: { privateKey: CryptoKey; kid: string };
  jwksUrl: string;
  server: http.Server;
  close: () => Promise<void>;
}

export async function startJwks(): Promise<Keys> {
  const rsa = await generateKeyPair('RS256', { extractable: true });
  const ec = await generateKeyPair('ES256', { extractable: true });
  const other = await generateKeyPair('RS256', { extractable: true });
  const jwks = {
    keys: [
      { ...(await exportJWK(rsa.publicKey)), kid: 'rsa-1', alg: 'RS256', use: 'sig' },
      { ...(await exportJWK(ec.publicKey)), kid: 'ec-1', alg: 'ES256', use: 'sig' },
    ],
  };
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(jwks));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    rsa: { privateKey: rsa.privateKey, kid: 'rsa-1' },
    ec: { privateKey: ec.privateKey, kid: 'ec-1' },
    other: { privateKey: other.privateKey, kid: 'unknown-9' },
    jwksUrl: `http://127.0.0.1:${port}/application/o/mailmanager/jwks/`,
    server,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

export function accessClaims(over: JWTPayload = {}): JWTPayload {
  return {
    iss: ISSUER,
    // both audiences, so one token works on /api (API_AUDIENCE) and /mcp (RESOURCE); override `aud` to test one
    aud: [API_AUDIENCE, RESOURCE],
    sub: 'u-123',
    azp: 'mailmanager-client',
    scope: 'openid email profile offline_access mailmanager',
    preferred_username: 'alice',
    groups: ['mm-read'],
    ...over,
  };
}

export async function mint(key: { privateKey: CryptoKey; kid: string }, claims: JWTPayload = accessClaims(), opts: { alg?: string; expSec?: number; nbfSec?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let jwt = new SignJWT(claims).setProtectedHeader({ alg: opts.alg ?? (key.kid.startsWith('ec') ? 'ES256' : 'RS256'), kid: key.kid, typ: 'JWT' }).setIssuedAt(now);
  if (!('exp' in claims)) jwt = jwt.setExpirationTime(now + (opts.expSec ?? 300));
  if (opts.nbfSec !== undefined) jwt = jwt.setNotBefore(now + opts.nbfSec);
  return jwt.sign(key.privateKey);
}

export function unsignedToken(claims: JWTPayload): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...claims, exp: Math.floor(Date.now() / 1000) + 300 })}.`;
}
