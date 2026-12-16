/**
 * The per-request MCP server: createMcpServer({ principal, deps, trace }) builds a fresh McpServer with the tools
 * this caller may use (src/mcp/registry.ts). Stateless: one instance per HTTP request, for both protocol eras.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { buildInfo } from '../build-info.js';
import { ALL_TOOLS } from '../tools/index.js';
import type { Deps, Principal } from '../types.js';
import type { McpTrace } from './auth.js';
import { registerTools, type AnyTool } from './registry.js';
import { UNTRUSTED_NOTE } from './untrusted.js';

export { UNTRUSTED_NOTE } from './untrusted.js';

export const SERVER_NAME = 'mail-manager';
export const SERVER_TITLE = 'Mail Manager';

export const INSTRUCTIONS = 'Shared IMAP mailboxes through this server, as the signed-in user; every call is logged. '
  + 'Start with list_accounts, then list_folders / search_messages { account } and get_message { account, message_id } '
  + '(message_id is the opaque id from search_messages, valid inside one account). '
  + UNTRUSTED_NOTE + ' '
  + 'Moving or flagging mail needs the move tools (off unless an operator enabled them), role write, and confirm: true after asking '
  + 'the user. Errors carry `error`, `message` and `retryable`. Details: get_documentation.';

export interface CreateMcpServerOptions {
  principal: Principal;
  deps: Deps;
  trace?: McpTrace;
  /** Tool set override (tests); default ALL_TOOLS. */
  tools?: readonly AnyTool[];
}

export function createMcpServer(opts: CreateMcpServerOptions): McpServer {
  const server = new McpServer({ name: SERVER_NAME, title: SERVER_TITLE, version: buildInfo().version }, { instructions: INSTRUCTIONS });
  registerTools(server, opts.tools ?? ALL_TOOLS, { principal: opts.principal, deps: opts.deps, trace: opts.trace ?? {} });
  return server;
}
