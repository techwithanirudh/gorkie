import { z } from 'zod';
import type { limits } from '../config';

export type LimitKind = keyof typeof limits;

export const stepUsageSchema = z.looseObject({
  usage: z
    .looseObject({
      cachedInputTokens: z.number().nullish(),
      inputTokens: z.number().nullish(),
      outputTokens: z.number().nullish(),
    })
    .nullish(),
});
