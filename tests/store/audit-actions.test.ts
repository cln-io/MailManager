/**
 * AUDIT_ACTIONS (src/store/audit.ts) is THE registry of audit actions; foldability is derived from it. This scan
 * finds every literal action handed to the audit under src/ — `action: '…'` in a file that writes audit rows, the
 * first string argument after (deps, principal) of a route's audited() helper, the members of MailService's
 * AuditAction union — and fails on one missing from the registry, and on a registry entry nothing uses.
 */
import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_ACTIONS } from '../../src/store/audit.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p)); else if (/\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

function usedActions(): Map<string, string[]> {
  const used = new Map<string, string[]>();
  const add = (a: string, f: string): void => { used.set(a, [...(used.get(a) ?? []), relative(root, f)]); };
  for (const f of sourceFiles(join(root, 'src'))) {
    if (f.endsWith(join('store', 'audit.ts'))) continue; // the registry itself
    const src = readFileSync(f, 'utf8');
    if (!/audit\.(begin|record)\(|\baudited\(|beginAudit\(|auditedGate\(|recordRefusal\(/.test(src)) continue;
    for (const m of src.matchAll(/\baction:\s*'([^']+)'/g)) add(m[1], f);
    for (const m of src.matchAll(/\baudited\(\s*[\w.]+\s*,\s*[\w.]+\s*,\s*'([^']+)'/g)) add(m[1], f);
    const union = /type AuditAction\s*=\s*([^;]+);/.exec(src);
    if (union) for (const m of union[1].matchAll(/'([^']+)'/g)) add(m[1], f);
  }
  return used;
}

describe('audit action registry', () => {
  it('every literal action passed to the audit under src/ is in AUDIT_ACTIONS, and every entry is used', () => {
    const used = usedActions();
    expect(used.size).toBeGreaterThan(10);
    const missing = [...used.entries()].filter(([a]) => !Object.hasOwn(AUDIT_ACTIONS, a)).map(([a, files]) => `${a} (${files.join(', ')})`);
    expect(missing).toEqual([]); // add it to AUDIT_ACTIONS with { changes } (src/store/audit.ts)
    expect(Object.keys(AUDIT_ACTIONS).filter(a => !used.has(a))).toEqual([]); // a stale entry
  });

  it('reads, decrypts, tests and pings change nothing', () => {
    for (const a of ['message.decrypt', 'message.raw', 'message.attachment']) expect(AUDIT_ACTIONS[a]).toEqual({ changes: false });
    for (const a of Object.keys(AUDIT_ACTIONS).filter(x => /\.(test|ping)$/.test(x))) expect(AUDIT_ACTIONS[a]).toEqual({ changes: false });
    expect(Object.keys(AUDIT_ACTIONS).some(x => x.endsWith('.test'))).toBe(true);
  });
});
