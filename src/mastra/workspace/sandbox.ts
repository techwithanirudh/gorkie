import { createHash } from 'node:crypto';
import type { WorkspaceFilesystem } from '@mastra/core/workspace';
import { E2BSandbox, E2BSandboxFilesystem } from '@mastra/e2b';
import { Sandbox } from 'e2b';
import { env } from '@/env';
import { agentmail, sandbox as config } from '../config';
import type { ThreadSandbox } from '../types';
import { DaytonaFilesystem } from './daytona/filesystem';
import { DaytonaSandbox, findDaytonaSandbox } from './daytona/sandbox';

export class E2BThreadSandbox extends E2BSandbox implements ThreadSandbox {
  get vm(): E2BSandbox['e2b'] {
    return this.e2b;
  }
}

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

function createE2BSandbox(threadId: string): E2BThreadSandbox {
  const sandbox: E2BThreadSandbox = new E2BThreadSandbox({
    id: sandboxName(threadId),
    apiKey: env.E2B_API_KEY,
    template: config.template,
    network: { rules: {}, allowPublicTraffic: false },
    env: sandboxEnv,
    metadata: { 'thread-id': threadId },
    timeout: config.timeout,
    // A crash inside a GitHub credential window leaves its rule on the sandbox,
    // and create options do not apply when reconnecting. Failing here fails the
    // start, which is the safe outcome.
    onStart: async ({ outcome }) => {
      if (outcome !== 'created') {
        await sandbox.e2b.updateNetwork({ rules: {} });
      }
    },
  });
  return sandbox;
}

export function createSandbox(
  threadId: string
): E2BThreadSandbox | DaytonaSandbox {
  return env.SANDBOX_PROVIDER === 'daytona'
    ? new DaytonaSandbox({ env: sandboxEnv, id: sandboxName(threadId) })
    : createE2BSandbox(threadId);
}

export function isThreadSandbox(
  sandbox: unknown
): sandbox is E2BThreadSandbox | DaytonaSandbox {
  return (
    sandbox instanceof E2BThreadSandbox || sandbox instanceof DaytonaSandbox
  );
}

export function sandboxDisk(sandbox: ThreadSandbox): WorkspaceFilesystem {
  if (sandbox instanceof DaytonaSandbox) {
    return new DaytonaFilesystem(sandbox);
  }
  if (sandbox instanceof E2BThreadSandbox) {
    return new E2BSandboxFilesystem(sandbox);
  }
  throw new Error('No disk for this sandbox.');
}

// Looks without touching: a lookup that starts a stopped sandbox would bill it.
export async function hasRunningSandbox(threadId: string): Promise<boolean> {
  if (env.SANDBOX_PROVIDER === 'daytona') {
    const sandbox = await findDaytonaSandbox(sandboxName(threadId));
    return sandbox?.state === 'started';
  }
  const live = await Sandbox.list({
    apiKey: env.E2B_API_KEY,
    query: { metadata: { 'thread-id': threadId }, state: ['running'] },
  }).nextItems();
  return live.length > 0;
}
