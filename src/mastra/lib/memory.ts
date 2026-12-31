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
