/**
 * POST /ui/api/v1/client-errors (src/diagnose/client-errors.ts): a signed-in UI user's script error becomes an
 * instance-level error group with closed fields only; a message / stack is refused; the cross-site check applies;
 * the quota drops (and counts) a flood.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { CLIENT_ERROR_BURST } from '../../src/diagnose/client-errors.js';
import { listErrorGroups } from '../../src/diagnose/error-log.js';
import { HOST, PUBLIC_URL, startHarness, uiHeaders, type Harness } from '../helpers/app.js';

let h: Harness;
let t = Date.UTC(2026, 0, 1);
beforeAll(async () => { h = await startHarness({ ui: true, now: () => t }); });
afterAll(async () => { await h.close(); });

const post = (body: unknown, headers: Record<string, string> = { ...uiHeaders('read'), 'X-Requested-With': 'mailmanager-ui', Origin: PUBLIC_URL }): request.Test => {
  let r = request(h.url).post('/ui/api/v1/client-errors').set('Host', HOST).set('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(JSON.stringify(body));
};

describe('UI client errors', () => {
  it('records closed fields as an instance-level group (unrestricted admins only)', async () => {
    const r = await post({ name: 'TypeError', kind: 'error', file: 'page-mail.js', line: 12, column: 3, page: 'mail', request_id: 'req-0123456789abcdef' });
    expect(r.status).toBe(204);
    h.deps.diag!.flush();
    const groups = listErrorGroups(h.deps.diag!.db, { ch: 'ui' }, null).groups;
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ ch: 'ui', code: 'client_error', frame: 'ui/page-mail.js:TypeError', account_id: null, last_request_id: 'req-0123456789abcdef' });
    expect(listErrorGroups(h.deps.diag!.db, { ch: 'ui' }, { accounts: [{ id: 'soc', created_at: '2000-01-01T00:00:00.000Z' }] }).groups).toEqual([]);
  });

  it('a message, a stack or an unknown field is refused; free text never reaches the error log', async () => {
    for (const body of [
      { name: 'TypeError', kind: 'error', message: 'canary-subject-q1' },
      { name: 'TypeError', kind: 'error', stack: 'canary-subject-q1' },
      { name: 'Type Error canary-subject-q1', kind: 'error' },
      { name: 'TypeError', kind: 'error', page: 'canary-subject-q1!' },
    ]) expect((await post(body)).status).toBe(400);
    h.deps.diag!.flush();
    expect(JSON.stringify(h.deps.diag!.db.prepare('SELECT * FROM error_samples').all())).not.toContain('canary-subject-q1');
  });

  it('a file outside the UI assets is recorded as unknown', async () => {
    expect((await post({ name: 'RangeError', kind: 'error', file: 'other.js' })).status).toBe(204);
    h.deps.diag!.flush();
    expect(listErrorGroups(h.deps.diag!.db, { ch: 'ui' }, null).groups.map(g => g.frame)).toContain('ui/unknown:RangeError');
  });

  it('needs the cross-site headers and a signed-in user', async () => {
    expect((await post({ name: 'TypeError', kind: 'error' }, { ...uiHeaders('read') })).status).toBe(403);
    expect((await post({ name: 'TypeError', kind: 'error' }, { 'X-Requested-With': 'mailmanager-ui', Origin: PUBLIC_URL })).status).toBe(401);
  });

  it('a flood beyond the quota is answered 204 but not recorded', async () => {
    t += 3_600_000; // a full bucket
    for (let i = 0; i < CLIENT_ERROR_BURST + 5; i++) await post({ name: `Flood${i}`, kind: 'error' });
    h.deps.diag!.flush();
    const flood = listErrorGroups(h.deps.diag!.db, { ch: 'ui', limit: 500 }, null).groups.filter(g => g.frame?.includes('Flood'));
    expect(flood).toHaveLength(CLIENT_ERROR_BURST);
  });
});
