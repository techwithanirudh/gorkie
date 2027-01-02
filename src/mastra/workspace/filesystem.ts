import { posix } from 'node:path';
import type {
  CopyOptions,
  FileContent,
  FileEntry,
  FileStat,
  ListOptions,
  ReadOptions,
  RemoveOptions,
  WriteOptions,
} from '@mastra/core/workspace';
import {
  MastraFilesystem,
  PermissionError,
  type ProviderStatus,
} from '@mastra/core/workspace';
import { sandbox as config, file as fileLimits } from '../config';
import { DaytonaFilesystem } from './daytona/filesystem';
import type { DaytonaSandbox } from './daytona/sandbox';

// A sandbox's disk resolves relative paths against "/", confines nothing, and
// reads a file whole. This keeps the tools inside the work directory and /tmp,
// and refuses reads that could exhaust host memory.
export class SandboxFilesystem extends MastraFilesystem {
  readonly basePath = config.workdir;
  readonly id: string;
  readonly name = 'SandboxFilesystem';
  readonly provider: string;
  status: ProviderStatus = 'ready';
  readonly #disk: DaytonaFilesystem;

  constructor(sandbox: DaytonaSandbox) {
    super({ name: 'SandboxFilesystem' });
    this.#disk = new DaytonaFilesystem(sandbox);
    this.id = this.#disk.id;
    this.provider = this.#disk.provider;
  }

  async readFile(
    path: string,
    options?: ReadOptions
  ): Promise<string | Buffer> {
    const filePath = this.resolve(path);
    const { size } = await this.#disk.stat(filePath);
    if (size > fileLimits.maxReadBytes) {
      throw new Error(
        `${path} is ${Math.round(size / 1_000_000)}MB, over the ${Math.round(fileLimits.maxReadBytes / 1_000_000)}MB read limit. Read a slice with execute_command (head, sed, tail) instead.`
      );
    }
    return this.#disk.readFile(filePath, options);
  }

  writeFile(
    path: string,
    content: FileContent,
    options?: WriteOptions
  ): Promise<void> {
    return this.#disk.writeFile(this.resolve(path), content, options);
  }

  appendFile(path: string, content: FileContent): Promise<void> {
    return this.#disk.appendFile(this.resolve(path), content);
  }

  deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    return this.#disk.deleteFile(this.resolve(path), options);
  }

  copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    return this.#disk.copyFile(this.resolve(src), this.resolve(dest), options);
  }

  moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    return this.#disk.moveFile(this.resolve(src), this.resolve(dest), options);
  }

  mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    return this.#disk.mkdir(this.resolve(path), options);
  }

  rmdir(path: string, options?: RemoveOptions): Promise<void> {
    return this.#disk.rmdir(this.resolve(path), options);
  }

  readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    return this.#disk.readdir(this.resolve(path), options);
  }

  exists(path: string): Promise<boolean> {
    return this.#disk.exists(this.resolve(path));
  }

  stat(path: string): Promise<FileStat> {
    return this.#disk.stat(this.resolve(path));
  }

  realpath(path: string): Promise<string> {
    return Promise.resolve(this.resolve(path));
  }

  getInstructions(): string {
    return `Filesystem tools read and write files inside the same sandbox used by shell commands. Relative paths resolve under ${this.basePath}; absolute paths must stay under ${this.basePath} or /tmp.`;
  }

  private resolve(path: string): string {
    const resolved = posix.resolve(this.basePath, path);
    if (
      ![this.basePath, '/tmp'].some(
        (root) => resolved === root || resolved.startsWith(`${root}/`)
      )
    ) {
      throw new PermissionError(path, 'access');
    }
    return resolved;
  }
}
