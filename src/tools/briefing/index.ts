/** Tools of the `briefing` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { getDocumentation } from './get-documentation.js';

export const TOOLS: readonly AnyTool[] = [getDocumentation];
