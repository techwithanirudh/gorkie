import type { ToolExecutionContext } from '@mastra/core/tools';
import type { createWorkspaceTools } from '@mastra/core/workspace';
import { z } from 'zod';
import { functionSchema } from './tools';

// Matched by shape, not `instanceof`: @mastra/e2b throws from its own nested
// copy of `e2b`, so the root package's CommandExitError class never matches.
export const commandExitSchema = z.object({
  exitCode: z.number(),
  stderr: z.string(),
  stdout: z.string(),
});

export type WorkspaceTools = Awaited<ReturnType<typeof createWorkspaceTools>>;
export type ExecuteCommand = (
  input: unknown,
  context: ToolExecutionContext
) => Promise<unknown>;

export const commandInput = z.looseObject({
  background: z.boolean().nullish(),
  command: z.string().nullish(),
  description: z.string().nullish(),
  // Models send numbers as strings, which Mastra's own schema accepts.
  tail: z.coerce.number().int().nullish(),
  timeout: z.coerce.number().nullish(),
});

export const executableSchema = z.looseObject({
  execute: functionSchema<ExecuteCommand>(),
});
