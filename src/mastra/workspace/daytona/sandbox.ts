import type { Sandbox } from '@daytona/sdk/v2';
import {
  MastraSandbox,
  type ProviderStatus,
  type SandboxProcessManager,
} from '@mastra/core/workspace';
import { sandbox as config } from '../../config';
import type { SandboxVm } from '../../types';
import { daytona } from './client';
import { isSandboxGone } from './errors';
import { DaytonaProcessManager } from './processes';
import { daytonaVm } from './vm';

const unusable = new Set(['destroyed', 'destroying', 'error']);

// The search behind this lags by some seconds, so the state is read afresh.
export async function findDaytonaSandbox(
  name: string
): Promise<Sandbox | undefined> {
  const client = daytona();
  for (const { id } of await client.findByName(name)) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: there is at most one in practice
      const sandbox = await client.get(id);
      if (!unusable.has(sandbox.state)) {
        return sandbox;
      }
    } catch (error) {
      if (!isSandboxGone(error)) {
        throw error;
      }
    }
  }
}

export class DaytonaSandbox extends MastraSandbox<Sandbox> {
  readonly id: string;
  readonly name = 'DaytonaSandbox';
  // Typed as Mastra's, whose wrapper around `get` adds the `release` option.
  declare readonly processes: SandboxProcessManager;
  readonly provider = 'daytona';
  status: ProviderStatus = 'pending';
  readonly #env: Record<string, string>;
  #restarting: Promise<void> | undefined;
  #sandbox: Sandbox | undefined;
  #vm: SandboxVm | undefined;

  constructor({ env, id }: { env: Record<string, string>; id: string }) {
    super({
      name: 'DaytonaSandbox',
      processes: new DaytonaProcessManager(),
      workingDirectory: config.workdir,
    });
    this.id = id;
    this.#env = env;
  }

  get daytona(): Sandbox {
    if (!this.#sandbox) {
      throw new Error('The sandbox is not running.');
    }
    return this.#sandbox;
  }

  get sandboxId(): string | undefined {
    return this.#sandbox?.id;
  }

  get vm(): SandboxVm {
    this.#vm ??= daytonaVm(this.daytona);
    return this.#vm;
  }

  protected override find(): Promise<Sandbox | undefined> {
    return findDaytonaSandbox(this.id);
  }

  protected override async connect(sandbox: Sandbox): Promise<void> {
    if (sandbox.state === 'paused' || sandbox.state === 'pausing') {
      await sandbox.resume();
    } else if (sandbox.state !== 'started') {
      await sandbox.start();
    }
    this.#adopt(sandbox);
  }

  protected override async create(): Promise<void> {
    const { cores, diskMaxMib, idleExpirySeconds, image, memoryMib } =
      config.daytona;
    // Creating under a name returns the sandbox that already has it, so a
    // second caller, or a search that missed it, cannot end up with two.
    const sandbox = await daytona().create(image, {
      env: this.#env,
      lifecyclePolicy: {
        idleExpirySeconds,
        onIdleTimeout: 'delete',
        onTimeout: 'stop',
        timeoutSeconds: config.timeout / 1000,
      },
      name: this.id,
      persistent: true,
      resources: {
        cpu: cores,
        cpuMax: cores,
        diskMaxMib,
        memoryMaxMib: memoryMib,
        memoryMib,
      },
    });
    await this.connect(sandbox);
  }

  override async stop(): Promise<void> {
    await this.#sandbox?.stop();
    this.#adopt(undefined);
  }

  override async destroy(): Promise<void> {
    const sandbox = this.#sandbox ?? (await this.find());
    await sandbox?.delete();
    this.#adopt(undefined);
  }

  // Runs the work again on a live sandbox when this one turns out to be gone.
  async retryOnDead<T>(work: () => Promise<T>): Promise<T> {
    const used = this.#sandbox;
    try {
      return await work();
    } catch (error) {
      if (!isSandboxGone(error)) {
        throw error;
      }
      // Calls that fail together share one restart.
      if (this.#sandbox === used) {
        this.#restarting ??= this.#restart().finally(() => {
          this.#restarting = undefined;
        });
      }
      await this.#restarting;
      return await work();
    }
  }

  async #restart(): Promise<void> {
    this.#adopt(undefined);
    this.status = 'stopped';
    await this.ensureRunning();
  }

  #adopt(sandbox: Sandbox | undefined): void {
    this.#sandbox = sandbox;
    this.#vm = undefined;
  }
}
