import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Sandbox } from '@daytona/sdk/v2';
import { sandbox as config } from '../../config';
import { sh } from '../../lib/utils';
import type { SandboxVm } from '../../types';

class CommandExitError extends Error {
  override readonly name = 'CommandExitError';
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;

  constructor({
    exitCode,
    stderr,
    stdout,
  }: {
    exitCode: number;
    stderr: string;
    stdout: string;
  }) {
    super(`exit status ${exitCode}: ${stderr || stdout}`);
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

const absolute = (path: string): string => posix.resolve(config.workdir, path);

// The upload endpoint only takes a multipart form, and a FormData body would
// hold the whole file in memory.
function multipart(data: ReadableStream<Uint8Array>): {
  body: ReadableStream<Uint8Array>;
  contentType: string;
} {
  const boundary = `gorkie-${randomUUID()}`;
  const encoder = new TextEncoder();
  return {
    body: data.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        flush(controller) {
          controller.enqueue(encoder.encode(`\r\n--${boundary}--\r\n`));
        },
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="file"\r\nContent-Type: application/octet-stream\r\n\r\n`
            )
          );
        },
      })
    ),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function assertOk({
  action,
  response,
}: {
  action: string;
  response: Response;
}): Promise<void> {
  if (!response.ok) {
    throw new Error(
      `${action} failed with ${response.status}: ${(await response.text()).slice(0, 500)}`
    );
  }
}

export function daytonaVm(sandbox: Sandbox): SandboxVm {
  const run: SandboxVm['commands']['run'] = async (command, options = {}) => {
    const { exitCode, reason, stderr, stdout } = await sandbox.process.run(
      command,
      {
        cwd: options.cwd ?? config.workdir,
        executionTimeoutSeconds: Math.ceil(
          (options.timeoutMs ?? 60_000) / 1000
        ),
        login: true,
        shell: '/bin/bash',
      }
    );
    if (reason === 'timed_out') {
      throw new Error('The command ran out of time.');
    }
    if (exitCode !== 0) {
      throw new CommandExitError({ exitCode: exitCode ?? 1, stderr, stdout });
    }
    return { stderr, stdout };
  };

  function read(
    path: string,
    options: { format: 'bytes'; signal?: AbortSignal }
  ): Promise<Uint8Array>;
  function read(
    path: string,
    options: { format: 'stream'; signal?: AbortSignal }
  ): Promise<ReadableStream<Uint8Array>>;
  async function read(
    path: string,
    { format, signal }: { format: 'bytes' | 'stream'; signal?: AbortSignal }
  ): Promise<Uint8Array | ReadableStream<Uint8Array>> {
    if (format === 'bytes') {
      return await sandbox.fs.readBytes(absolute(path));
    }
    // The SDK only streams to a file on this machine.
    const url = await sandbox.fs.presignedDownloadUrl(absolute(path));
    const response = await fetch(url, { signal });
    await assertOk({ action: `Reading ${path}`, response });
    if (!response.body) {
      throw new Error(`Reading ${path} returned no body.`);
    }
    return response.body;
  }

  return {
    commands: { run },
    files: {
      getInfo: async (path) => {
        const info = await sandbox.fs.stat(absolute(path));
        // Daytona describes a link itself, and reading it reads its target.
        if (!info.mode.startsWith('L')) {
          return { size: info.size };
        }
        const { stdout } = await run(`stat -L -c %s -- ${sh(absolute(path))}`);
        return { size: Number(stdout) };
      },
      makeDir: (path) => sandbox.fs.mkdir(absolute(path)),
      read,
      remove: (path) => sandbox.fs.remove(absolute(path), { recursive: true }),
      rename: (from, to) => sandbox.fs.move(absolute(from), absolute(to)),
      write: async (path, data, options) => {
        if (typeof data === 'string') {
          await sandbox.fs.writeText(absolute(path), data);
          return;
        }
        if (data instanceof ArrayBuffer) {
          await sandbox.fs.writeBytes(absolute(path), data);
          return;
        }
        const url = await sandbox.fs.presignedUploadUrl(absolute(path));
        const { body, contentType } = multipart(data);
        // Node's undici requires `duplex: 'half'` for a stream body, and the
        // DOM `RequestInit` type does not declare it.
        const request: RequestInit & { duplex: 'half' } = {
          body,
          duplex: 'half',
          headers: { 'content-type': contentType },
          method: 'POST',
          signal: options?.signal,
        };
        await assertOk({
          action: `Writing ${path}`,
          response: await fetch(url, request),
        });
      },
    },
    kill: () => sandbox.delete(),
    // Stopped rather than paused: a paused sandbox's memory is billed too.
    pause: () => sandbox.stop(),
    setTimeout: (timeoutMs) =>
      sandbox.updateLifecyclePolicy({
        timeoutSeconds: Math.ceil(timeoutMs / 1000),
      }),
  };
}
