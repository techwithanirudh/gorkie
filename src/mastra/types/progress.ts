import { z } from 'zod';

export const workDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .describe(
    'A short action for the user, such as "comparing benchmark results" or "installing project dependencies". Describe the purpose, not the tool name. Do not include command contents, code, credentials or tokens.'
  );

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

export type ActivityOutcome = z.infer<typeof activityOutcomeSchema>;

const activityTaskSchema = z.object({
  type: z.literal('task_update'),
  id: z.string(),
  title: z.string(),
  status: z.enum(['pending', 'in_progress', 'complete', 'error']),
  details: z.string().optional(),
  startedAt: z.number().optional(),
});

export type ActivityTask = z.infer<typeof activityTaskSchema>;

// What the patched channel driver feeds the activity display besides answer
// text: the progress processor's task rows, the plan title, and the outcome.
export const activityPieceSchema = z.discriminatedUnion('type', [
  activityTaskSchema,
  z.object({
    type: z.literal('plan_update'),
    title: z.string(),
    startedAt: z.number().optional(),
  }),
  z.object({ type: z.literal('activity_end'), outcome: activityOutcomeSchema }),
]);

export const subagentToolNames = ['agent-research', 'agent-explore'];

export const subagentStepPrefix = 'subagent-';
