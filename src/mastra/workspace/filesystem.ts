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
  FileNotFoundError,
  PermissionError,
  StaleFileError,
} from '@mastra/core/workspace';
import { type E2BSandbox, E2BSandboxFilesystem } from '@mastra/e2b';
import { sandbox as config, file as fileLimits } from '../config';

// Mastra's E2B filesystem resolves relative paths against "/" and confines
// nothing, reads a file whole, and ignores expectedMtime. This keeps the tools
// inside the work directory, refuses reads that could exhaust host memory, and
// keeps edit_file's stale-write check.
export class E2BFilesystem extends E2BSandboxFilesystem {
  readonly basePath: string;

  constructor({
    basePath = config.workdir,
    sandbox,
  }: {
    basePath?: string;
    sandbox: E2BSandbox;
  }) {
    super(sandbox);
    this.basePath = posix.normalize(basePath);
  }

  override async readFile(
    path: string,
    options?: ReadOptions
  ): Promise<string | Buffer> {
    const filePath = this.resolve(path);
    const { size } = await super.stat(filePath);
    if (size > fileLimits.maxReadBytes) {
      throw new Error(
        `${path} is ${Math.round(size / 1_000_000)}MB, over the ${Math.round(fileLimits.maxReadBytes / 1_000_000)}MB read limit. Read a slice with execute_command (head, sed, tail) instead.`
      );
    }
    return super.readFile(filePath, options);
  }

  override async writeFile(
    path: string,
    content: FileContent,
    options?: WriteOptions
  ): Promise<void> {
    const filePath = this.resolve(path);
    const { expectedMtime } = options ?? {};
    if (expectedMtime) {
      const modifiedAt = await super.stat(filePath).then(
        (current) => current.modifiedAt,
        (error: unknown) => {
          if (error instanceof FileNotFoundError) {
            return;
          }
          throw error;
        }
      );
      if (modifiedAt && modifiedAt.getTime() !== expectedMtime.getTime()) {
        throw new StaleFileError(path, expectedMtime, modifiedAt);
      }
    }
    return super.writeFile(filePath, content, options);
  }

  override appendFile(path: string, content: FileContent): Promise<void> {
    return super.appendFile(this.resolve(path), content);
  }

  override deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    return super.deleteFile(this.resolve(path), options);
  }

  override copyFile(
    src: string,
    dest: string,
    options?: CopyOptions
  ): Promise<void> {
    return super.copyFile(this.resolve(src), this.resolve(dest), options);
  }

  override moveFile(
    src: string,
    dest: string,
    options?: CopyOptions
  ): Promise<void> {
    return super.moveFile(this.resolve(src), this.resolve(dest), options);
  }

  override mkdir(
    path: string,
    options?: { recursive?: boolean }
  ): Promise<void> {
    return super.mkdir(this.resolve(path), options);
  }

  override rmdir(path: string, options?: RemoveOptions): Promise<void> {
    return super.rmdir(this.resolve(path), options);
  }

  override readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    return super.readdir(this.resolve(path), options);
  }

  override exists(path: string): Promise<boolean> {
    return super.exists(this.resolve(path));
  }

  override stat(path: string): Promise<FileStat> {
    return super.stat(this.resolve(path));
  }

  realpath(path: string): Promise<string> {
    return Promise.resolve(this.resolve(path));
  }

  getInstructions(): string {
    return `Filesystem tools read and write files inside the same E2B sandbox used by shell commands. Relative paths resolve under ${this.basePath}; absolute paths must stay under ${this.basePath}.`;
  }

  private resolve(path: string): string {
    const resolved = posix.resolve(this.basePath, path);
    if (
      !(resolved === this.basePath || resolved.startsWith(`${this.basePath}/`))
    ) {
      throw new PermissionError(path, 'access');
    }
    return resolved;
  }
}
