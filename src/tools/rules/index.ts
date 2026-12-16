/** Tools of the `rules` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { listRuleRuns } from './list-rule-runs.js';
import { listRules } from './list-rules.js';

export const TOOLS: readonly AnyTool[] = [listRules, listRuleRuns];
