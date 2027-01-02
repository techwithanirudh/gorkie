import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { FileInfo, FileSystemService } from '@daytona/sdk/v2';
import {
  type CopyOptions,
  DirectoryNotEmptyError,
  DirectoryNotFoundError,
  type FileContent,
  type FileEntry,
  FileExistsError,
  FileNotFoundError,
  type FileStat,
  IsDirectoryError,
  type ListOptions,
  MastraFilesystem,
  NotDirectoryError,
  type ProviderStatus,
  type ReadOptions,
  type RemoveOptions,
  type WriteOptions,
} from '@mastra/core/workspace';
import { sh } from '../../lib/utils';
import { commandExitSchema } from '../../types';
import { hasCode } from './errors';
import type { DaytonaSandbox } from './sandbox';

// The deepest listing Daytona answers.
const maxListDepth = 32;
const existsExitCode = 73;

const isLink = ({ mode }: FileInfo): boolean => mode.startsWith('L');

function hasExtension({
  extension,
  name,
}: {
  extension: ListOptions['extension'];
  name: string;
}): boolean {
  const actual = posix.extname(name);
  return (
    !extension ||
    [extension]
      .flat()
      .some((wanted) => wanted === actual || `.${wanted}` === actual)
  );
}

// Takes absolute paths and confines nothing: SandboxFilesystem does both.
function pathError({ error, path }: { error: unknown; path: string }): unknown {
  if (hasCode(error, 'FILE_NOT_FOUND')) {
    return new FileNotFoundError(path);
  }
  if (hasCode(error, 'INVALID_FILE_PATH')) {
    return new IsDirectoryError(path);
  }
  return error;
}

export class DaytonaFilesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'DaytonaFilesystem';
  readonly provider = 'daytona';
  status: ProviderStatus = 'ready';
  readonly #sandbox: DaytonaSandbox;

  constructor(sandbox: DaytonaSandbox) {
    super({ name: 'DaytonaFilesystem' });
    this.id = `${sandbox.id}-filesystem`;
    this.#sandbox = sandbox;
  }

  async readFile(
    path: string,
    options?: ReadOptions
  ): Promise<string | Buffer> {
    try {
      const bytes = Buffer.from(await this.#files((fs) => fs.readBytes(path)));
      return options?.encoding ? bytes.toString(options.encoding) : bytes;
    } catch (error) {
      throw pathError({ error, path });
    }
  }

  async writeFile(
    path: string,
    content: FileContent,
    options?: WriteOptions
  ): Promise<void> {
    if (options?.recursive === false) {
      await this.#assertDirectory(posix.dirname(path));
    }
    if (options?.overwrite === false && (await this.exists(path))) {
      throw new FileExistsError(path);
    }
    try {
      await this.#files((fs) => fs.writeBytes(path, Buffer.from(content)));
    } catch (error) {
      throw pathError({ error, path });
    }
  }

  async appendFile(path: string, content: FileContent): Promise<void> {
    const addition = `/tmp/.append-${randomUUID()}`;
    await this.writeFile(addition, content);
    await this.#run(
      `mkdir -p ${sh(posix.dirname(path))} && cat ${addition} >> ${sh(path)}; status=$?; rm -f ${addition}; exit $status`
    );
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    const info = await this.#entry(path);
    if (!info) {
      if (options?.force) {
        return;
      }
      throw new FileNotFoundError(path);
    }
    if (info.isDir) {
      throw new IsDirectoryError(path);
    }
    await this.#files((fs) => fs.remove(path));
  }

  async copyFile(
    src: string,
    dest: string,
    options?: CopyOptions
  ): Promise<void> {
    const source = await this.stat(src);
    if (source.type === 'directory' && !options?.recursive) {
      throw new IsDirectoryError(src);
    }
    await this.#place({
      command:
        source.type === 'directory'
          ? `mkdir -p ${sh(dest)} && cp -RP ${sh(src)}/. ${sh(dest)}/`
          : `cp -T ${sh(src)} ${sh(dest)}`,
      dest,
      overwrite: options?.overwrite,
    });
  }

  async moveFile(
    src: string,
    dest: string,
    options?: CopyOptions
  ): Promise<void> {
    if (!(await this.#entry(src))) {
      throw new FileNotFoundError(src);
    }
    await this.#place({
      command: `mv -T ${sh(src)} ${sh(dest)}`,
      dest,
      overwrite: options?.overwrite,
    });
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    if (options?.recursive === false) {
      await this.#assertDirectory(posix.dirname(path));
    }
    const existing = await this.#info(path);
    if (existing && !existing.isDir) {
      throw new FileExistsError(path);
    }
    await this.#files((fs) => fs.mkdir(path));
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    const info = await this.#info(path);
    if (!info) {
      if (options?.force) {
        return;
      }
      throw new DirectoryNotFoundError(path);
    }
    if (!info.isDir) {
      throw new NotDirectoryError(path);
    }
    if (!options?.recursive && (await this.readdir(path)).length > 0) {
      throw new DirectoryNotEmptyError(path);
    }
    await this.#files((fs) => fs.remove(path, { recursive: true }));
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    await this.#assertDirectory(path);
    const depth = options?.recursive
      ? Math.min((options.maxDepth ?? maxListDepth) + 1, maxListDepth)
      : 1;
    const { items } = await this.#files((fs) => fs.list(path, { depth }));
    return items.flatMap((info): FileEntry[] => {
      const name = posix.relative(path, info.path);
      if (info.isDir) {
        return [{ name, type: 'directory' }];
      }
      if (!hasExtension({ extension: options?.extension, name })) {
        return [];
      }
      return [
        isLink(info)
          ? { isSymlink: true, name, type: 'file' }
          : { name, size: info.size, type: 'file' },
      ];
    });
  }

  async exists(path: string): Promise<boolean> {
    return (await this.#info(path)) !== undefined;
  }

  async stat(path: string): Promise<FileStat> {
    const info = await this.#info(path);
    if (!info) {
      throw new FileNotFoundError(path);
    }
    const modifiedAt = new Date(info.modifiedAt);
    return {
      createdAt: modifiedAt,
      modifiedAt,
      name: posix.basename(path),
      path,
      size: info.isDir ? 0 : info.size,
      type: info.isDir ? 'directory' : 'file',
    };
  }

  async #files<T>(work: (fs: FileSystemService) => Promise<T>): Promise<T> {
    await this.#sandbox.ensureRunning();
    return await this.#sandbox.retryOnDead(() =>
      work(this.#sandbox.daytona.fs)
    );
  }

  async #run(command: string): Promise<string> {
    await this.#sandbox.ensureRunning();
    const { stdout } = await this.#sandbox.retryOnDead(() =>
      this.#sandbox.vm.commands.run(command)
    );
    return stdout;
  }

  // The entry itself, so a link and not what it points to.
  async #entry(path: string): Promise<FileInfo | undefined> {
    try {
      return await this.#files((fs) => fs.stat(path));
    } catch (error) {
      if (hasCode(error, 'FILE_NOT_FOUND')) {
        return;
      }
      throw error;
    }
  }

  async #info(path: string): Promise<FileInfo | undefined> {
    const info = await this.#entry(path);
    if (!(info && isLink(info))) {
      return info;
    }
    const target = await this.#run(`readlink -m -- ${sh(path)}`);
    return await this.#entry(target.trimEnd());
  }

  async #assertDirectory(path: string): Promise<void> {
    const info = await this.#info(path);
    if (!info) {
      throw new DirectoryNotFoundError(path);
    }
    if (!info.isDir) {
      throw new NotDirectoryError(path);
    }
  }

  async #place({
    command,
    dest,
    overwrite,
  }: {
    command: string;
    dest: string;
    overwrite?: boolean;
  }): Promise<void> {
    const guard =
      overwrite === false
        ? `if [ -e ${sh(dest)} ] || [ -L ${sh(dest)} ]; then exit ${existsExitCode}; fi; `
        : '';
    try {
      await this.#run(
        `${guard}mkdir -p ${sh(posix.dirname(dest))} && ${command}`
      );
    } catch (error) {
      const { data } = commandExitSchema.safeParse(error);
      throw data?.exitCode === existsExitCode
        ? new FileExistsError(dest)
        : error;
    }
  }
}
