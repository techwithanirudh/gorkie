import type { E2BSandbox } from '@mastra/e2b';
import { z } from 'zod';
import { sandbox as sandboxConfig } from '../../config';
import { githubAccessToken } from '../../lib/github';
import { logger } from '../../lib/logger';
import { commandExitSchema } from '../../types/sandbox';
import { sandboxPath } from '../../workspace';

export const repositorySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/,
    'Expected "owner/repo".'
  )
  .refine(
    (value) => !['.', '..'].includes(value.split('/')[1] ?? ''),
    'Expected "owner/repo".'
  );

export const branchSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/,
    'Not a valid branch name.'
  )
  .refine(
    (value) => !(value.includes('..') || value.includes('//')),
    'Not a valid branch name.'
  )
  .refine(
    (value) => !(value.startsWith('refs/') || value === 'HEAD'),
    'Pass the branch name without a refs/ prefix.'
  );

// GitHub names are case-insensitive, so a checkout and a push that spell the
// owner differently must still land in the same directory.
export const clonePath = (repository: string): string =>
  sandboxPath(repository.toLowerCase().replace('/', '__'));

export const git = async ({
  command,
  cwd,
  sandbox,
}: {
  command: string;
  cwd?: string;
  sandbox: E2BSandbox;
}): Promise<string> => {
  try {
    const { stdout } = await sandbox.e2b.commands.run(command, {
      ...(cwd ? { cwd } : {}),
      timeoutMs: sandboxConfig.gitTimeout,
    });
    return stdout.trim();
  } catch (error) {
    const exit = commandExitSchema.safeParse(error);
    if (!exit.success) {
      throw error;
    }
    const { exitCode, stderr, stdout } = exit.data;
    throw new Error(`git exited ${exitCode}: ${(stderr || stdout).trim()}`, {
      cause: error,
    });
  }
};

const errorKind = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

async function openWindow({
  sandbox,
  token,
}: {
  sandbox: E2BSandbox;
  token: string;
}): Promise<void> {
  // Most open failures are transient and pass on a retry.
  for (let attempt = 1; ; attempt++) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential
      await sandbox.e2b.updateNetwork({
        rules: {
          'github.com': [
            {
              transform: {
                headers: {
                  Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
                },
              },
            },
          ],
        },
      });
      return;
    } catch (error) {
      logger.warn('[github] failed to open the credential window', {
        attempt,
        kind: errorKind(error),
      });
      if (attempt < 3) {
        continue;
      }
      // An attempt that timed out may still have applied, so the rules are
      // dropped before giving up.
      await sandbox.e2b
        .updateNetwork({ rules: {} })
        .catch((dropError: unknown) => {
          logger.warn('[github] failed to drop after a failed open', {
            kind: errorKind(dropError),
          });
        });
      // retryOnDead must see a dead sandbox to restart it, and that error
      // carries only the sandbox id. Any other error could echo the request,
      // which holds the token, so it is not passed on.
      if (error instanceof Error && error.name === 'SandboxNotFoundError') {
        throw error;
      }
      // biome-ignore lint/style/useErrorCause: dropping the cause is the point; it can carry the token
      throw new Error('Could not open the GitHub credential window.');
    }
  }
}

// A failed drop leaves the token injected for everything in the sandbox, which
// is keyed on the thread and outlives this turn.
async function closeWindow(sandbox: E2BSandbox): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential
      await sandbox.e2b.updateNetwork({ rules: {} });
      return;
    } catch (error) {
      logger.error('[github] failed to drop the credential', {
        attempt,
        error,
        sandboxId: sandbox.e2b.sandboxId,
      });
    }
  }
  // Killing is the only way left to close the window; the next turn gets a
  // fresh sandbox under the same id.
  await sandbox.e2b.kill().catch((error: unknown) => {
    logger.error('[github] failed to kill a credentialed sandbox', {
      error,
      sandboxId: sandbox.e2b.sandboxId,
    });
  });
  throw new Error(
    'Could not close the GitHub credential window, so the sandbox was discarded. Files in it are gone; check out the repository again.'
  );
}

// One credential window per sandbox at a time. Two overlapping operations
// interleave badly: the first's cleanup resets the firewall while the second is
// still pushing, and each one's window stays open for the other's duration.
const windows = new Map<string, Promise<unknown>>();

export const withCredential = async <T>({
  operation,
  sandbox,
  userId,
}: {
  operation: () => Promise<T>;
  sandbox: E2BSandbox;
  userId: string;
}): Promise<T> => {
  const token = await githubAccessToken(userId);
  if (!token) {
    throw new Error('GitHub is not connected. Ask them to sign in again.');
  }
  const work = () =>
    sandbox.retryOnDead(async () => {
      await openWindow({ sandbox, token });
      const outcome = await operation().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await closeWindow(sandbox);
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    });
  const key = sandbox.e2b.sandboxId;
  const next = (windows.get(key) ?? Promise.resolve()).then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  windows.set(key, settled);
  try {
    return await next;
  } finally {
    if (windows.get(key) === settled) {
      windows.delete(key);
    }
  }
};
