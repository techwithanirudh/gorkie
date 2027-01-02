import { createHash } from 'node:crypto';
import { agentmail } from '../config';
import { DaytonaSandbox, findDaytonaSandbox } from './daytona/sandbox';

const sandboxEnv = {
  SSL_CERT_FILE: '/usr/lib/ssl/cert.pem',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'gorkie-agent',
  GIT_AUTHOR_EMAIL: agentmail.inbox,
  GIT_COMMITTER_NAME: 'gorkie-agent',
  GIT_COMMITTER_EMAIL: agentmail.inbox,
};

const sandboxName = (threadId: string): string =>
  `gorkie-${createHash('sha256').update(threadId).digest('hex').slice(0, 32)}`;

export function createSandbox(threadId: string): DaytonaSandbox {
  return new DaytonaSandbox({ env: sandboxEnv, id: sandboxName(threadId) });
}

// Looks without touching: a lookup that starts a stopped sandbox would bill it.
export async function hasRunningSandbox(threadId: string): Promise<boolean> {
  const sandbox = await findDaytonaSandbox(sandboxName(threadId));
  return sandbox?.state === 'started';
}
