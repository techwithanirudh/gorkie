import type { ModelWithRetries } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { env } from '@/env';
import { channelContext } from './lib/context';
import { sharedTokensSpent } from './lib/limits';
import { modelKeyFor } from './lib/model-key';
import { recallModel, slugOf } from './lib/working-model';

const hackclub = createOpenRouter({
  apiKey: env.HACKCLUB_API_KEY,
  baseURL: 'https://ai.hackclub.com/proxy/v1',
});

function modelSlug(entry: ModelWithRetries): string | undefined {
  const { model } = entry;
  if (typeof model === 'string') {
    return slugOf(model);
  }
  if (
    typeof model === 'object' &&
    model !== null &&
    'modelId' in model &&
    typeof model.modelId === 'string'
  ) {
    return slugOf(model.modelId);
  }
}

async function preferLastWorking(
  models: ModelWithRetries[]
): Promise<ModelWithRetries[]> {
  const lastGoodSlug = await recallModel();
  if (!lastGoodSlug) {
    return models;
  }
  const matches: ModelWithRetries[] = [];
  const rest: ModelWithRetries[] = [];
  for (const entry of models) {
    const slug = modelSlug(entry);
    const same =
      slug === lastGoodSlug ||
      slug?.endsWith(`/${lastGoodSlug}`) ||
      lastGoodSlug.endsWith(`/${slug}`);
    (slug && same ? matches : rest).push(entry);
  }
  return matches.length ? [...matches, ...rest] : models;
}

const agentModels: ModelWithRetries[] = [
  { model: 'vercel/vmc/gorkie', maxRetries: 3 },
  { model: hackclub('deepseek/deepseek-v4.1-flash'), maxRetries: 3 },
];

export async function agentModel({
  requestContext,
}: {
  requestContext: RequestContext;
}): Promise<ModelWithRetries[]> {
  const key = await modelKeyFor(requestContext);
  if (!key) {
    return preferLastWorking(agentModels);
  }
  const own: ModelWithRetries = {
    model: {
      providerId: key.provider,
      modelId: key.model,
      apiKey: key.apiKey,
    },
    maxRetries: 1,
  };
  // The person's key is what lets them past the shared limit, so once that
  // limit is spent the shared ladder stops being a fallback for them.
  const { userId } = channelContext(requestContext);
  if (userId && (await sharedTokensSpent(userId))) {
    return [own];
  }
  return [own, ...(await preferLastWorking(agentModels))];
}

export const gate = hackclub('google/gemini-3.5-flash-lite');

export const summarizer: ModelWithRetries[] = [
  { model: 'vercel/vmc/gorkie', maxRetries: 3 },
  { model: hackclub('google/gemini-3.5-flash-lite'), maxRetries: 3 },
];

export const images = {
  model: hackclub('google/gemini-3.1-flash-image', {
    extraBody: { modalities: ['image', 'text'] },
  }),
};
