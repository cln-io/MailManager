/**
 * The repository is public: the tree carries no local machine paths, no names of unrelated private tools, no
 * working files of the development process, and the licence facts stay consistent (LICENSE = the unmodified
 * AGPL-3.0 text, package.json, the image label, docs/THIRD-PARTY.md current with only compatible licences).
 *
 * Scans every file git tracks or would add (tracked + untracked, minus .gitignore), except package-lock.json
 * (third-party package names) and binary files.
 */
import { describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { THIRD_PARTY_FILE, licenceProblems, productionPackages, renderThirdParty } from '../scripts/third-party.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** SHA-256 of https://www.gnu.org/licenses/agpl-3.0.txt (34 523 bytes, 661 lines). */
const AGPL_SHA256 = '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0';

function treeFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  return [...new Set(out.split('\0').filter(Boolean))].filter(f => fs.existsSync(path.join(ROOT, f)) && fs.statSync(path.join(ROOT, f)).isFile());
}

function textFiles(): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  for (const f of treeFiles()) {
    if (f === 'package-lock.json') continue;
    const buf = fs.readFileSync(path.join(ROOT, f));
    if (buf.includes(0)) continue; // binary (images, fonts)
    result.push([f, buf.toString('utf8')]);
  }
  return result;
}

/** Each term split in two so this file does not match itself. */
const PRIVATE_NAMES = new RegExp(['bait' + 'box', 'vm' + 'ray', 'bit' + 'defender', 'bd' + 'helper'].join('|'), 'i');
const LOCAL_PATHS = new RegExp(['/' + 'Users/', '/' + 'private/tmp', '/' + 'home/[a-z][a-z0-9_-]*/'].join('|'));
const PROCESS_WORDS = new RegExp(['coordi' + 'nator', 'AGENT_' + 'PROGRESS'].join('|'), 'i');

function hits(re: RegExp): string[] {
  const found: string[] = [];
  for (const [f, text] of textFiles()) {
    if (re.test(f)) found.push(f);
    text.split('\n').forEach((line, i) => { if (re.test(line)) found.push(`${f}:${i + 1}`); });
  }
  return found;
}

describe('public tree', () => {
  it('names no unrelated private tool', () => {
    expect(hits(PRIVATE_NAMES)).toEqual([]);
  });

  it('holds no absolute path of a developer machine', () => {
    expect(hits(LOCAL_PATHS)).toEqual([]);
  });

  it('holds no development-process working files or process roles', () => {
    expect(treeFiles().filter(f => PROCESS_WORDS.test(path.basename(f)))).toEqual([]);
    expect(hits(PROCESS_WORDS)).toEqual([]);
  });

  it('LICENSE is the complete, unmodified GNU AGPL version 3 text', () => {
    const text = fs.readFileSync(path.join(ROOT, 'LICENSE'));
    expect(text.toString('utf8').split('\n')[0].trim()).toBe('GNU AFFERO GENERAL PUBLIC LICENSE');
    expect(crypto.createHash('sha256').update(text).digest('hex')).toBe(AGPL_SHA256);
  });

  it('package.json, the image and the README state AGPL-3.0-or-later', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { license?: string; private?: boolean; repository?: { url?: string } };
    expect(pkg.license).toBe('AGPL-3.0-or-later');
    expect(pkg.private).toBe(true);
    expect(pkg.repository?.url).toMatch(/^git\+https:\/\/github\.com\/[^/]+\/MailManager\.git$/);
    expect(fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8')).toMatch(/org\.opencontainers\.image\.licenses="AGPL-3\.0-or-later"/);
    expect(fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8')).toMatch(/org\.opencontainers\.image\.licenses=AGPL-3\.0-or-later/);
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    expect(readme).toMatch(/^## Licence$/m);
    expect(readme).toContain('Copyright (C) 2026 the MailManager authors');
    expect(readme).toContain('AGPL-3.0-or-later');
  });

  it('docs/THIRD-PARTY.md is current and every production licence is known to be compatible', () => {
    const pkgs = productionPackages(ROOT);
    expect(pkgs.length).toBeGreaterThan(5);
    expect(licenceProblems(pkgs)).toEqual([]);
    expect(fs.readFileSync(path.join(ROOT, THIRD_PARTY_FILE), 'utf8')).toBe(renderThirdParty(pkgs));
  });
});
