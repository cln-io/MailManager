/** Tools of the `decrypt` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { getMessageDecrypted } from './get-message-decrypted.js';

export const TOOLS: readonly AnyTool[] = [getMessageDecrypted];
