import { getProviderConfig, parseModelString } from '@mastra/core/llm';
import { z } from 'zod';

export interface ModelKey {
  apiKey: string;
  model: string;
  provider: string;
}

export const modelKeyInputSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .max(200)
      .transform((value, ctx) => {
        const { provider, modelId } = parseModelString(value);
        if (!provider) {
          ctx.addIssue({
            code: 'custom',
            message: 'Use provider/model, like anthropic/claude-sonnet-4-6.',
          });
          return z.NEVER;
        }
        const config = getProviderConfig(provider);
        if (!config) {
          ctx.addIssue({
            code: 'custom',
            message: `${provider} is not a provider on models.dev.`,
          });
          return z.NEVER;
        }
        if (!config.models.includes(modelId)) {
          ctx.addIssue({
            code: 'custom',
            message: `${provider} has no model called ${modelId}.`,
          });
          return z.NEVER;
        }
        return { provider, model: modelId };
      }),
    apiKey: z.string().trim().min(1).max(2000),
  })
  .transform(({ apiKey, model }) => ({ apiKey, ...model }));

export interface ModelLimits {
  input: number;
  output: number;
}

export const modelsDevSchema = z.record(
  z.string(),
  z.looseObject({
    models: z.record(
      z.string(),
      z.looseObject({
        limit: z
          .object({
            context: z.number().positive(),
            input: z.number().positive().optional(),
            output: z.number().positive(),
          })
          .optional(),
      })
    ),
  })
);
