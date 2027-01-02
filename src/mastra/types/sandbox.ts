import type { ToolExecutionContext } from '@mastra/core/tools';
import type {
  createWorkspaceTools,
  SandboxProcessManager,
  WorkspaceSandbox,
} from '@mastra/core/workspace';
import { z } from 'zod';
import { functionSchema } from './tools';

// What a thread's sandbox can do, whichever provider runs it. The names follow
// the E2B SDK, whose sandbox fits this as it is.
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
      options?: { signal?: AbortSignal; useOctetStream?: boolean }
    ) => Promise<unknown>;
  };
  kill: () => Promise<unknown>;
  pause: () => Promise<unknown>;
  setTimeout: (timeoutMs: number) => Promise<unknown>;
}

export interface ThreadSandbox extends WorkspaceSandbox {
  destroy: () => Promise<void>;
  ensureRunning: () => Promise<void>;
  readonly processes: SandboxProcessManager;
  // Runs the work again on a live sandbox when this one turns out to be gone.
  retryOnDead: <T>(work: () => Promise<T>) => Promise<T>;
  readonly sandboxId: string | undefined;
  readonly vm: SandboxVm;
}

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
