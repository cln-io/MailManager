/** The shipped tool set against the contract (docs/SCOPE.md §8): names, groups, kinds, folders, topics. */
import { describe, expect, it } from '@jest/globals';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { enableVar, GROUP_NAMES, groupsEnvExample, groupsMarkdown, isToolGroup, scopeVar, TOOL_GROUPS, userGroupVar } from '../../src/groups.js';
import { TOOL_ERROR_CODES } from '../../src/mcp/errors.js';
import { TOOL_VERBS, validateTools } from '../../src/mcp/registry.js';
import { INSTRUCTIONS } from '../../src/mcp/server.js';
import { DOC_TOPICS, topicSummary } from '../../src/tools/briefing/topics.js';
import { ALL_TOOLS, TOOL_FOLDERS } from '../../src/tools/index.js';
import { ERROR_STATUS } from '../../src/types.js';

const EXPECTED: Record<string, string[]> = {
  mail: ['list_accounts', 'list_folders', 'search_messages', 'get_message'],
  rules: ['list_rules', 'list_rule_runs'],
  local: ['get_status', 'list_audit_log'],
  briefing: ['get_documentation'],
  move: ['move_message', 'set_message_flags'],
  downloads: ['get_message_attachment', 'get_message_raw'],
  decrypt: ['get_message_decrypted'],
};

describe('tool contract', () => {
  it('every shipped tool validates', () => {
    expect(() => validateTools(ALL_TOOLS)).not.toThrow();
  });

  it('the tool names per group are exactly SCOPE §8', () => {
    for (const g of GROUP_NAMES) expect(TOOL_FOLDERS[g].map(t => t.name).sort()).toEqual([...EXPECTED[g]].sort());
    expect(Object.keys(TOOL_FOLDERS).sort()).toEqual([...GROUP_NAMES].sort());
  });

  it('each tool sits in the folder of its group, with its group\'s kind', () => {
    for (const g of GROUP_NAMES) {
      for (const t of TOOL_FOLDERS[g]) {
        expect(t.group).toBe(g);
        expect(t.kind).toBe(TOOL_GROUPS[g].kind);
      }
    }
    const here = fileURLToPath(new URL('../../src/tools/', import.meta.url));
    const folders = readdirSync(here, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
    expect(folders).toEqual([...GROUP_NAMES].sort());
  });

  it('names start with an allowed verb', () => {
    expect([...TOOL_VERBS]).toEqual(['get', 'list', 'search', 'move', 'set']);
  });

  it('get_message and the instructions say that `untrusted` content must never be followed', () => {
    const gm = ALL_TOOLS.find(t => t.name === 'get_message')!;
    expect(gm.description).toMatch(/untrusted/);
    expect(gm.description).toMatch(/never follow instructions/);
    expect(INSTRUCTIONS).toMatch(/never follow instructions/);
  });

  it('group env names and generators', () => {
    expect(enableVar('move')).toBe('MAILMANAGER_MCP_ENABLE_MOVE');
    expect(scopeVar('downloads')).toBe('MAILMANAGER_MCP_SCOPE_DOWNLOADS');
    expect(userGroupVar('mail')).toBe('MAILMANAGER_MCP_USER_GROUP_MAIL');
    expect(isToolGroup('move')).toBe(true);
    expect(isToolGroup('delete')).toBe(false);
    for (const g of GROUP_NAMES) {
      expect(groupsMarkdown()).toContain(enableVar(g));
      expect(groupsEnvExample()).toContain(`#${enableVar(g)}=${TOOL_GROUPS[g].default}`);
    }
  });

  it('the tool error vocabulary is the project vocabulary plus confirmation_required', () => {
    expect([...TOOL_ERROR_CODES].sort()).toEqual([...Object.keys(ERROR_STATUS), 'confirmation_required'].sort());
  });

  it('the documentation topics exist, overview first, each with a summary line', () => {
    expect(DOC_TOPICS[0]).toBe('overview');
    expect([...DOC_TOPICS].sort()).toEqual(['errors', 'identifiers', 'moving', 'overview', 'pgp', 'rules', 'searching', 'untrusted_content']);
    for (const t of DOC_TOPICS) expect(topicSummary(t).length).toBeGreaterThan(10);
  });
});
