/** Tools of the `downloads` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { getMessageAttachment } from './get-message-attachment.js';
import { getMessageRaw } from './get-message-raw.js';

export const TOOLS: readonly AnyTool[] = [getMessageAttachment, getMessageRaw];
