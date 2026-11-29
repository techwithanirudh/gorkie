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
import { PermissionError } from '@mastra/core/workspace';
import { type E2BSandbox, E2BSandboxFilesystem } from '@mastra/e2b';
import { sandbox as config, file as fileLimits } from '../config';

// Mastra's E2B filesystem resolves relative paths against "/", confines
// nothing, and reads a file whole. This keeps the tools inside the work
// directory and /tmp, and refuses reads that could exhaust host memory.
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

  override writeFile(
    path: string,
    content: FileContent,
    options?: WriteOptions
  ): Promise<void> {
    return super.writeFile(this.resolve(path), content, options);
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
    return `Filesystem tools read and write files inside the same E2B sandbox used by shell commands. Relative paths resolve under ${this.basePath}; absolute paths must stay under ${this.basePath} or /tmp.`;
  }

  private resolve(path: string): string {
    const resolved = posix.resolve(this.basePath, path);
    // /tmp too, since the shell and view_image already reach it and scripts
    // routinely write there.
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
