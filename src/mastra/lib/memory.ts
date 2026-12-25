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
