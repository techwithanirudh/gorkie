import { z } from 'zod';

export const threadStateSchema = z.looseObject({
  // Slack user to tool name, or '*' for everything, to when that grant ends
  // (ms epoch). The thread state row has no TTL of its own.
  approvalGrants: z
    .record(z.string(), z.record(z.string(), z.number()))
    .optional(),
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
