/** Tools of the `local` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { getStatus } from './get-status.js';
import { listAuditLog } from './list-audit-log.js';

export const TOOLS: readonly AnyTool[] = [getStatus, listAuditLog];
