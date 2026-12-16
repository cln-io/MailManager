import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createTokenVerifier, TokenError, type OidcCheck } from '../../src/auth/token.js';
import { accessClaims, API_AUDIENCE, ISSUER, mint, startJwks, unsignedToken, type Keys } from '../helpers/jwks.js';

let keys: Keys;
let cfg: OidcCheck;

beforeAll(async () => {
  keys = await startJwks();
  cfg = { issuer: ISSUER, jwksUrl: keys.jwksUrl, audience: API_AUDIENCE, allowedAlgs: ['RS256', 'ES256'], clockSkewSec: 30, requiredScope: '' };
});
afterAll(async () => { await keys.close(); });

async function refusal(p: Promise<unknown>): Promise<TokenError> {
  try { await p; } catch (e) { if (e instanceof TokenError) return e; throw e; }
  throw new Error('expected a refusal');
}

describe('createTokenVerifier', () => {
  it('accepts a valid RS256 and ES256 access token and maps the claims', async () => {
    const v = createTokenVerifier(cfg);
    const t = await v.verify(await mint(keys.rsa, accessClaims({ groups: ['g1'] })));
    expect(t).toMatchObject({ sub: 'u-123', username: 'alice', groups: ['g1'], clientId: 'mailmanager-client' });
    expect(t.scopes).toContain('openid');
    expect((await v.verify(await mint(keys.ec))).sub).toBe('u-123');
  });

  it('refuses, each with its own reason', async () => {
    const v = createTokenVerifier(cfg);
    expect((await refusal(v.verify('opaque-token'))).reason).toMatch(/not a compact JWS/);
    expect((await refusal(v.verify(unsignedToken(accessClaims())))).reason).toMatch(/alg .* not allowed/);
    expect((await refusal(v.verify(await mint(keys.rsa, accessClaims({ iss: 'https://other.example.test/' }))))).reason).toMatch(/issuer mismatch/);
    expect((await refusal(v.verify(await mint(keys.rsa, accessClaims({ aud: 'https://other.example.test' }))))).reason).toMatch(/aud mismatch/);
    expect((await refusal(v.verify(await mint(keys.rsa, accessClaims({ exp: Math.floor(Date.now() / 1000) - 3600 }))))).reason).toMatch(/expired/);
    expect((await refusal(v.verify(await mint(keys.other)))).reason).toMatch(/not in JWKS/);
    const idToken = accessClaims();
    delete idToken.scope;
    expect((await refusal(v.verify(await mint(keys.rsa, idToken)))).reason).toMatch(/not an access token/);
  });

  it('a missing required scope is a 403 insufficient_scope', async () => {
    const e = await refusal(createTokenVerifier({ ...cfg, requiredScope: 'mail-admin' }).verify(await mint(keys.rsa)));
    expect(e.status).toBe(403);
    expect(e.oauthError).toBe('insufficient_scope');
  });

  it('an unreachable JWKS is a 503', async () => {
    const e = await refusal(createTokenVerifier({ ...cfg, jwksUrl: 'http://127.0.0.1:1/jwks' }).verify(await mint(keys.rsa)));
    expect(e.status).toBe(503);
  });

  it('never puts the token in the reason', async () => {
    const token = await mint(keys.rsa, accessClaims({ aud: 'x' }));
    const e = await refusal(createTokenVerifier(cfg).verify(token));
    expect(e.reason).not.toContain(token.split('.')[2]);
  });
});
