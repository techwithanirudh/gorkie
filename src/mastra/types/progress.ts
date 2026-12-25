import type { ToolPayloadTransformFunction } from '@mastra/core/tools';
import type { PlanModelTask } from 'chat';
import { z } from 'zod';
import { functionSchema } from './tools';

export const activitySchema = z.object({ status: z.string() });

const activityOutcomeSchema = z.enum([
  'Completed',
  'Waiting',
  'Asked for approval',
  'Failed',
  'Stopped',
  'Skipped',
  'Handed off',
]);

export const activityEndSchema = z.object({
  type: z.literal('activity_end'),
  outcome: activityOutcomeSchema,
});

export type ActivityOutcome = z.infer<typeof activityOutcomeSchema>;

export const delegationActivitySchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
});

export const workDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .describe(
    'A short action for the user, such as "comparing benchmark results" or "installing project dependencies". Describe the purpose, not the tool name. Do not include command contents, code, credentials or tokens.'
  );

export const activityTaskSchema = z.object({
  type: z.literal('task_update'),
  id: z.string(),
  title: z.string(),
  status: z.enum(['pending', 'in_progress', 'complete', 'error']),
  details: z.string().optional(),
  startedAt: z.number().optional(),
});

export const activityPlanSchema = z.object({
  type: z.literal('plan_update'),
  title: z.string(),
  startedAt: z.number().optional(),
});

export const activityPlanMarkerSchema = z.object({
  gorkieActivity: z.literal(true),
});

export type ActivityTask = z.infer<typeof activityTaskSchema>;

export const subagentToolNames = ['agent-research', 'agent-explore'];

export const subagentStepPrefix = 'subagent-';

export interface ActivityStep extends PlanModelTask {
  completedAt?: number;
  details: string;
  startedAt: number;
}

// A subagent's tool call as the background task stream carries it: the task
// event holds a tool-output chunk, which holds the subagent's own chunk.
export const subagentCallSchema = z
  .looseObject({
    payload: z.looseObject({
      payload: z.looseObject({
        payload: z.looseObject({
          output: z.looseObject({
            type: z.literal('tool-call'),
            payload: z.looseObject({
              args: z.unknown(),
              title: z.string().optional(),
              toolName: z.string(),
            }),
          }),
        }),
      }),
    }),
  })
  .transform((event) => event.payload.payload.payload.output.payload);

export type TaskEnd = 'completed' | 'failed' | 'cancelled';

export const transformSchema = z.looseObject({
  transform: z
    .looseObject({
      display: z
        .looseObject({
          input: functionSchema<ToolPayloadTransformFunction>().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const renderContext = z.looseObject({
  abortActivity: functionSchema<() => Promise<void>>().optional(),
});

export const labelSchema = z.object({ summary: z.string().nullable() });

export const fallbackArgs = z.looseObject({
  description: z.string().optional(),
  name: z.string().optional(),
  owner: z.string().optional(),
  path: z.string().optional(),
  pattern: z.string().optional(),
  repo: z.string().optional(),
  query: z.string().optional(),
  skillName: z.string().optional(),
});

export const delegatedToolChunk = z.looseObject({
  payload: z.looseObject({
    toolCallId: z.string(),
    toolName: z.string(),
  }),
  type: z.enum(['tool-call', 'tool-result', 'tool-error']),
});

export interface Phase {
  actions: string[];
  automatic: boolean;
  current: boolean;
  error: boolean;
  id: string;
  startedAt: number;
  title: string;
}

export interface Turn {
  calls: Map<string, Phase>;
  delegations: Map<string, Phase>;
  outcome?: ActivityOutcome;
  phases: Phase[];
  replied: boolean;
  startedAt: number;
  textEnded?: boolean;
  tools?: Promise<Record<string, unknown>>;
}
