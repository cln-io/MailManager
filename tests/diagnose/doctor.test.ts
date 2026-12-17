/**
 * The offline doctor (src/diagnose/doctor.ts): read-only on a chmod 0444 copy in a read-only directory (nothing
 * created, nothing changed), next to a running server, the static checks, and its exit codes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { DOCTOR_EXIT, doctorBundle, runDoctor } from '../../src/diagnose/doctor.js';
import { BUNDLE_FORMAT } from '../../src/diagnose/bundle.js';
import { startProcessRun } from '../../src/diagnose/process-runs.js';
import { startHarness, type Harness } from '../helpers/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-doctor-'));
let h: Harness;
let dataDir: string;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  dataDir = path.join(root, 'data');
  h = await startHarness({ dataDir });
  env = { ...h.deps.env };
  startProcessRun(h.deps.dbs!.diag, { version: 'test', git_sha: null }); // the restart marker the real server writes
  h.deps.diag!.logStore.push({ t: new Date().toISOString(), level: 'warn', ch: 'mail', msg: 'doctor test line', code: 'x' });
  h.deps.diag!.flush();
});
afterAll(async () => {
  await h.close();
  const chmodAll = (d: string): void => { try { fs.chmodSync(d, 0o755); for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) chmodAll(p); else fs.chmodSync(p, 0o644); } } catch { /* gone */ } };
  chmodAll(root);
  fs.rmSync(root, { recursive: true, force: true });
});

const digest = (dir: string): Record<string, string> => Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));

describe('doctor', () => {
  it('reads next to the running server: files, the running run, the log line', () => {
    const d = runDoctor({ env, dataDir });
    try {
      expect(d.report.files.map(f => [f.name, f.opened !== null])).toEqual([['config', true], ['history', true], ['audit', true], ['diag', true]]);
      expect(d.report.server_running).toBe(true);
      expect(JSON.stringify(d.report.logs)).toContain('doctor test line');
      expect(d.report.checks.find(c => c.check === 'data directory')).toMatchObject({ ok: true });
      expect(d.report.checks.find(c => c.check === 'variable names')).toMatchObject({ ok: true });
      const b = doctorBundle(d, env);
      expect(b).toMatchObject({ format: BUNDLE_FORMAT, source: 'doctor' });
      expect(d.exit).toBe(DOCTOR_EXIT.ok);
    } finally { d.close(); }
  });

  it('a chmod 0444 copy in a read-only directory: works, creates and changes nothing', () => {
    if (process.getuid?.() === 0) return; // root ignores the modes
    h.deps.diag!.flush();
    for (const db of new Set(Object.values(h.deps.dbs!))) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const copy = path.join(root, 'copy');
    fs.mkdirSync(copy);
    for (const f of fs.readdirSync(dataDir).filter(f => f.endsWith('.db'))) { fs.copyFileSync(path.join(dataDir, f), path.join(copy, f)); fs.chmodSync(path.join(copy, f), 0o444); }
    fs.chmodSync(copy, 0o555);
    const before = digest(copy);
    const d = runDoctor({ env, dataDir: copy, quickCheck: true });
    try {
      expect(d.report.files.every(f => f.opened === 'immutable' && f.quick_check === 'ok')).toBe(true);
      expect(JSON.stringify(d.report.logs)).toContain('doctor test line');
      expect(d.report.checks.find(c => c.check === 'data directory')).toMatchObject({ ok: false });
      expect(d.report.findings.map(f => f.code)).toContain('data_dir_not_writable');
      expect(doctorBundle(d, env)).toMatchObject({ format: BUNDLE_FORMAT });
    } finally { d.close(); }
    expect(digest(copy)).toEqual(before);
  });

  it('exit codes: 4 nothing readable, 1 on an error finding', () => {
    const empty = path.join(root, 'empty'); fs.mkdirSync(empty);
    const d = runDoctor({ env, dataDir: empty });
    expect(d.exit).toBe(DOCTOR_EXIT.unreadable);
    expect(d.report.findings[0].code).toBe('no_database');
    d.close();
    const bad = runDoctor({ env: { ...env, MAILMANAGER_TYPO_VARIABLE: '1' }, dataDir });
    expect(bad.exit).toBe(DOCTOR_EXIT.problems);
    expect(bad.report.findings.map(f => f.code)).toContain('unknown_variable');
    bad.close();
    const legacyOnly = path.join(root, 'legacy'); fs.mkdirSync(legacyOnly); fs.writeFileSync(path.join(legacyOnly, 'mailmanager.db'), '');
    const l = runDoctor({ env, dataDir: legacyOnly });
    expect(l.report.findings.map(f => f.code)).toEqual(['legacy_layout']);
    expect(l.exit).toBe(DOCTOR_EXIT.ok);
    l.close();
  });

  it('a missing secret file and a broken CA file are errors, without their content', () => {
    const d = runDoctor({ env: { ...env, MAILMANAGER_WEBHOOK_SECRETS: path.join(root, 'nope'), NODE_EXTRA_CA_CERTS: path.join(root, 'nope-ca.pem') }, dataDir });
    try {
      expect(d.report.findings.map(f => f.code)).toEqual(expect.arrayContaining(['secret_unreadable', 'ca_file']));
      expect(d.exit).toBe(DOCTOR_EXIT.problems);
    } finally { d.close(); }
  });

  it('a run that stopped without a clean shutdown is named', () => {
    const copy = path.join(root, 'unclean'); fs.mkdirSync(copy);
    h.deps.diag!.flush();
    for (const db of new Set(Object.values(h.deps.dbs!))) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const f of fs.readdirSync(dataDir).filter(f => f.endsWith('.db'))) fs.copyFileSync(path.join(dataDir, f), path.join(copy, f));
    const d = runDoctor({ env, dataDir: copy, now: Date.now() + 3_600_000 });
    try {
      expect(d.report.server_running).toBe(false);
      expect(d.report.findings.map(f => f.code)).toContain('last_run_unclean');
    } finally { d.close(); }
  });
});
