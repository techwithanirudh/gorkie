import type { ModelWithRetries } from '@mastra/core/agent';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createGateway } from 'ai';
import { env } from '@/env';

const hackclub = createOpenRouter({
  apiKey: env.HACKCLUB_API_KEY,
  baseURL: 'https://ai.hackclub.com/proxy/v1',
});

export const agentModel: ModelWithRetries[] = [
  { model: 'vercel/vmc/gorkie', maxRetries: 3 },
  { model: hackclub('deepseek/deepseek-v4.1-flash'), maxRetries: 3 },
];

// The Hack Club proxy has run out of credits before, and a failed relevance
// check leaves gorkie quiet in every followed thread.
export const gate = [
  createGateway({ apiKey: env.AI_GATEWAY_API_KEY })('vmc/gorkie'),
  hackclub('google/gemini-3.5-flash-lite'),
];

export const summarizer: ModelWithRetries[] = [
  { model: 'vercel/vmc/gorkie', maxRetries: 3 },
  { model: hackclub('google/gemini-3.5-flash-lite'), maxRetries: 3 },
];

export const images = {
  model: hackclub('google/gemini-3.1-flash-image', {
    extraBody: { modalities: ['image', 'text'] },
  }),
};
