import { randomUUID } from 'node:crypto';
import {
  buildProgramModule,
  buildRunner,
  type CodeModeRunnerFrame,
  type CodeModeToolResult,
  type CodeModeTransport,
  FRAME_PREFIX,
  sanitizeToolId,
} from '@mastra/core/tools';
import { logger } from '../../lib/logger';
import { DaytonaSandbox } from './sandbox';

type RunOptions = Parameters<CodeModeTransport['run']>[0];

// Mastra's own transport for this writes the program to a folder on this
// machine, and the one for E2B only accepts an E2B sandbox.
export class DaytonaCodeModeTransport implements CodeModeTransport {
  async run({
    abortSignal,
    dispatch,
    onExternalCall,
    onExternalResult,
    program,
    sandbox,
    timeout,
    toolIds,
  }: RunOptions): Promise<CodeModeToolResult> {
    if (!(sandbox instanceof DaytonaSandbox)) {
      throw new Error('This code mode needs a Daytona sandbox.');
    }
    await sandbox.ensureRunning();
    const dir = `/tmp/code-mode/${randomUUID()}`;
    const allowed = new Set(toolIds);
    const logs: string[] = [];
    const done = Promise.withResolvers<CodeModeToolResult>();

    await sandbox.retryOnDead(async () => {
      await sandbox.vm.files.write(
        `${dir}/program.ts`,
        buildProgramModule(program)
      );
      await sandbox.vm.files.write(
        `${dir}/runner.mjs`,
        buildRunner({
          externals: toolIds.map((toolId) => ({
            externalName: sanitizeToolId(toolId),
            toolId,
          })),
          programModule: `file://${dir}/program.ts`,
        })
      );
    });

    const call = async ({
      args,
      tool,
    }: {
      args: unknown;
      tool: string;
    }): Promise<object> => {
      const startedAt = Date.now();
      onExternalCall?.(tool, args);
      try {
        if (!allowed.has(tool)) {
          throw new Error(`Tool "${tool}" is not available in Code Mode`);
        }
        const result = await dispatch(tool, args);
        onExternalResult?.(tool, Date.now() - startedAt);
        return { ok: true, result };
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(`${error}`);
        onExternalResult?.(tool, Date.now() - startedAt, failure);
        return {
          error: { message: failure.message, name: failure.name },
          ok: false,
        };
      }
    };

    const onLine = async (line: string): Promise<void> => {
      const frame: CodeModeRunnerFrame = JSON.parse(
        line.slice(FRAME_PREFIX.length)
      );
      if (frame.type === 'log') {
        logs.push(frame.message);
      } else if (frame.type === 'done') {
        done.resolve(
          frame.ok
            ? { logs, result: frame.result, success: true }
            : { error: frame.error, logs, success: false }
        );
      } else {
        const response = await call(frame);
        const handle = await spawned;
        await handle.sendStdin(
          `${JSON.stringify({ type: 'rpc-result', id: frame.id, ...response })}\n`
        );
      }
    };

    let pending = '';
    const spawned = sandbox.processes.spawn(
      `node --no-warnings --experimental-transform-types ${dir}/runner.mjs`,
      {
        abortSignal,
        cwd: dir,
        onStdout: (chunk) => {
          const lines = `${pending}${chunk}`.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith(FRAME_PREFIX)) {
              onLine(line).catch((error: unknown) => {
                logger.debug('[code-mode] could not answer the program', {
                  error,
                });
              });
            }
          }
        },
        timeout: timeout + 10_000,
      }
    );
    let timer: NodeJS.Timeout | undefined;
    try {
      const handle = await spawned;
      const stderr = () => (handle.stderr ? `\nstderr: ${handle.stderr}` : '');
      const expired = new Promise<CodeModeToolResult>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              error: {
                message: `Code Mode execution timed out after ${timeout}ms${stderr()}`,
                name: 'TimeoutError',
              },
              logs,
              success: false,
            }),
          timeout
        );
      });
      // Output is all in by the time the handle reports an exit, so a result
      // that is missing then was never returned.
      const exited = handle.wait().then(
        (): CodeModeToolResult => ({
          error: {
            message: `Program exited without returning a result${stderr()}`,
            name: 'NoResultError',
          },
          logs,
          success: false,
        })
      );
      const outcome = await Promise.race([done.promise, exited, expired]);
      if (handle.exitCode === undefined) {
        await handle.kill();
      }
      return outcome;
    } finally {
      clearTimeout(timer);
      await sandbox.vm.files.remove(dir).catch((error: unknown) => {
        logger.debug('[code-mode] could not remove the program', { error });
      });
    }
  }
}
