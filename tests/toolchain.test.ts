/**
 * Toolchain drift (docs/UPGRADING.md): the Node major is stated once per file and every statement agrees —
 * package.json `engines`, `.nvmrc`, the Dockerfile `FROM` lines and the CI `setup-node` step. The base image is
 * pinned by digest, and every action a workflow uses is pinned to a commit SHA.
 */
import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');
const WORKFLOW_DIR = '.github/workflows';
const workflows = readdirSync(path.join(ROOT, WORKFLOW_DIR))
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: f, text: read(path.join(WORKFLOW_DIR, f)) }));

function majorOf(version: string): number {
  const m = /(\d+)/.exec(version);
  if (!m) throw new Error(`no version number in "${version}"`);
  return Number(m[1]);
}

const nvmrc = read('.nvmrc').trim();
const nodeMajor = majorOf(nvmrc);

describe('Node version', () => {
  it('.nvmrc names one exact release', () => {
    expect(nvmrc).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('package.json engines names the same major', () => {
    const pkg = JSON.parse(read('package.json')) as { engines?: { node?: string } };
    expect(pkg.engines?.node).toBeDefined();
    expect(majorOf(pkg.engines!.node!)).toBe(nodeMajor);
  });

  it('every Dockerfile FROM is the .nvmrc release, pinned by digest', () => {
    const froms = read('Dockerfile').split('\n').filter((l) => /^FROM\s/i.test(l));
    expect(froms.length).toBeGreaterThan(0);
    for (const line of froms) {
      const m = /^FROM\s+node:(\d+\.\d+\.\d+)-alpine@sha256:([0-9a-f]{64})(\s+AS\s+\S+)?\s*$/i.exec(line);
      expect({ line, pinned: m !== null }).toEqual({ line, pinned: true });
      expect(m![1]).toBe(nvmrc);
    }
  });

  it('every setup-node step reads .nvmrc or names the same major', () => {
    let steps = 0;
    for (const { file, text } of workflows) {
      for (const m of text.matchAll(/node-version(-file)?:\s*['"]?([^\s'"#]+)/g)) {
        steps++;
        if (m[1]) expect({ file, value: m[2] }).toEqual({ file, value: '.nvmrc' });
        else expect({ file, major: majorOf(m[2]) }).toEqual({ file, major: nodeMajor });
      }
    }
    expect(steps).toBeGreaterThan(0);
  });
});

describe('GitHub Actions pins', () => {
  it('every uses: is a 40-hex commit SHA with a version comment', () => {
    let uses = 0;
    for (const { file, text } of workflows) {
      for (const line of text.split('\n')) {
        // Commented-out steps are checked too: switching them on must not bring in a mutable tag.
        const m = /^\s*#?\s*-?\s*uses:\s*(\S+)(.*)$/.exec(line);
        if (!m) continue;
        uses++;
        const [, ref, rest] = m;
        if (ref.startsWith('./')) continue;
        expect({ file, ref, sha: /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(ref) }).toEqual({ file, ref, sha: true });
        expect({ file, ref, comment: /#\s*v\d+(\.\d+){0,2}\b/.test(rest) }).toEqual({ file, ref, comment: true });
      }
    }
    expect(uses).toBeGreaterThan(0);
  });
});
