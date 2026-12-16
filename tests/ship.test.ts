/**
 * What the image needs from the tree (Dockerfile; no docker run here): the CLI entry is an executable script with a
 * shebang, and docs/topics sits where the built topics module looks for it (dist/tools/briefing/ → ../../../docs/topics).
 */
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DOC_TOPICS, TOPICS_DIR } from '../src/tools/briefing/topics.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
const lines = dockerfile.split('\n').map(l => l.trim());
const runtime = lines.slice(lines.findIndex((l, i) => i > 0 && l.startsWith('FROM ')));

describe('Dockerfile and build layout', () => {
  it('the CLI entry starts with a shebang and the image makes it executable', () => {
    expect(readFileSync(path.join(ROOT, 'src/cli/index.ts'), 'utf8').split('\n')[0]).toBe('#!/usr/bin/env node');
    expect(runtime.join('\n')).toMatch(/chmod 0755 \/app\/dist\/cli\/index\.js/);
    expect(runtime.join('\n')).toMatch(/ln -s \/app\/dist\/cli\/index\.js \/usr\/local\/bin\/mailmanager/);
  });

  it('docs/topics is copied next to dist/, where the built topics module resolves it', () => {
    expect(runtime).toContain('WORKDIR /app');
    expect(runtime).toContain('COPY --from=build /app/dist ./dist');
    expect(runtime).toContain('COPY docs/topics ./docs/topics');
    // the same relative URL as src/tools/briefing/topics.ts, from the built file's place in /app
    const built = pathToFileURL('/app/dist/tools/briefing/topics.js');
    expect(fileURLToPath(new URL('../../../docs/topics/', built))).toBe('/app/docs/topics/');
    // and in the tree: the source module finds the repository's docs/topics
    expect(TOPICS_DIR).toBe(path.join(ROOT, 'docs/topics/'));
    expect(DOC_TOPICS[0]).toBe('overview');
  });
});
