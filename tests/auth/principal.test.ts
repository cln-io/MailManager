import { describe, expect, it } from '@jest/globals';
import { matchApiKey, principalFromClaims, roleFromGroups } from '../../src/auth/principal.js';
import { sha256Hex } from '../../src/config.js';
import type { AuthConfig } from '../../src/types.js';

const KEY = 'mm_' + 'a'.repeat(40);
const auth = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  oidcConfigured: true, issuer: 'https://auth.example.test/', jwksUrl: 'https://auth.example.test/jwks', audience: 'https://mail.example.test',
  allowedAlgs: ['RS256'], clockSkewSec: 30, requiredScope: '', groupRead: 'r', groupWrite: 'w', groupAdmin: 'a',
  apiKeys: [{ name: 'ingest-prod', keySha256: sha256Hex(KEY), role: 'write', accounts: ['soc'] }],
  ...over,
});

describe('role from groups', () => {
  it('admin > write > read', () => {
    expect(roleFromGroups(['r', 'w', 'a'], auth())).toEqual({ role: 'admin', rule: 'group_admin' });
    expect(roleFromGroups(['r', 'w'], auth())).toEqual({ role: 'write', rule: 'group_write' });
    expect(roleFromGroups(['r'], auth())).toEqual({ role: 'read', rule: 'group_read' });
    expect(roleFromGroups(['other'], auth())).toBeNull();
  });

  it('unset write / admin groups are unreachable; unset read = every token reads', () => {
    expect(roleFromGroups([''], auth({ groupWrite: '', groupAdmin: '' }))).toBeNull();
    expect(roleFromGroups(['x'], auth({ groupRead: '', groupWrite: '', groupAdmin: '' }))).toEqual({ role: 'read', rule: 'read_open' });
  });

  it('principalFromClaims builds a user principal for all accounts, null without a role', () => {
    const p = principalFromClaims({ sub: 's1', preferred_username: 'bob', groups: ['w'], scope: 'openid x', azp: 'c' }, auth());
    expect(p).toEqual({ kind: 'user', name: 'bob', sub: 's1', role: 'write', groups: ['w'], scopes: ['openid', 'x'], clientId: 'c', accounts: null });
    expect(principalFromClaims({ sub: 's1', groups: ['nope'] }, auth())).toBeNull();
    expect(principalFromClaims({ groups: ['a'] }, auth())).toBeNull();
  });
});

describe('matchApiKey', () => {
  it('matches the configured key and carries its role and accounts', () => {
    expect(matchApiKey(KEY, auth())).toEqual({ kind: 'api_key', name: 'ingest-prod', sub: 'key:ingest-prod', role: 'write', groups: [], scopes: [], clientId: '', accounts: ['soc'] });
  });

  it('refuses unknown keys and anything not starting with mm_', () => {
    expect(matchApiKey(KEY + 'x', auth())).toBeNull();
    expect(matchApiKey(KEY.slice(3), auth({ apiKeys: [{ name: 'n', keySha256: sha256Hex(KEY.slice(3)), role: 'admin', accounts: null }] }))).toBeNull();
  });
});
