import { setTimeout as sleep } from 'node:timers/promises';
import { sandbox as sandboxConfig } from '../../config';
import { githubAccessToken } from '../../lib/github';
import { logger } from '../../lib/logger';
import { commandExitSchema, type SandboxVm } from '../../types';
import { sandboxPath } from '../../workspace';
import type { E2BThreadSandbox } from '../../workspace/sandbox';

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
  sandbox: { vm: SandboxVm };
}): Promise<string> => {
  try {
    const { stdout } = await sandbox.vm.commands.run(command, {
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

// One credential window per sandbox at a time. Two overlapping operations
// interleave badly: the first's cleanup resets the firewall while the second is
// still pushing, and each one's window stays open for the other's duration.
const windows = new Map<string, Promise<unknown>>();

export const serialize = async <T>({
  key,
  work,
}: {
  key: string;
  work: () => Promise<T>;
}): Promise<T> => {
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

// E2B rate limits every sandbox call together, so retries wait it out.
const retryDelayMs = (attempt: number): number => attempt * 2000;

// Errors that mean E2B turned a request away without applying it.
const refusals = new Set(['AuthenticationError', 'RateLimitError']);

// A failed drop leaves the token injected for everything in the sandbox, which
// is keyed on the thread and outlives this turn.
const closeWindow = async (sandbox: E2BThreadSandbox): Promise<void> => {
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
      if (attempt < 3) {
        await sleep(retryDelayMs(attempt));
      }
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
};

export const withCredential = async <T>({
  operation,
  sandbox,
  userId,
}: {
  operation: () => Promise<T>;
  sandbox: E2BThreadSandbox;
  userId: string;
}): Promise<T> => {
  const token = await githubAccessToken(userId);
  if (!token) {
    throw new Error('GitHub is not connected. Ask them to sign in again.');
  }
  return await serialize({
    key: sandbox.id,
    work: () =>
      sandbox.retryOnDead(async () => {
        let mayBeOpen = false;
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
            break;
          } catch (error) {
            logger.warn('[github] failed to open the credential window', {
              attempt,
              kind: error instanceof Error ? error.name : typeof error,
            });
            // retryOnDead must see a dead sandbox to restart it, and that
            // error carries only the sandbox id. Any other error could echo
            // the request, which holds the token, so it is not passed on.
            if (
              error instanceof Error &&
              error.name === 'SandboxNotFoundError'
            ) {
              throw error;
            }
            mayBeOpen ||= !(error instanceof Error && refusals.has(error.name));
            if (attempt < 3) {
              await sleep(retryDelayMs(attempt));
              continue;
            }
            // An attempt that timed out may still have applied.
            if (mayBeOpen) {
              await closeWindow(sandbox);
            }
            // biome-ignore lint/style/useErrorCause: dropping the cause is the point; it can carry the token
            throw new Error('Could not open the GitHub credential window.');
          }
        }
        const outcome = await operation().then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        );
        await closeWindow(sandbox);
        if (!outcome.ok) {
          throw outcome.error;
        }
        return outcome.value;
      }),
  });
};
