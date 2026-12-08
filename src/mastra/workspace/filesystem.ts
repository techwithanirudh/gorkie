import { posix } from 'node:path';
import { PermissionError } from '@mastra/core/workspace';
import { type E2BSandbox, E2BSandboxFilesystem } from '@mastra/e2b';
import { sandbox as config, file as fileLimits } from '../config';

type Args<K extends keyof E2BSandboxFilesystem> =
  E2BSandboxFilesystem[K] extends (...args: infer A) => unknown ? A : never;

// Mastra's E2B filesystem resolves relative paths against "/", confines
// nothing, and reads a file whole. This keeps the tools inside the work
// directory and /tmp, and refuses reads that could exhaust host memory.
export class E2BFilesystem extends E2BSandboxFilesystem {
  readonly basePath = config.workdir;

  constructor({ sandbox }: { sandbox: E2BSandbox }) {
    super(sandbox);
  }

  override async readFile(...[path, options]: Args<'readFile'>) {
    const filePath = this.resolve(path);
    const { size } = await super.stat(filePath);
    if (size > fileLimits.maxReadBytes) {
      throw new Error(
        `${path} is ${Math.round(size / 1_000_000)}MB, over the ${Math.round(fileLimits.maxReadBytes / 1_000_000)}MB read limit. Read a slice with execute_command (head, sed, tail) instead.`
      );
    }
    return super.readFile(filePath, options);
  }

  override writeFile(...[path, ...rest]: Args<'writeFile'>) {
    return super.writeFile(this.resolve(path), ...rest);
  }

  override appendFile(...[path, ...rest]: Args<'appendFile'>) {
    return super.appendFile(this.resolve(path), ...rest);
  }

  override deleteFile(...[path, ...rest]: Args<'deleteFile'>) {
    return super.deleteFile(this.resolve(path), ...rest);
  }

  override copyFile(...[src, dest, options]: Args<'copyFile'>) {
    return super.copyFile(this.resolve(src), this.resolve(dest), options);
  }

  override moveFile(...[src, dest, options]: Args<'moveFile'>) {
    return super.moveFile(this.resolve(src), this.resolve(dest), options);
  }

  override mkdir(...[path, ...rest]: Args<'mkdir'>) {
    return super.mkdir(this.resolve(path), ...rest);
  }

  override rmdir(...[path, ...rest]: Args<'rmdir'>) {
    return super.rmdir(this.resolve(path), ...rest);
  }

  override readdir(...[path, ...rest]: Args<'readdir'>) {
    return super.readdir(this.resolve(path), ...rest);
  }

  override exists(path: string) {
    return super.exists(this.resolve(path));
  }

  override stat(path: string) {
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
