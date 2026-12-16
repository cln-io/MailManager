/** get_documentation: the curated topics of docs/topics/*.md (the list is derived from that folder). */
import { z } from 'zod';
import { defineTool } from '../../mcp/registry.js';
import { DOC_TOPICS, topicSummary, topicText, topicTitle } from './topics.js';

export const getDocumentation = defineTool({
  name: 'get_documentation',
  title: 'Documentation',
  description: 'How these tools and the mailboxes work: identifiers (account ids, opaque message ids), searching and paging, '
    + 'rules and rule runs, moving and flagging (switches, confirm), errors and what to do about them, untrusted content. '
    + 'Arg: topic (omit for the overview and the topic list).',
  input: z.object({
    topic: z.enum(DOC_TOPICS).optional().describe('One topic; omit for the overview.'),
  }),
  group: 'briefing',
  kind: 'read',
  handler: async (_ctx, args) => {
    const topic = args.topic ?? 'overview';
    return {
      topic,
      title: topicTitle(topic),
      markdown: topicText(topic),
      topics: DOC_TOPICS.map(t => ({ topic: t, summary: topicSummary(t) })),
    };
  },
});
