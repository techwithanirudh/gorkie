import { Agent } from '@mastra/core/agent';
import * as explore from '../prompts/agents/explore';
import { fetchUrlTool } from '../tools/fetch-url';
import { searchWebTool } from '../tools/search-web';
import { workspace } from '../workspace';
import { subagentOptions } from './subagent';

const base = subagentOptions();

export const exploreAgent = new Agent({
  ...base,
  id: 'explore',
  name: 'Explore',
  description: explore.description,
  instructions: explore.prompt,
  workspace,
  tools: {
    search_web: searchWebTool,
    fetch_url: fetchUrlTool,
  },
  defaultOptions: {
    ...base.defaultOptions,
    activeTools: [
      'read_file',
      'list_files',
      'grep',
      'file_stat',
      'search_web',
      'fetch_url',
    ],
    modelSettings: { ...base.defaultOptions.modelSettings, topP: 0.95 },
  },
});
