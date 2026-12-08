import { Agent } from '@mastra/core/agent';
import * as explore from '../prompts/agents/explore';
import { exploreTools } from '../tools/toolsets';
import { toolNames, workspace } from '../workspace';
import { subagentOptions } from './subagent';

const base = subagentOptions();

export const exploreAgent = new Agent({
  ...base,
  id: 'explore',
  name: 'Explore',
  description: explore.description,
  instructions: explore.prompt,
  workspace,
  tools: exploreTools,
  defaultOptions: {
    ...base.defaultOptions,
    activeTools: [
      toolNames.readFile,
      toolNames.listFiles,
      toolNames.grep,
      toolNames.fileStat,
      ...Object.keys(exploreTools),
    ],
    modelSettings: { ...base.defaultOptions.modelSettings, topP: 0.95 },
  },
});
