import type { Agent } from '@mastra/core/agent';
import { getMastra } from '../chat/instance';
import { agent as agentConfig } from '../config';

export async function memoryThread(
  externalThreadId: string
): Promise<{ id: string; resourceId?: string } | undefined> {
  const memory = await getMastra().getAgentById(agentConfig.id).getMemory();
  const found = await memory?.listThreads({
    filter: { metadata: { channel_externalThreadId: externalThreadId } },
    perPage: 1,
  });
  return found?.threads[0];
}

// Agent.listSuspendedRuns loads every suspended run of the thread in full, so
// asking about one run goes by its status alone.
export async function isRunSuspended(runId: string): Promise<boolean> {
  const workflows = await getMastra().getStorage()?.getStore('workflows');
  const status = await workflows?.loadWorkflowRunStatus({
    runId,
    workflowName: 'agentic-loop',
  });
  return status === 'suspended';
}

// A thread can hold hundreds of MB of suspended runs, and listSuspendedRuns has
// no run id filter, so the run's own creation time narrows it to that one.
export async function suspendedRun({
  agent,
  runId,
  threadId,
}: {
  agent: Agent;
  runId: string;
  threadId: string;
}) {
  const workflows = await getMastra().getStorage()?.getStore('workflows');
  const saved = await workflows?.listWorkflowRuns({
    status: 'suspended',
    summary: true,
    threadId,
    workflowName: 'agentic-loop',
  });
  const createdAt = saved?.runs.find((run) => run.runId === runId)?.createdAt;
  if (!createdAt) {
    return;
  }
  const { runs } = await agent.listSuspendedRuns({
    fromDate: createdAt,
    threadId,
    toDate: createdAt,
  });
  return runs.find((run) => run.runId === runId);
}
