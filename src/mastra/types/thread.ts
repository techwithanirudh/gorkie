import { z } from 'zod';

export const threadStateSchema = z.looseObject({
  // toolCallId to the Slack user whose turn asked for the approval.
  approvalRequesters: z.record(z.string(), z.string()).optional(),
  dropMessagesBefore: z.number().optional(),
  lastSeenMessage: z.string().optional(),
  respondOnThreadMessages: z.boolean().optional(),
});

export type ThreadState = z.infer<typeof threadStateSchema>;

export interface TurnFooter {
  text: string;
  traceId?: string;
}
