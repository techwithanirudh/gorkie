import type { ProcessOutputResultArgs } from '@mastra/core/processors';
import { z } from 'zod';
import { modelKeyFor, servedByKey } from '../lib/model-key';
import { rememberModel } from '../lib/working-model';

const responseSchema = z.object({
  modelMetadata: z.object({ modelProvider: z.string() }).optional(),
});

function providerOf(response: unknown): string | undefined {
  return responseSchema.safeParse(response).data?.modelMetadata?.modelProvider;
}

export function workingModel(agentKey: string) {
  return {
    id: `working-model-${agentKey}`,
    name: 'Working Model',
    description:
      'Remembers the model that just answered so the next run tries it first.',
    async processOutputResult(args: ProcessOutputResultArgs) {
      if (args.result.finishReason === 'error') {
        return args.messages;
      }
      const response = args.result.steps.at(-1)?.response;
      const modelId = response?.modelId;
      // The shared ladder is reordered by this, and a person's own model is
      // not on it.
      const key = await modelKeyFor(args.requestContext);
      if (key && servedByKey({ key, response })) {
        return args.messages;
      }
      if (modelId) {
        await rememberModel({
          modelId,
          modelProvider: providerOf(response),
        });
      }
      return args.messages;
    },
  };
}
