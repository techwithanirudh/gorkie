import { z } from 'zod';

export const feedbackMetadataSchema = z.object({
  messageId: z.string().optional(),
  threadId: z.string(),
  traceId: z.string().optional(),
});
