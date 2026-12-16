/**
 * npm run gen:env — rewrites the generated blocks of README.md and .env.example from src/env-vars.ts (ENV_VARS)
 * and src/groups.ts (TOOL_GROUPS). Edit those two files, never the blocks.
 *
 *   npx tsx scripts/gen-env.ts           rewrite the blocks
 *   npx tsx scripts/gen-env.ts --check   exit 1 when a block differs from what would be generated
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_FILE_BEGIN, ENV_FILE_END, ENV_TABLE_BEGIN, ENV_TABLE_END, envFile, envMarkdown } from '../src/env-vars.js';
import { ENV_GEN_BEGIN, ENV_GEN_END, GEN_BEGIN, GEN_END, groupsEnvExample, groupsMarkdown } from '../src/groups.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every generated block: [file, begin marker, end marker, body]. A contract test may check the same list. */
export const BLOCKS: ReadonlyArray<readonly [string, string, string, () => string]> = [
  ['README.md', ENV_TABLE_BEGIN, ENV_TABLE_END, envMarkdown],
  ['README.md', GEN_BEGIN, GEN_END, groupsMarkdown],
  ['.env.example', ENV_FILE_BEGIN, ENV_FILE_END, envFile],
  ['.env.example', ENV_GEN_BEGIN, ENV_GEN_END, groupsEnvExample],
];

export function extractBlock(text: string, begin: string, end: string): string | null {
  const a = text.indexOf(begin);
  const b = text.indexOf(end);
  return a < 0 || b < a ? null : text.slice(a + begin.length + 1, b - 1);
}

export function replaceBlock(text: string, begin: string, end: string, body: string, file: string): string {
  const a = text.indexOf(begin);
  const b = text.indexOf(end);
  if (a < 0 || b < a) throw new Error(`${file}: generated block markers missing (${begin})`);
  return `${text.slice(0, a + begin.length)}\n${body}\n${text.slice(b)}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const check = process.argv.includes('--check');
  let stale = 0;
  const texts = new Map<string, string>();
  for (const [file, begin, end, body] of BLOCKS) {
    const p = path.join(root, file);
    const before = texts.get(file) ?? fs.readFileSync(p, 'utf8');
    const after = replaceBlock(before, begin, end, body(), file);
    if (after !== before) stale++;
    texts.set(file, after);
  }
  if (check) {
    process.stdout.write(stale ? `${stale} generated block(s) out of date: run npm run gen:env\n` : 'generated blocks up to date\n');
    process.exit(stale ? 1 : 0);
  }
  for (const [file, text] of texts) {
    fs.writeFileSync(path.join(root, file), text);
    process.stdout.write(`updated ${file}\n`);
  }
}
