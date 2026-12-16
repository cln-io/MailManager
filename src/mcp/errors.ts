/**
 * Tool errors: the closed vocabulary and the ONE mapping from failures to it.
 *
 * A tool error is an `isError: true` result (HTTP 200) whose text is
 *   { error: <code>, message: <fixed sentence>, retryable: boolean }
 * The codes are the project's ERROR_STATUS codes (src/types.ts; a MailError maps 1:1) plus the MCP-only
 * `confirmation_required`. A tool throws `MailError` (or lets one from MailService escape) or `ToolError`.
 */
import { ERROR_STATUS, isMailError, type ErrorCode } from '../types.js';

export const MCP_ONLY_CODES = {
  confirmation_required: 'a tool that changes the mailbox was called without confirm: true; ask the user, then call again with confirm: true',
} as const;

export type ToolErrorCode = ErrorCode | keyof typeof MCP_ONLY_CODES;

/** Every code a tool error may carry. */
export const TOOL_ERROR_CODES: readonly ToolErrorCode[] = [...Object.keys(ERROR_STATUS) as ErrorCode[], ...Object.keys(MCP_ONLY_CODES) as Array<keyof typeof MCP_ONLY_CODES>];

const RETRYABLE: ReadonlySet<ToolErrorCode> = new Set<ToolErrorCode>(['rate_limited', 'mailbox_unavailable', 'timeout']);

export function isToolErrorCode(code: string): code is ToolErrorCode {
  return (TOOL_ERROR_CODES as readonly string[]).includes(code);
}

export class ToolError extends Error {
  readonly retryable: boolean;
  /** The HTTP-like status of the code (ERROR_STATUS; 400 for confirmation_required). Never sent; for logging. */
  readonly status: number;
  /** `message` is fixed text of this project; for `invalid_argument` it may name argument paths (never values). */
  constructor(readonly code: ToolErrorCode, message: string, retryable?: boolean) {
    super(message);
    this.name = 'ToolError';
    this.retryable = retryable ?? RETRYABLE.has(code);
    this.status = code in ERROR_STATUS ? ERROR_STATUS[code as ErrorCode] : 400;
  }
}

export function isToolError(e: unknown): e is ToolError {
  return e instanceof ToolError;
}

export interface ToolErrorBody {
  error: ToolErrorCode;
  message: string;
  retryable: boolean;
}

/** Any thrown value → the reply body. Unknown errors become `internal` with a fixed message. */
export function toToolError(e: unknown): ToolError {
  if (isToolError(e)) return isToolErrorCode(e.code) ? e : new ToolError('internal', 'internal error in this server (logged)', false);
  if (isMailError(e)) return new ToolError(isToolErrorCode(e.code) ? e.code : 'internal', e.message, e.retryable);
  return new ToolError('internal', 'internal error in this server (logged)', false);
}

export function errorBody(e: ToolError): ToolErrorBody {
  return { error: e.code, message: e.message, retryable: e.retryable };
}
