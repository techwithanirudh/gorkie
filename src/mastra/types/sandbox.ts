import type { ToolExecutionContext } from '@mastra/core/tools';
import type { createWorkspaceTools } from '@mastra/core/workspace';
import { z } from 'zod';
import { functionSchema } from './tools';

// What gorkie does with a machine: a thread's sandbox or the GitHub courier.
export interface SandboxVm {
  commands: {
    // Rejects with an error matching `commandExitSchema` on a non-zero exit.
    run: (
      command: string,
      options?: { cwd?: string; timeoutMs?: number }
    ) => Promise<{ stderr: string; stdout: string }>;
  };
  files: {
    getInfo: (path: string) => Promise<{ size: number }>;
    makeDir: (path: string) => Promise<unknown>;
    read: {
      (
        path: string,
        options: { format: 'bytes'; signal?: AbortSignal }
      ): Promise<Uint8Array>;
      (
        path: string,
        options: { format: 'stream'; signal?: AbortSignal }
      ): Promise<ReadableStream<Uint8Array>>;
    };
    remove: (path: string) => Promise<void>;
    rename: (from: string, to: string) => Promise<unknown>;
    write: (
      path: string,
      data: string | ArrayBuffer | ReadableStream<Uint8Array>,
      options?: { signal?: AbortSignal }
    ) => Promise<unknown>;
  };
  kill: () => Promise<unknown>;
  pause: () => Promise<unknown>;
  setTimeout: (timeoutMs: number) => Promise<unknown>;
}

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
