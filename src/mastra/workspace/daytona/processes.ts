import { setTimeout as delay } from 'node:timers/promises';
import type {
  ProcessHandle as DaytonaProcess,
  WaitResult,
} from '@daytona/sdk/v2';
import {
  type CommandResult,
  ProcessHandle,
  type ProcessInfo,
  SandboxProcessManager,
  type SpawnProcessOptions,
} from '@mastra/core/workspace';
import { sandbox as config } from '../../config';
import { hasCode, isSandboxGone } from './errors';
import type { DaytonaSandbox } from './sandbox';

const maxStreamFailures = 5;
const killedExitCode = 137;
const timedOutExitCode = 124;

function exitCodeOf({ exitCode, reason }: WaitResult): number {
  if (reason === 'timed_out') {
    return timedOutExitCode;
  }
  return exitCode ?? killedExitCode;
}

class DaytonaProcessHandle extends ProcessHandle {
  readonly pid: string;
  exitCode: number | undefined;
  readonly #ended: Promise<void>;
  readonly #process: DaytonaProcess;
  readonly #startedAt = Date.now();

  constructor({
    options,
    process,
  }: {
    options?: SpawnProcessOptions;
    process: DaytonaProcess;
  }) {
    super(options);
    this.pid = process.id;
    this.#process = process;
    this.#ended = this.#follow();
  }

  override async wait(): Promise<CommandResult> {
    await this.#ended;
    const exitCode = this.exitCode ?? 1;
    return {
      executionTimeMs: Date.now() - this.#startedAt,
      exitCode,
      stderr: this.stderr,
      stdout: this.stdout,
      success: exitCode === 0,
    };
  }

  // Takes the processes this one started down with it.
  async kill(): Promise<boolean> {
    if (this.exitCode !== undefined) {
      return false;
    }
    try {
      await this.#process.kill({ signal: 'KILL' });
      return true;
    } catch (error) {
      if (hasCode(error, 'PROCESS_TERMINAL')) {
        return false;
      }
      throw error;
    }
  }

  async sendStdin(data: string): Promise<void> {
    if (this.exitCode !== undefined) {
      throw new Error(
        `Process ${this.pid} has already exited with code ${this.exitCode}`
      );
    }
    await this.#process.writeStdin(data);
  }

  override async closeStdin(): Promise<void> {
    await this.#process.closeStdin();
  }

  // A dropped stream says nothing about the command, so it is picked up where
  // it broke off until the sandbox reports an end.
  async #follow(): Promise<void> {
    let cursor: string | undefined;
    let failures = 0;
    while (this.exitCode === undefined) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one stream after another
        for await (const event of this.#process.streamLogs({ cursor })) {
          failures = 0;
          if (event.type === 'log') {
            ({ cursor } = event);
            if (event.frame.channel === 'stderr') {
              this.emitStderr(event.frame.data);
            } else {
              this.emitStdout(event.frame.data);
            }
          }
        }
        this.#finish(await this.#process.wait());
      } catch (error) {
        failures += 1;
        if (isSandboxGone(error) || failures >= maxStreamFailures) {
          this.emitStderr(
            `\nLost the command: ${error instanceof Error ? error.message : error}`
          );
          this.exitCode = 1;
          return;
        }
        await delay(failures * 500);
      }
    }
  }

  #finish(result: WaitResult): void {
    if (result.reason === 'timed_out') {
      this.emitStderr('\nThe command ran out of time and was stopped.');
    }
    this.exitCode = exitCodeOf(result);
  }
}

export class DaytonaProcessManager extends SandboxProcessManager<DaytonaSandbox> {
  override spawn(
    command: string,
    options: SpawnProcessOptions = {}
  ): Promise<ProcessHandle> {
    return this.sandbox.retryOnDead(async () => {
      const env = Object.fromEntries(
        Object.entries(options.env ?? {}).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value]]
        )
      );
      const process = await this.sandbox.daytona.process.start(command, {
        cwd: options.cwd ?? config.workdir,
        env,
        executionTimeoutSeconds: Math.ceil(
          (options.timeout ?? config.executionTimeout) / 1000
        ),
        login: true,
        shell: '/bin/bash',
        stdin: options.stdinMode === 'ignore' ? 'closed' : 'open',
      });
      const handle = new DaytonaProcessHandle({ options, process });
      this._tracked.set(handle.pid, handle);
      return handle;
    });
  }

  override async list(): Promise<ProcessInfo[]> {
    const { items } = await this.sandbox.daytona.process.list({
      state: 'running',
    });
    const running = items
      .filter(({ kind, system }) => kind === 'exec' && !system)
      .map(({ id, shellCommand }) => ({
        command: shellCommand,
        pid: id,
        running: true,
      }));
    const listed = new Set(running.map(({ pid }) => pid));
    const ended = [...this._tracked.values()].flatMap(
      ({ command, exitCode, pid }) =>
        exitCode === undefined || listed.has(pid)
          ? []
          : [{ command, exitCode, pid, running: false }]
    );
    return [...running, ...ended];
  }

  override async get(pid: string): Promise<ProcessHandle | undefined> {
    const tracked = this._tracked.get(pid);
    if (tracked) {
      return tracked;
    }
    const { items } = await this.sandbox.daytona.process.list({ state: 'all' });
    const found = items.find(({ id }) => id === pid);
    if (!found) {
      return;
    }
    const handle = new DaytonaProcessHandle({
      process: this.sandbox.daytona.process.connect(pid),
    });
    handle.command = found.shellCommand;
    this._tracked.set(pid, handle);
    return handle;
  }
}
