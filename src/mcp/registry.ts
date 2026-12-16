/**
 * The tool registry: the ONE place that turns tool definitions into McpServer tools.
 *
 * Per server (= per request, per caller): a tool is registered only when the caller may use its GROUP
 * (callerMay: the group's MAILMANAGER_MCP_ENABLE_<GROUP> switch, plus its scope / user group when configured;
 * src/groups.ts). A tool that is not registered is absent from tools/list.
 *
 * Per call it: refuses a `manage` call from a principal below role write (`forbidden`) and without
 * `confirm: true` (`confirmation_required`; the registry adds the `confirm` argument itself), clamps `limit`,
 * validates the arguments (invalid_argument naming paths, never values), bounds the wall-clock time with an
 * AbortSignal handed to MailService through CallOptions { signal, via: 'mcp' }, maps every failure to the closed
 * error vocabulary (errors.ts; a MailError maps 1:1), keeps the reply within the byte budget (reply.ts fitBudget,
 * last resort), writes one `audit` log line for EVERY call (arguments only as a digest) and fills the request
 * trace for the access line. Audit ROWS of writes and downloads are written by MailService itself.
 */
import type { CallToolResult, McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GROUP_NAMES, isToolGroup, TOOL_GROUPS, type GroupSpec, type ToolGroup } from '../groups.js';
import { argsDigest, callerLogId, log, safe, type Logger } from '../log.js';
import { isMailError, ROLE_RANK, type CallOptions, type Config, type Deps, type Principal, type ToolKind } from '../types.js';
import { callerMay, type McpTrace } from './auth.js';
import { errorBody, isToolError, toToolError, ToolError } from './errors.js';
import { bytesOf, fitBudget } from './reply.js';

export type { ToolKind } from '../types.js';
export type { ToolGroup } from '../groups.js';

/** Allowed leading verbs of tool names. */
export const TOOL_VERBS = ['get', 'list', 'search', 'move', 'set'] as const;
const NAME_RE = new RegExp(`^(${TOOL_VERBS.join('|')})_[a-z0-9]+(?:_[a-z0-9]+)*$`);

export interface ToolContext {
  deps: Deps;
  config: Config;
  principal: Principal;
  /** Pass to every MailService call: carries this call's abort signal and via 'mcp'. */
  call: CallOptions;
  /** Aborted when the call runs past its time limit (or the call ended). */
  signal: AbortSignal;
  /** Epoch ms at which the call is aborted. */
  deadline: number;
  /** `tool` channel, tagged with the tool name. Fixed messages + ids/counts only; never arguments or mail text. */
  log: Logger;
  /** Byte budget of the JSON reply (MAILMANAGER_MCP_REPLY_BUDGET_BYTES). */
  budgetBytes: number;
}

export interface LimitSpec { min: number; max: number; default: number }

export interface ToolDefinition<I extends z.ZodObject = z.ZodObject> {
  /** snake_case, starting with one of TOOL_VERBS. */
  name: string;
  title: string;
  /** What the model reads to pick and call the tool. */
  description: string;
  /** zod object of the arguments. Never declare `confirm` (the registry adds it to manage tools). */
  input: I;
  group: ToolGroup;
  /** Must equal the group's kind (validateTools). */
  kind: ToolKind;
  /** Calling twice with the same arguments has no further effect (default: true for read tools). */
  idempotent?: boolean;
  /** Clamp of the `limit` argument (when the tool has one). */
  limit?: LimitSpec;
  /** Own time limit (default MAILMANAGER_MCP_TOOL_TIMEOUT_MS). */
  timeoutMs?: number;
  handler: (ctx: ToolContext, args: z.infer<I>) => Promise<Record<string, unknown>>;
}

export function defineTool<I extends z.ZodObject>(def: ToolDefinition<I>): ToolDefinition<I> {
  return def;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any>;

export function clampLimit(value: unknown, l: LimitSpec): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : l.default;
  return Math.min(l.max, Math.max(l.min, n));
}

export const CONFIRM_DESCRIPTION = 'Must be true. Ask the user first: this call changes the mailbox.';

/** Structural checks of a tool list (startup and the contract test). Throws on the first problem. */
export function validateTools(tools: readonly AnyTool[]): void {
  const seen = new Set<string>();
  for (const t of tools) {
    if (!NAME_RE.test(t.name)) throw new Error(`tool name "${t.name}" must be snake_case starting with one of ${TOOL_VERBS.join(', ')}`);
    if (seen.has(t.name)) throw new Error(`tool name "${t.name}" is registered twice`);
    seen.add(t.name);
    if (typeof t.group !== 'string' || !isToolGroup(t.group)) throw new Error(`tool ${t.name} names group "${String(t.group)}", which is not in TOOL_GROUPS (${GROUP_NAMES.join(', ')})`);
    const spec: GroupSpec = TOOL_GROUPS[t.group];
    if (t.kind !== spec.kind) throw new Error(`tool ${t.name} is kind ${t.kind} but group ${t.group} is kind ${spec.kind}`);
    if (!(t.input instanceof z.ZodObject)) throw new Error(`tool ${t.name}: input must be a zod object`);
    const shape = t.input.shape as Record<string, unknown>;
    if ('confirm' in shape) throw new Error(`tool ${t.name} declares "confirm": the registry adds it to manage tools`);
    if (t.limit && !('limit' in shape)) throw new Error(`tool ${t.name} has a limit clamp but no limit argument`);
    if (!t.title || !t.description) throw new Error(`tool ${t.name} needs a title and a description`);
  }
}

function textResult(payload: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) };
}

/** The tools this principal gets (after the enable / scope / user-group gates). */
export function toolsFor(principal: Principal, tools: readonly AnyTool[], config: Config): AnyTool[] {
  return tools.filter(t => callerMay(t.group, principal, config.mcp));
}

/**
 * The schema handed to the SDK: the tool's real JSON Schema for tools/list, but a validator that accepts anything,
 * so a schema violation reaches the registry and is answered in the contract's error shape (invalid_argument)
 * instead of the SDK's plain-text "Input validation error".
 */
function listedSchema(input: z.ZodType): StandardSchemaWithJSON<Record<string, unknown>, Record<string, unknown>> {
  const std = (input as unknown as { '~standard': { jsonSchema: unknown } })['~standard'];
  return { '~standard': { version: 1, vendor: 'mail-manager', validate: (value: unknown) => ({ value }), jsonSchema: std.jsonSchema } } as unknown as StandardSchemaWithJSON<Record<string, unknown>, Record<string, unknown>>;
}

/** A schema violation as one short sentence: field paths and zod's messages (which name types, never values). */
export function describeIssues(error: z.ZodError): string {
  return error.issues.slice(0, 5).map(i => `${i.path.length ? i.path.join('.') : 'arguments'}: ${i.message}`).join('; ').slice(0, 500);
}

export interface RegisterBase {
  principal: Principal;
  deps: Deps;
  trace: McpTrace;
}

export function registerTools(server: McpServer, tools: readonly AnyTool[], base: RegisterBase): void {
  const { principal, deps, trace } = base;
  const cfg = deps.config;

  for (const def of toolsFor(principal, tools, cfg)) {
    const input = def.kind === 'read' ? def.input : (def.input as z.ZodObject).extend({ confirm: z.boolean().optional().describe(CONFIRM_DESCRIPTION) });
    server.registerTool(def.name, {
      title: def.title,
      description: def.description,
      inputSchema: listedSchema(input),
      annotations: {
        readOnlyHint: def.kind === 'read',
        destructiveHint: false,
        idempotentHint: def.idempotent ?? def.kind === 'read',
        openWorldHint: false,
      },
    }, async (rawArgs: unknown): Promise<CallToolResult> => {
      const started = Date.now();
      trace.tool = def.name;
      const args = { ...((rawArgs ?? {}) as Record<string, unknown>) };
      const digest = argsDigest(args);
      const auditLine = (outcome: 'ok' | 'error' | 'refused', code?: string): void => {
        log.audit.info('tool call', {
          tool: def.name, kind: def.kind, group: def.group, caller: callerLogId(principal), actor_kind: principal.kind,
          role: principal.role, args_digest: digest, outcome, ...(code ? { code } : {}), ms: Date.now() - started,
        });
      };
      const fail = (e: ToolError, outcome: 'error' | 'refused'): CallToolResult => {
        trace.outcome = outcome;
        trace.code = e.code;
        auditLine(outcome, e.code);
        return textResult(errorBody(e), true);
      };

      if (def.kind !== 'read') {
        // Re-checked per call: the tool list of this server was built for this caller; belt and braces
        if (!callerMay(def.group, principal, cfg.mcp)) return fail(new ToolError('forbidden', `${def.name} is not available to you`), 'refused');
        if (ROLE_RANK[principal.role] < ROLE_RANK.write) {
          return fail(new ToolError('forbidden', `${def.name} needs role write; your role is ${principal.role}`), 'refused');
        }
        if (args.confirm !== true) {
          return fail(new ToolError('confirmation_required', `${def.name} changes the mailbox: confirm with the user, then call again with confirm: true`), 'refused');
        }
        delete args.confirm;
      }
      if (def.limit) args.limit = clampLimit(args.limit, def.limit);
      const parsed = def.input.safeParse(args);
      if (!parsed.success) return fail(new ToolError('invalid_argument', describeIssues(parsed.error)), 'refused');

      const timeoutMs = Math.min(def.timeoutMs ?? cfg.mcp.toolTimeoutMs, 600_000);
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ctx: ToolContext = {
        deps,
        config: cfg,
        principal,
        call: { signal: ac.signal, via: 'mcp' },
        signal: ac.signal,
        deadline: started + timeoutMs,
        log: log.tool.child({ tool: def.name }),
        budgetBytes: cfg.mcp.replyBudgetBytes,
      };
      try {
        const result = await Promise.race([
          def.handler(ctx, parsed.data as Record<string, unknown>),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              ac.abort();
              reject(new ToolError('timeout', `no answer within ${timeoutMs} ms; retry`, true));
            }, timeoutMs);
          }),
        ]);
        if (bytesOf(result) > cfg.mcp.replyBudgetBytes) {
          fitBudget(result, cfg.mcp.replyBudgetBytes, k => `call ${def.name} again asking for less of "${k}" (a smaller limit or the next page)`);
        }
        trace.outcome = 'ok';
        auditLine('ok');
        return textResult(result);
      } catch (caught) {
        const e = toToolError(caught);
        const fields: Record<string, unknown> = { code: e.code, caller: callerLogId(principal), ms: Date.now() - started };
        if (!isToolError(caught) && !isMailError(caught)) {
          fields.error = caught instanceof Error ? caught.name : typeof caught;
          log.tool.error(`tool ${def.name} failed: unexpected error`, { ...fields, stack: caught instanceof Error ? safe(caught.stack ?? '', 2000) : null });
        } else if (e.retryable || e.status >= 500) {
          // MailError / ToolError messages are fixed text of this project: safe to log
          log.tool.warn(`tool ${def.name} failed: ${safe(e.message, 300)}`, fields);
        } else {
          log.tool.info(`tool ${def.name} failed`, fields);
        }
        return fail(e, 'error');
      } finally {
        if (timer) clearTimeout(timer);
        ac.abort();
      }
    });
  }
}
