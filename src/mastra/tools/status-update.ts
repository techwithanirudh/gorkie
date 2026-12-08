import { createTool } from '@mastra/core/tools';
import { display } from '../lib/tool';
import { statusUpdateInputSchema } from '../types/tools/status-update';

export const statusUpdateTool = createTool({
  id: 'status_update',
  description:
    'Name the current work phase in Slack. Tool activity groups underneath it automatically. Every turn that does work starts with this call, so name what you are about to do. Use it again only when work moves to a new phase, in the same response as the first tool of that phase. Reuse a phase while doing several related calls. Put the final answer, a question or a blocker in your text. This tool accepts only status; descriptions belong to work tools.',
  inputSchema: statusUpdateInputSchema,
  transform: display(null),
  execute: () => Promise.resolve({ ok: true }),
});
