/**
 * `mailmanager` — a thin client of the MailManager REST API (SCOPE §15, docs/CLI.md). It has no logic of its own and
 * never opens a mailbox or the database: what it shows is what the server answers. The one exception is `doctor`
 * (src/diagnose/doctor.ts): it reads the data directory READ-ONLY, for when the server cannot answer.
 *
 * main(argv, io) is the whole program (index.ts only builds the real io); tests run it in process.
 * Exit codes: 0 ok, 1 API error, 2 usage, 3 cannot reach the server.
 */
import { parseArgs } from 'node:util';
import { CliError, createClient, EXIT, resolveBase, resolveToken, usageError, type Client } from './client.js';
import { COMMANDS } from './commands.js';
import type { CliIo, Command, Ctx, OptSpec, Values } from './context.js';
import { cut } from './output.js';

export type { CliIo } from './context.js';
export { EXIT } from './client.js';

export const CLI_VERSION = '0.1.0';

const GLOBAL_OPTS: Record<string, OptSpec> = {
  url: { type: 'string', arg: 'url', desc: 'server base URL (default MAILMANAGER_URL, else http://127.0.0.1:$PORT)' },
  token: { type: 'string', arg: 'token', desc: 'API key or access token (default MAILMANAGER_TOKEN; a value starting with / is a file)' },
  json: { type: 'boolean', desc: 'print the server\'s JSON reply instead of a table' },
  yes: { type: 'boolean', short: 'y', desc: 'do not ask before a change' },
  help: { type: 'boolean', short: 'h', desc: 'help for the command' },
};
const VALUE_GLOBALS = new Set(['--url', '--token']);

const HELP_CMD: Command = {
  name: 'help', args: ['command?'], summary: 'this text, or the full help of one command', example: 'mailmanager help messages list', local: true,
  async run() { /* handled in main */ },
};

const ALL: Command[] = [...COMMANDS, HELP_CMD];

function argUsage(c: Command): string {
  return c.args.map(a => (a.endsWith('?') ? `[${a.slice(0, -1)}]` : `<${a}>`)).join(' ');
}

function optLine(name: string, o: OptSpec): string {
  const neg = o.type === 'boolean' && ['tls-verify', 'enabled', 'allow-writes'].includes(name) ? `, --no-${name}` : '';
  const flag = `${o.short ? `-${o.short}, ` : ''}--${name}${o.type === 'string' ? ` <${o.arg ?? 'value'}>` : ''}${neg}`;
  return `  ${flag.padEnd(34)} ${o.desc}${o.multiple ? ' (repeatable)' : ''}`;
}

export function helpText(words: string[] = []): string {
  const lines: string[] = [];
  if (!words.length) {
    lines.push('mailmanager — command-line client of the MailManager REST API', '', 'usage: mailmanager <command> [arguments] [options]', '', 'commands:');
    for (const c of ALL) lines.push(`  ${`${c.name} ${argUsage(c)}`.trimEnd().padEnd(40)} ${c.summary}`);
    lines.push('', 'global options:');
    for (const [n, o] of Object.entries(GLOBAL_OPTS)) lines.push(optLine(n, o));
    lines.push('', 'exit codes: 0 ok, 1 API error, 2 usage, 3 cannot reach the server', 'NO_COLOR turns colour off. "mailmanager help <command>" shows one command in full.');
    return `${lines.join('\n')}\n`;
  }
  const prefix = words.join(' ');
  const matched = ALL.filter(c => c.name === prefix || c.name.startsWith(`${prefix} `));
  if (!matched.length) throw usageError(`unknown command "${cut(prefix, 40)}"; run "mailmanager help"`);
  for (const c of matched) {
    lines.push(`usage: mailmanager ${`${c.name} ${argUsage(c)}`.trimEnd()}${c.options ? ' [options]' : ''}`, `  ${c.summary}`);
    if (c.options) { lines.push('options:'); for (const [n, o] of Object.entries(c.options)) lines.push(optLine(n, o)); }
    lines.push(`example: ${c.example}`, '');
  }
  lines.push('global options: --url, --token, --json, --yes, --help (see "mailmanager help")');
  return `${lines.join('\n')}\n`;
}

/** Finds the command words, skipping global options; returns the command and the remaining arguments. */
function locate(argv: string[]): { cmd: Command | null; rest: string[]; words: string[] } {
  const positions: number[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a.startsWith('-')) { if (VALUE_GLOBALS.has(a)) i++; continue; }
    positions.push(i);
    if (positions.length === 2) break;
  }
  if (!positions.length) return { cmd: null, rest: argv, words: [] };
  const w1 = argv[positions[0]];
  const w2 = positions.length > 1 ? argv[positions[1]] : undefined;
  const two = w2 !== undefined ? ALL.find(c => c.name === `${w1} ${w2}`) : undefined;
  if (two) return { cmd: two, rest: argv.filter((_, i) => i !== positions[0] && i !== positions[1]), words: [w1, w2!] };
  const one = ALL.find(c => c.name === w1);
  if (one) return { cmd: one, rest: argv.filter((_, i) => i !== positions[0]), words: [w1] };
  if (ALL.some(c => c.name.startsWith(`${w1} `))) {
    throw usageError(w2 === undefined ? `"${cut(w1, 30)}" needs a subcommand; run "mailmanager help ${cut(w1, 30)}"` : `unknown subcommand "${cut(w2, 30)}"; run "mailmanager help ${cut(w1, 30)}"`);
  }
  throw usageError(`unknown command "${cut(w1, 30)}"; run "mailmanager help"`);
}

function toParseOptions(specs: Record<string, OptSpec>): Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }> {
  return Object.fromEntries(Object.entries(specs).map(([n, o]) => [n, { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) }]));
}

/** Raw secret strings to mask in every line written (before the token is resolved and after). */
function secretsFrom(argv: string[], env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--token' && argv[i + 1]) out.push(argv[i + 1]);
    if (argv[i].startsWith('--token=')) out.push(argv[i].slice(8));
  }
  if (env.MAILMANAGER_TOKEN) out.push(env.MAILMANAGER_TOKEN);
  return out.map(s => s.trim()).filter(s => s.length >= 4);
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const secrets = secretsFrom(argv, io.env);
  const mask = (s: string): string => secrets.reduce((acc, sec) => acc.split(sec).join('***'), s);
  const err = (s: string): void => { io.stderr.write(mask(`${s}\n`)); };

  try {
    const { cmd, rest, words } = locate(argv);
    const specs = { ...GLOBAL_OPTS, ...(cmd?.options ?? {}) };
    let parsed: { values: Values; positionals: string[] };
    try {
      parsed = parseArgs({ args: rest, options: toParseOptions(specs), allowPositionals: true, allowNegative: true, strict: true }) as { values: Values; positionals: string[] };
    } catch (e) {
      throw usageError(`${e instanceof Error ? e.message.replace(/\. To specify .*$/, '') : 'bad arguments'}${cmd ? `; run "mailmanager help ${cmd.name}"` : ''}`);
    }
    const v = parsed.values;

    if (!cmd) {
      io.stdout.write(helpText());
      return v.help ? EXIT.ok : EXIT.usage;
    }
    if (cmd === HELP_CMD) { io.stdout.write(helpText(parsed.positionals)); return EXIT.ok; }
    if (v.help) { io.stdout.write(helpText(words)); return EXIT.ok; }

    const required = cmd.args.filter(a => !a.endsWith('?')).length;
    if (parsed.positionals.length < required || parsed.positionals.length > cmd.args.length) {
      throw usageError(`usage: mailmanager ${cmd.name} ${argUsage(cmd)}${cmd.options ? ' [options]' : ''}`);
    }

    const base = resolveBase(typeof v.url === 'string' ? v.url : undefined, io.env);
    const token = cmd.local ? null : resolveToken(typeof v.token === 'string' ? v.token : undefined, io);
    if (token) secrets.push(token);
    const client: Client = createClient(base, token, io, CLI_VERSION);
    const columns = io.stdout.columns ?? (/^\d+$/.test(io.env.COLUMNS ?? '') ? Number(io.env.COLUMNS) : 120);
    const color = io.stdout.isTTY && !(io.env.NO_COLOR ?? '') && io.env.TERM !== 'dumb';

    const ctx: Ctx = {
      io,
      client,
      json: v.json === true,
      yes: v.yes === true,
      color,
      width: Math.max(40, Math.min(columns, 400)),
      print: (line = '') => { io.stdout.write(mask(`${line}\n`)); },
      printLines: lines => { for (const l of lines) io.stdout.write(mask(`${l}\n`)); },
      printJson: x => { io.stdout.write(mask(`${JSON.stringify(x, null, 2)}\n`)); },
      async confirm(question) {
        if (v.yes === true) return true;
        if (!io.stdinIsTTY) throw usageError('this changes something: pass --yes (not asking, stdin is not a terminal)');
        const answer = await io.prompt(mask(`${question} [y/N] `));
        return /^y(es)?$/i.test(answer.trim());
      },
    };
    const code = await cmd.run(ctx, parsed.positionals, v);
    return typeof code === 'number' ? code : EXIT.ok;
  } catch (e) {
    if (e instanceof CliError) {
      err(`error: ${e.message}`);
      if (e.hint) err(`hint: ${e.hint}`);
      return e.exit;
    }
    err(`error: internal — ${e instanceof Error ? e.name : 'unexpected failure'}`);
    return EXIT.api;
  }
}
