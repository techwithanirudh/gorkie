import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sandbox as config } from '../../config';
import { logger } from '../../lib/logger';
import type { SandboxVm } from '../../types';
import { daytona } from './client';
import { hasCode } from './errors';
import { daytonaVm } from './vm';

const secretPrefix = 'gorkie-github-';
const secretVariable = 'GITHUB_BASIC';
const allowedDomains = ['github.com'];
const maxDeleteAttempts = 12;

// Daytona keeps a secret until it has confirmed the end of every sandbox that
// used it, some seconds after the sandbox is deleted.
async function deleteSecret(name: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential
      await daytona().secrets.delete(name);
      return;
    } catch (error) {
      if (attempt === maxDeleteAttempts || !hasCode(error, 'CONFLICT')) {
        logger.error('[github] failed to delete a courier secret', {
          error,
          name,
        });
        return;
      }
      await delay(5000);
    }
  }
}

// Overwriting takes the credential away at once, so nothing has to wait for
// the delete.
async function revokeSecret(name: string): Promise<void> {
  try {
    await daytona().secrets.set(name, 'revoked', { allowedDomains });
  } catch (error) {
    logger.error('[github] failed to overwrite a courier secret', {
      error,
      name,
    });
  }
  deleteSecret(name).catch((error: unknown) => {
    logger.error('[github] failed to delete a courier secret', { error, name });
  });
}

// A crash or a failed delete leaves a credential behind at Daytona. Nothing
// uses one for longer than a courier can live.
async function deleteStaleSecrets(): Promise<void> {
  const oldest = Date.now() - 2 * config.daytona.courierTimeoutSeconds * 1000;
  for await (const { createdAt, name } of daytona().secrets.iter()) {
    if (
      name.startsWith(secretPrefix) &&
      new Date(createdAt).getTime() < oldest
    ) {
      await deleteSecret(name);
    }
  }
}

// Everything in a thread shares its sandbox, so a credential there could be
// used by code nobody approved. This lends it to a second sandbox instead, one
// that runs only the git commands given here and is deleted straight after.
// Even that one holds a placeholder: Daytona swaps the real value into requests
// to github.com on their way out.
export async function withCourier<T>({
  token,
  work,
}: {
  token: string;
  work: (courier: { vm: SandboxVm }) => Promise<T>;
}): Promise<T> {
  const client = daytona();
  await deleteStaleSecrets();
  const name = `${secretPrefix}${randomUUID()}`;
  await client.secrets
    .set(name, Buffer.from(`x-access-token:${token}`).toString('base64'), {
      allowedDomains,
    })
    .catch(() => {
      // The error is dropped because it can carry the request, and so the token.
      throw new Error('Could not hand the GitHub credential to Daytona.');
    });
  try {
    const { cores, courierTimeoutSeconds, diskMaxMib, image, memoryMib } =
      config.daytona;
    const sandbox = await client.create(image, {
      env: { GIT_TERMINAL_PROMPT: '0' },
      labels: { role: 'github-courier' },
      lifecyclePolicy: {
        onTimeout: 'delete',
        timeoutSeconds: courierTimeoutSeconds,
      },
      networkPolicy: { allowDomains: allowedDomains },
      resources: {
        cpu: cores,
        cpuMax: cores,
        diskMaxMib,
        memoryMaxMib: memoryMib,
        memoryMib,
      },
      secrets: [{ env: secretVariable, name }],
    });
    try {
      const courier = { vm: daytonaVm(sandbox) };
      await courier.vm.commands.run(
        `git config --global http.https://github.com/.extraHeader "Authorization: Basic $${secretVariable}"`
      );
      return await work(courier);
    } finally {
      await sandbox.delete().catch((error: unknown) => {
        logger.error('[github] failed to delete a courier', {
          error,
          sandboxId: sandbox.id,
        });
      });
    }
  } finally {
    await revokeSecret(name);
  }
}
