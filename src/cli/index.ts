#!/usr/bin/env node
/**
 * The `mailmanager` bin (docs/CLI.md): `mailmanager …`, `npm run cli -- …`, `docker exec <container> mailmanager …`.
 * Builds the real io (stdout / stderr / stdin, node:fs, node:readline) and runs main(); see main.ts.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { main, type CliIo } from './main.js';

const ac = new AbortController();
process.on('SIGINT', () => ac.abort());
process.on('SIGTERM', () => ac.abort());

const io: CliIo = {
  env: process.env,
  stdout: {
    write: chunk => { process.stdout.write(chunk); },
    isTTY: !!process.stdout.isTTY,
    columns: process.stdout.isTTY ? process.stdout.columns : undefined,
  },
  stderr: { write: chunk => { process.stderr.write(chunk); } },
  stdinIsTTY: !!process.stdin.isTTY,
  async readStdin() {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  },
  prompt(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer); }));
  },
  readFile: path => fs.readFileSync(path, 'utf8'),
  writeFile: (path, bytes) => { fs.writeFileSync(path, bytes, { mode: 0o600 }); },
  sleep: (ms, signal) => new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  }),
  signal: ac.signal,
};

process.exitCode = await main(process.argv.slice(2), io);
