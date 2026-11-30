import { Agent } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { modelKey as config } from '../config';
import { getModelKey, setModelKeyError } from '../db/queries/model-keys';
import { type ModelKey, type ModelLimits, modelsDevSchema } from '../types';
import { channelContext } from './context';
import { logger } from './logger';

let catalog:
  | { at: number; limits: Promise<z.infer<typeof modelsDevSchema>> }
  | undefined;

async function fetchCatalog(): Promise<z.infer<typeof modelsDevSchema>> {
  const response = await fetch(config.catalogUrl, {
    signal: AbortSignal.timeout(config.catalogTimeoutMs),
  });
  if (!response.ok) {
    throw new Error(`models.dev answered ${response.status}`);
  }
  return modelsDevSchema.parse(await response.json());
}

async function modelLimits(key: ModelKey): Promise<ModelLimits | undefined> {
  if (!catalog || Date.now() - catalog.at > config.catalogTtl) {
    catalog = { at: Date.now(), limits: fetchCatalog() };
  }
  const current = catalog;
  try {
    const limit = (await current.limits)[key.provider]?.models[key.model]
      ?.limit;
    return (
      limit && {
        input: limit.input ?? limit.context - limit.output,
        output: limit.output,
      }
    );
  } catch (error) {
    // Drop the failed fetch so the next turn tries again instead of waiting
    // out the TTL with no limits.
    if (catalog === current) {
      catalog = undefined;
    }
    logger.warn('[model-key] could not read models.dev limits', { error });
  }
}

export async function modelKeyFor(
  requestContext: RequestContext | undefined
): Promise<ModelKey | undefined> {
  const { userId } = channelContext(requestContext);
  if (!userId) {
    return;
  }
  // A database blip should cost the person their own model for one turn, not
  // the whole turn: the shared ladder still answers.
  return await getModelKey(userId).catch((error: unknown) => {
    logger.warn('[model-key] could not load the model key', { error, userId });
  });
}

export async function modelBudget({
  input,
  output,
  requestContext,
}: {
  input: number;
  output: number;
  requestContext: RequestContext;
}): Promise<ModelLimits> {
  const key = await modelKeyFor(requestContext);
  const limits = key && (await modelLimits(key));
  if (!limits) {
    return { input, output };
  }
  return {
    input: Math.min(input, limits.input),
    output: Math.min(output, limits.output),
  };
}

const responseSchema = z.object({
  modelId: z.string(),
  modelMetadata: z.object({ modelProvider: z.string() }),
});

export function servedByKey({
  key,
  response,
}: {
  key: ModelKey;
  response: unknown;
}): boolean {
  const parsed = responseSchema.safeParse(response);
  return (
    parsed.success &&
    parsed.data.modelMetadata.modelProvider === key.provider &&
    parsed.data.modelId === key.model
  );
}

export async function probeModelKey({
  key,
  userId,
}: {
  key: ModelKey;
  userId: string;
}): Promise<void> {
  const probe = new Agent({
    id: 'model-key-probe',
    name: 'Model Key Probe',
    instructions: 'Reply with one word.',
    model: {
      providerId: key.provider,
      modelId: key.model,
      apiKey: key.apiKey,
    },
  });
  let error: string | null = null;
  try {
    const result = await probe.generate('ping', {
      modelSettings: {
        maxOutputTokens: 16,
        timeout: { totalMs: config.probeTimeoutMs },
      },
    });
    if (result.error) {
      throw result.error;
    }
  } catch (failure) {
    // Provider errors sometimes echo the key back, so it never reaches the
    // Home tab or the database in the clear.
    error = (failure instanceof Error ? failure.message : String(failure))
      .replaceAll(key.apiKey, '[key]')
      .slice(0, 300);
  }
  await setModelKeyError({ error, userId });
}
