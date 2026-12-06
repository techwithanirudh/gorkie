import { z } from 'zod';

// Matched by shape, not `instanceof`: @mastra/e2b throws from its own nested
// copy of `e2b`, so the root package's CommandExitError class never matches.
export const commandExitSchema = z.object({
  exitCode: z.number(),
  stderr: z.string(),
  stdout: z.string(),
});
