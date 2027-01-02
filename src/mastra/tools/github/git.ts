import { sandbox as sandboxConfig } from '../../config';
import { commandExitSchema, type SandboxVm } from '../../types';
import { sandboxPath } from '../../workspace';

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

// One checkout or push per sandbox at a time, since two can write to the same
// folder.
const queue = new Map<string, Promise<unknown>>();

export const serialize = async <T>({
  key,
  work,
}: {
  key: string;
  work: () => Promise<T>;
}): Promise<T> => {
  const next = (queue.get(key) ?? Promise.resolve()).then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  queue.set(key, settled);
  try {
    return await next;
  } finally {
    if (queue.get(key) === settled) {
      queue.delete(key);
    }
  }
};
