import { Agent } from '@mastra/core/agent';
import * as research from '../prompts/agents/research';
import { codeMode, codeModeSystemPrompt } from '../tools/code-mode/slack';
import { fetchUrlTool } from '../tools/fetch-url';
import { searchWebTool } from '../tools/search-web';
import { slackTools } from '../tools/slack';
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
  tools: async () => ({
    slack: (await codeMode({ files: false })).tool,
    search_web: searchWebTool,
    fetch_url: fetchUrlTool,
    search_slack: slackTools.search_slack,
    read_conversation_history: slackTools.read_conversation_history,
    call_slack_api: slackTools.call_slack_api,
    get_user: slackTools.get_user,
    get_channel_info: slackTools.get_channel_info,
    get_permalink: slackTools.get_permalink,
    summarize_thread: slackTools.summarize_thread,
  }),
});
