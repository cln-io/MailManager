/** Tools of the `mail` group (one line per tool, alphabetical by export name). */
import type { AnyTool } from '../../mcp/registry.js';
import { getMessage } from './get-message.js';
import { listAccounts } from './list-accounts.js';
import { listFolders } from './list-folders.js';
import { searchMessages } from './search-messages.js';

export const TOOLS: readonly AnyTool[] = [listAccounts, listFolders, searchMessages, getMessage];
