/**
 * Source rules of SCOPE §5 / §17:
 *  - the mail libraries are imported only under src/mail/ (imapflow, mailparser), and the PGP library only by
 *    src/mail/pgp/lib.ts (other src/mail/pgp files may import its TYPES);
 *  - no armored private key is committed anywhere in the repository (test keys are generated at test time).
 */
import { describe, it, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : /\.(ts|js|mjs)$/.test(e.name) ? [p] : [];
  });
}

const IMPORT_RE = /(?:^|\n)\s*(import\s+(type\s+)?[^'"]*?from\s*|import\s*\(\s*|export\s+[^'"]*?from\s*)['"]([^'"]+)['"]/g;

function importsOf(file: string): Array<{ spec: string; typeOnly: boolean }> {
  const text = fs.readFileSync(file, 'utf8');
  const out: Array<{ spec: string; typeOnly: boolean }> = [];
  for (const m of text.matchAll(IMPORT_RE)) out.push({ spec: m[3], typeOnly: !!m[2] });
  return out;
}

describe('source rules', () => {
  const files = walk(path.join(ROOT, 'src'));
  const rel = (f: string): string => path.relative(ROOT, f).split(path.sep).join('/');

  it('imapflow and mailparser are imported only under src/mail/', () => {
    const bad = files.filter(f => !rel(f).startsWith('src/mail/') && importsOf(f).some(i => /^(imapflow|mailparser)(\/|$)/.test(i.spec)));
    expect(bad.map(rel)).toEqual([]);
  });

  it('openpgp is loaded only by src/mail/pgp/lib.ts (type imports elsewhere under src/mail/pgp/ only)', () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const i of importsOf(f)) {
        if (!/^openpgp(\/|$)/.test(i.spec)) continue;
        const r = rel(f);
        if (r === 'src/mail/pgp/lib.ts') continue;
        if (i.typeOnly && r.startsWith('src/mail/pgp/')) continue;
        bad.push(`${r} (${i.typeOnly ? 'type' : 'value'})`);
      }
    }
    expect(bad).toEqual([]);
    expect(importsOf(path.join(ROOT, 'src/mail/pgp/lib.ts')).filter(i => i.spec === 'openpgp' && !i.typeOnly)).toEqual([]); // dynamic import only
    expect(fs.readFileSync(path.join(ROOT, 'src/mail/pgp/lib.ts'), 'utf8')).toContain("import('openpgp')");
  });

  it('no armored private key is committed anywhere in the repository', () => {
    const marker = ['BEGIN PGP', 'PRIVATE KEY BLOCK'].join(' ');
    const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT }).toString('utf8').split('\0').filter(Boolean);
    const hits = tracked.filter(f => {
      const p = path.join(ROOT, f);
      try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > 5 * 1024 * 1024) return false;
        return fs.readFileSync(p).includes(marker);
      } catch { return false; }
    });
    expect(hits).toEqual([]);
  });
});
