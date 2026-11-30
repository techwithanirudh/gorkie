import { setTimeout as delay } from 'node:timers/promises';
import type { Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { sandbox as config } from '../config';
import { channelContext } from '../lib/context';
import {
  commandInput,
  type ExecuteCommand,
  executableSchema,
  type WorkspaceTools,
} from '../types';
import { requireSandbox, workspace } from './index';
import { restoreJobs, runningJobCount, trackJob } from './jobs';
import { EXECUTE_COMMAND, GET_PROCESS_OUTPUT } from './tool-names';

const pidPattern = /PID: ([^)]+)\)/;

const unresponsive = `The sandbox is not responding: starting a command took over ${config.spawnTimeoutMs / 1000} seconds, when it normally takes 2. Retrying will not help. Call kill_sandbox to replace it with an empty one, then tell the user and redo any setup you still need. Every file in it is lost, so work not already pushed or uploaded is gone.`;

// Mastra can background a command but never does so by itself, so a hung
// foreground command would block the turn until its timeout. Every command is
// spawned as a process here, and one that outlasts the wait hands back its pid.
function runWithAutoBackground({
  execute,
  readOutput,
}: {
  execute: ExecuteCommand;
  readOutput: ExecuteCommand;
}): ExecuteCommand {
  return async (input, context) => {
    const { requestContext } = context;
    if (!requestContext) {
      throw new Error('Commands need a live thread.');
    }
    const { threadId } = channelContext(requestContext);
    const sandbox = await requireSandbox(requestContext);
    if (threadId) {
      await restoreJobs({ sandbox, threadId });
    }
    if (runningJobCount(threadId) >= config.maxJobs) {
      throw new Error(
        `This thread already has ${config.maxJobs} commands running. Check them with get_process_output or stop one with kill_process first.`
      );
    }
    const parsed = commandInput.parse(input);
    const timeout = parsed.timeout ?? config.executionTimeout / 1000;
    const spawning = execute({ ...parsed, background: true, timeout }, context);
    // The spawn takes no abort signal, so a hung sandbox is raced instead. A
    // spawn that lands after the race is killed so nothing runs untracked.
    const started = await Promise.race([
      spawning,
      delay(config.spawnTimeoutMs, null, { ref: false }),
    ]).catch((error: unknown) => {
      // By message: @mastra/e2b throws from its own nested copy of `e2b`.
      if (
        error instanceof Error &&
        error.message.includes('deadline_exceeded')
      ) {
        throw new Error(unresponsive);
      }
      throw error;
    });
    if (started === null) {
      spawning
        .then(async (late) => {
          const latePid = pidPattern.exec(String(late))?.[1];
          if (latePid) {
            await (await sandbox.processes?.get(latePid))?.kill();
          }
        })
        .catch(() => undefined);
      throw new Error(unresponsive);
    }
    const pid = pidPattern.exec(String(started))?.[1];
    const handle = pid ? await sandbox.processes?.get(pid) : undefined;
    if (!(handle && threadId)) {
      throw new Error('The command started but could not be tracked.');
    }
    trackJob({
      description: parsed.description || 'Running a command',
      handle,
      threadId,
      timeoutMs: timeout * 1000,
    });
    if (parsed.background) {
      return started;
    }
    const finished = await Promise.race([
      handle.wait({ abortSignal: context.abortSignal }).then(
        () => true,
        () => true
      ),
      delay(config.autoBackgroundMs, false, { ref: false }),
    ]);
    // The workspace does not pass the abort signal to the process, so a stopped
    // turn has to kill it here or it keeps running untracked by the model.
    if (context.abortSignal?.aborted) {
      await handle.kill();
      throw new Error('The command was stopped.');
    }
    if (finished) {
      return await readOutput({ pid, tail: parsed.tail ?? 200 }, context);
    }
    const soFar = await readOutput({ pid, tail: 30 }, context);
    return `Still running after ${config.autoBackgroundMs / 60_000} minutes, so it moved to the background (PID: ${pid}). Check it with get_process_output or stop it with kill_process. Output so far:\n${soFar}`;
  };
}

const wrapped = new WeakSet<object>();

// Code mode and the agent's workspace each build their own command tool, so
// both copies pass through here, and each is wrapped once.
function autoBackgroundCommands(tools: Record<string, unknown>): void {
  const command = tools[EXECUTE_COMMAND];
  const execute = executableSchema.safeParse(command).data?.execute;
  const readOutput = executableSchema.safeParse(tools[GET_PROCESS_OUTPUT]).data
    ?.execute;
  if (
    !(execute && readOutput) ||
    typeof command !== 'object' ||
    command === null ||
    wrapped.has(command)
  ) {
    return;
  }
  wrapped.add(command);
  Reflect.set(
    command,
    'execute',
    runWithAutoBackground({ execute, readOutput })
  );
}

async function describedTools(requestContext?: RequestContext) {
  const tools = await createWorkspaceTools(workspace, {
    workspace,
    requestContext,
  });
  autoBackgroundCommands(tools);
  return tools;
}

const byRequest = new WeakMap<RequestContext, Promise<WorkspaceTools>>();

export function workspaceTools(
  requestContext?: RequestContext
): Promise<WorkspaceTools> {
  if (!requestContext) {
    return describedTools();
  }
  const cached = byRequest.get(requestContext);
  if (cached) {
    return cached;
  }
  const created = describedTools(requestContext);
  byRequest.set(requestContext, created);
  return created;
}

export const autoBackground = {
  id: 'auto-background',
  name: 'Auto Background',
  description:
    'Moves a sandbox command that is still running after the wait into the background.',
  processInputStep({ tools }) {
    if (tools) {
      autoBackgroundCommands(tools);
    }
  },
} satisfies Processor<'auto-background'>;
