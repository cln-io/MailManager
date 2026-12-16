/** Tools of the `move` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { moveMessage } from './move-message.js';
import { setMessageFlags } from './set-message-flags.js';

export const TOOLS: readonly AnyTool[] = [moveMessage, setMessageFlags];
