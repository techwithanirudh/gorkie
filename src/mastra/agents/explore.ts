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
import * as explore from '../prompts/agents/explore';
import { agentModel } from '../providers';
import { fetchUrlTool } from '../tools/fetch-url';
import { searchWebTool } from '../tools/search-web';
import { workspace } from '../workspace';

const historyCompat = new ProviderHistoryCompat({
  additionalRules: [moveToolImages],
});

export const exploreAgent = new Agent({
  id: 'explore',
  name: 'Explore',
  description: explore.description,
  instructions: explore.prompt,
  model: agentModel,
  errorProcessors: defaultErrorProcessors(),
  maxProcessorRetries: config.maxProcessorRetries,
  memory: new Memory({ storage: new InMemoryStore() }),
  workspace,
  tools: {
    search_web: searchWebTool,
    fetch_url: fetchUrlTool,
  },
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
    activeTools: [
      'read_file',
      'write_file',
      'edit_file',
      'delete_file',
      'list_files',
      'grep',
      'file_stat',
      'search_web',
      'fetch_url',
    ],
    modelSettings: {
      maxOutputTokens: (
        await modelBudget({
          input: config.maxTokens.input,
          output: subagent.maxOutputTokens,
          requestContext,
        })
      ).output,
      reasoning: 'medium',
      topP: 0.95,
      timeout: config.modelTimeout,
    },
    maxSteps: subagent.maxSteps,
    autoResumeSuspendedTools: true,
  }),
  outputProcessors: [tokenUsage, sandbox, workingModel('explore')],
});
