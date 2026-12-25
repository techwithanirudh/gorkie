import { setTimeout as delay } from 'node:timers/promises';
import type { Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { sandbox as config, temporaryDeploy } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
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
// `cmd | tail` exits 0 when cmd fails. Mastra corrects that only for foreground
// commands, and every command here is spawned in the background.
const tailPipePattern = /[^|]\|\s*tail(?:\s[^|;&]*)?$/;
// The brackets around one, as in `(cd app && cmd | tail)`. Only the shell inside
// them can see how each command in the pipeline ended.
const closingBrackets = /(?<=\|\s*tail(?:\s[^|;&()'"#\\]*)?)\)+$/;
// Exits with the first failure in the last pipeline. 141 is a command its
// reader stopped early, as in `yes | installer`, and is not one.
const pipeStatus = `for code in "\${PIPESTATUS[@]}"; do case $code in 0 | 141) ;; *) exit "$code" ;; esac; done; exit 0`;

function withPipeStatus(command: string): string {
  const trimmed = command.trim();
  if (!tailPipePattern.test(trimmed)) {
    return command;
  }
  const brackets = closingBrackets.exec(trimmed)?.[0] ?? '';
  const inside = trimmed.slice(0, trimmed.length - brackets.length);
  return `${inside}\n${pipeStatus}${brackets && `\n${brackets}`}`;
}

const unresponsive = `The sandbox is not responding: starting a command took over ${config.spawnTimeoutMs / 1000} seconds, when it normally takes 2. Retrying will not help. Call kill_sandbox to replace it with an empty one, then tell the user and redo any setup you still need. Every file in it is lost, so work not already pushed or uploaded is gone.`;

const unwatched =
  'Nothing tells you when it ends. If the person is waiting for the outcome, call wait before this turn ends and check it when you wake, or it is never reported.';

const temporarySite = `The *.workers.dev link from this deploy is temporary: it stops working at most ${temporaryDeploy.lifetimeMinutes} minutes from now, sooner if the account was reused. Whenever you share it, say when it stops working and give the claim link: opening that and signing in to Cloudflare before then keeps the site for good. You cannot make it permanent yourself, but you can send the files with upload_file or deploy again later under a new link. Wrangler prints the claim link and the time left ("Claim within"): if they are not above, run the deploy again without filtering its output.`;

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
    const { threadId } = channelContext(requestContext);
    if (!(requestContext && threadId)) {
      throw new Error('Commands need a live thread.');
    }
    const sandbox = await requireSandbox(requestContext);
    await restoreJobs({ sandbox, threadId });
    if (runningJobCount(threadId) >= config.maxJobs) {
      throw new Error(
        `This thread already has ${config.maxJobs} commands running. Check them with get_process_output or stop one with kill_process first.`
      );
    }
    const parsed = commandInput.parse(input);
    const longest = config.executionTimeout / 1000;
    const timeout = Math.min(parsed.timeout || longest, longest);
    const command = parsed.command && withPipeStatus(parsed.command);
    const spawning = execute(
      { ...parsed, background: true, command, timeout },
      context
    );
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
        throw new Error(unresponsive, { cause: error });
      }
      throw error;
    });
    if (started === null) {
      spawning
        .then(async (late) => {
          const latePid = pidPattern.exec(String(late))?.[1];
          if (latePid) {
            await (await sandbox.processes.get(latePid))?.kill();
          }
        })
        .catch((error: unknown) => {
          logger.warn('[sandbox] a late command failed to start or stop', {
            error,
            threadId,
          });
        });
      throw new Error(unresponsive);
    }
    // Mastra returns rejected input as an object and starts nothing.
    if (typeof started !== 'string') {
      return started;
    }
    const pid = pidPattern.exec(started)?.[1];
    // Reading a process that already ended releases it, and its output with it.
    const handle = pid
      ? await sandbox.processes.get(pid, { release: false })
      : undefined;
    if (!handle) {
      throw new Error('The command started but could not be tracked.');
    }
    trackJob({
      description: parsed.description || 'Running a command',
      handle,
      threadId,
      timeoutMs: timeout * 1000,
    });
    if (parsed.background) {
      return `${started}\n${unwatched}`;
    }
    const finished = await Promise.race([
      handle.wait({ abortSignal: context.abortSignal }).then(
        () => true,
        () => true
      ),
      delay(config.autoBackgroundMs, false, { ref: false }),
    ]);
    if (context.abortSignal?.aborted) {
      throw new Error('The command was stopped.');
    }
    if (finished) {
      const output = await readOutput(
        { pid, tail: parsed.tail ?? 200 },
        context
      );
      return typeof output === 'string' &&
        (/\bwrangler\b.*\sdeploy\b.*\s--temporary\b/.test(command ?? '') ||
          output.includes('/claim-preview?'))
        ? `${output}\n\n${temporarySite}`
        : output;
    }
    const soFar = await readOutput({ pid, tail: 30 }, context);
    return `Still running after ${config.autoBackgroundMs / 60_000} minutes, so it moved to the background (PID: ${pid}). Check it with get_process_output or stop it with kill_process. ${unwatched} Output so far:\n${soFar}`;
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
