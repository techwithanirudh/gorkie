import type { ProcessHandle } from '@mastra/core/workspace';

export interface Job {
  description: string;
  done: Promise<boolean>;
  handle: ProcessHandle;
  startedAt: number;
}
