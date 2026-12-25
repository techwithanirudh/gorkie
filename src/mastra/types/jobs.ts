import type { ProcessHandle } from '@mastra/core/workspace';

export type JobEnd = 'complete' | 'failed' | 'stopped';

export interface Job {
  description: string;
  done: Promise<JobEnd>;
  handle: ProcessHandle;
  startedAt: number;
  stopped: boolean;
}
