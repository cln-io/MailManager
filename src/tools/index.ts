/**
 * Every tool of the server, in the order tools/list shows them: one import per GROUP folder (src/tools/<group>/,
 * one folder per entry of src/groups.ts; tests/mcp/contract.test.ts holds the two equal). A group adds a tool in
 * its own `src/tools/<group>/index.ts`.
 */
import type { AnyTool } from '../mcp/registry.js';
import type { ToolGroup } from '../groups.js';
import { TOOLS as briefing } from './briefing/index.js';
import { TOOLS as decrypt } from './decrypt/index.js';
import { TOOLS as downloads } from './downloads/index.js';
import { TOOLS as local } from './local/index.js';
import { TOOLS as mail } from './mail/index.js';
import { TOOLS as move } from './move/index.js';
import { TOOLS as rules } from './rules/index.js';

export const TOOL_FOLDERS: Record<ToolGroup, readonly AnyTool[]> = { mail, rules, local, briefing, move, downloads, decrypt };

export const ALL_TOOLS: readonly AnyTool[] = Object.values(TOOL_FOLDERS).flat();
