import { Agent } from '@mastra/core/agent';
import {
  ProviderHistoryCompat,
  TokenLimiterProcessor,
} from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { agent as config, subagent } from '../config';
import { defaultErrorProcessors } from '../lib/error-handling';
import { modelBudget } from '../lib/model-key';
import { lowQuota } from '../processors/low-quota';
import { sandbox } from '../processors/sandbox';
import { tokenUsage } from '../processors/token-usage';
import { moveToolImages } from '../processors/tool-media';
import { workingModel } from '../processors/working-model';
import { wrapUp } from '../processors/wrap-up';
import * as research from '../prompts/agents/research';
import { slackToolPrompt } from '../prompts/slack';
import { agentModel } from '../providers';
import { slackCodeMode, slackCodeModePrompt } from '../tools/code-mode/slack';
import { fetchUrlTool } from '../tools/fetch-url';
import { searchWebTool } from '../tools/search-web';
import { slackTools } from '../tools/slack';

const historyCompat = new ProviderHistoryCompat({
  additionalRules: [moveToolImages],
});

export const researchAgent = new Agent({
  id: 'research',
  name: 'Research',
  description: research.description,
  instructions: async () => [
    research.prompt,
    slackToolPrompt,
    await slackCodeModePrompt(),
  ],
  model: agentModel,
  errorProcessors: defaultErrorProcessors(),
  maxProcessorRetries: config.maxProcessorRetries,
  memory: new Memory({ storage: new InMemoryStore() }),
  tools: async () => ({
    slack: (await slackCodeMode()).tool,
    search_web: searchWebTool,
    fetch_url: fetchUrlTool,
    search_slack: slackTools.search_slack,
    read_conversation_history: slackTools.read_conversation_history,
    get_user: slackTools.get_user,
    get_channel_info: slackTools.get_channel_info,
    get_permalink: slackTools.get_permalink,
    summarize_thread: slackTools.summarize_thread,
  }),
  inputProcessors: async ({ requestContext }) => [
    wrapUp,
    lowQuota,
    new TokenLimiterProcessor({
      limit: (
        await modelBudget({
          input: config.maxTokens.input,
          output: subagent.maxOutputTokens,
          requestContext,
        })
      ).input,
      trimMode: 'contiguous',
    }),
    historyCompat,
  ],
  defaultOptions: async ({ requestContext }) => ({
    modelSettings: {
      maxOutputTokens: (
        await modelBudget({
          input: config.maxTokens.input,
          output: subagent.maxOutputTokens,
          requestContext,
        })
      ).output,
      reasoning: 'medium',
      timeout: config.modelTimeout,
    },
    maxSteps: subagent.maxSteps,
    autoResumeSuspendedTools: true,
  }),
  outputProcessors: [tokenUsage, sandbox, workingModel('research')],
});
