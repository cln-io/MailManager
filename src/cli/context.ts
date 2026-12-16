/** The io seam and the per-run context every command gets (tests pass their own io). */
import type { Client } from './client.js';

export interface CliIo {
  env: Record<string, string | undefined>;
  stdout: { write(chunk: string | Uint8Array): void; isTTY: boolean; columns?: number };
  stderr: { write(chunk: string): void };
  stdinIsTTY: boolean;
  readStdin(): Promise<string>;
  /** Ask one question on the terminal; resolves with the answer line. */
  prompt(question: string): Promise<string>;
  readFile(path: string): string;
  writeFile(path: string, bytes: Uint8Array): void;
  /** Resolves after `ms`, or early when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
}

export interface Ctx {
  io: CliIo;
  client: Client;
  json: boolean;
  yes: boolean;
  color: boolean;
  width: number;
  /** Writes one line to stdout (token masked). */
  print(line?: string): void;
  printLines(lines: string[]): void;
  /** --json output of a reply. */
  printJson(v: unknown): void;
  /** Asks before a change; throws a usage error when it cannot ask (not a terminal) and --yes is missing. */
  confirm(question: string): Promise<boolean>;
}

export type OptSpec = { type: 'string' | 'boolean'; short?: string; multiple?: boolean; desc: string; arg?: string };

export type Values = Record<string, string | boolean | string[] | undefined>;

export interface Command {
  /** One or two words: `status`, `accounts list`. */
  name: string;
  /** Positional names; a trailing `?` marks an optional one. */
  args: string[];
  summary: string;
  example: string;
  options?: Record<string, OptSpec>;
  /** true: no request, no token needed (help). */
  local?: boolean;
  run(ctx: Ctx, pos: string[], v: Values): Promise<number | void>;
}
