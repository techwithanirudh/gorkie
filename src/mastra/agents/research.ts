import { Agent } from '@mastra/core/agent';
import * as research from '../prompts/agents/research';
import { codeModeSystemPrompt } from '../tools/code-mode/slack';
import { researchTools } from '../tools/toolsets';
import { subagentOptions } from './subagent';

export const researchAgent = new Agent({
  ...subagentOptions(),
  id: 'research',
  name: 'Research',
  description: research.description,
  instructions: async () => [
    research.prompt,
    await codeModeSystemPrompt({ files: false }),
  ],
  tools: researchTools,
});
