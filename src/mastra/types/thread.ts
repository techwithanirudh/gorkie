import { z } from 'zod';

export const threadStateSchema = z.looseObject({
  dropMessagesBefore: z.number().optional(),
  lastSeenMessage: z.string().optional(),
  respondOnThreadMessages: z.boolean().optional(),
});

export type ThreadState = z.infer<typeof threadStateSchema>;

export interface TurnFooter {
  text: string;
  traceId?: string;
}
