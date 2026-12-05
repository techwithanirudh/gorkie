import { z } from 'zod';

export function functionSchema<T>() {
  return z.custom<T>((value) => typeof value === 'function');
}

export type MastraStopCondition = (options: {
  steps: Array<{
    finishReason?: string;
    toolCalls?: Array<{ toolCallId?: string }>;
    toolResults?: Array<{
      input?: unknown;
      output?: unknown;
      toolCallId?: string;
      toolName?: string;
    }>;
  }>;
}) => boolean;

export interface MediaPart {
  data: string;
  mediaType: string;
  type: 'media';
}

// Mastra reports a thrown tool or rejected input as a normal result, so the turn
// has to keep going for the model to see the failure and fix it.
export const failedOutput = z.union([
  z.looseObject({ type: z.enum(['error-text', 'error-json']) }),
  z.looseObject({
    type: z.literal('json'),
    value: z.looseObject({ error: z.literal(true) }),
  }),
]);

export const viewedImage = z.object({
  path: z.string(),
  mediaType: z.string(),
});
