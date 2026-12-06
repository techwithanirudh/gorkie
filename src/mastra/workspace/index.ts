import { existsSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequestContext } from '@mastra/core/request-context';
import {
  LocalSkillSource,
  WORKSPACE_TOOLS,
  Workspace,
} from '@mastra/core/workspace';
import { E2BSandbox } from '@mastra/e2b';
import { sandbox as config } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { E2BFilesystem } from './filesystem';
import { createSandbox } from './sandbox';

// The names the model sees. Code mode exposes these, without the process
// tools, to programs as external_<name>.
const codeModeNames = {
  readFile: 'read_file',
  writeFile: 'write_file',
  editFile: 'edit_file',
  listFiles: 'list_files',
  grep: 'grep',
  deleteFile: 'delete_file',
  fileStat: 'file_stat',
  executeCommand: 'execute_command',
} as const;

export const toolNames = {
  ...codeModeNames,
  getProcessOutput: 'get_process_output',
  killProcess: 'kill_process',
} as const;

export const codeModeToolNames = new Set<string>(Object.values(codeModeNames));
export const workspaceToolNames = new Set<string>(Object.values(toolNames));

export function sandboxPath(...parts: string[]): string {
  return posix.join(config.workdir, ...parts);
}

const reached = new WeakSet<RequestContext>();

export function usedSandbox(requestContext: RequestContext): boolean {
  return reached.has(requestContext);
}

export async function requireSandbox(
  requestContext: RequestContext
): Promise<E2BSandbox> {
  if (!channelContext(requestContext).threadId) {
    throw new Error(
      'No Slack thread bound for this run, so a sandbox tool cannot run here.'
    );
  }
  const sandbox = await getSandbox(requestContext);
  await sandbox.ensureRunning();
  return sandbox;
}

export async function getSandbox(
  requestContext: RequestContext
): Promise<E2BSandbox> {
  const sandbox = await workspace.resolveSandbox({ requestContext });
  // The resolver below only ever builds an E2BSandbox.
  if (!(sandbox instanceof E2BSandbox)) {
    throw new Error('No sandbox available.');
  }
  reached.add(requestContext);
  return sandbox;
}

// Mastra skips the `sandbox` output processor on an aborted or thrown turn, so
// `onAbort`/`onError` call this too, or the sandbox stays live until its own
// timeout.
export async function pauseSandbox(
  requestContext: RequestContext
): Promise<void> {
  if (!usedSandbox(requestContext)) {
    return;
  }
  try {
    const sandbox = await getSandbox(requestContext);
    await sandbox.retryOnDead(() => sandbox.e2b.pause());
  } catch (error) {
    logger.debug('[sandbox] failed to pause', { error });
  }
  const { threadId } = channelContext(requestContext);
  if (threadId) {
    workspace.clearSandboxCache(threadId);
  }
}

// The dev server and the built bundle run from different directories.
export const skillsPath =
  [
    resolve(process.cwd(), 'workspace/skills'),
    resolve(process.cwd(), '../../../workspace/skills'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../workspace/skills'),
  ].find(existsSync) ?? resolve(process.cwd(), 'workspace/skills');

export const workspace: Workspace = new Workspace({
  id: 'main-workspace',
  name: 'Workspace',
  sandbox: ({ requestContext }) => {
    const { threadId } = channelContext(requestContext);
    // Mastra can resolve workspace instructions before a thread is bound, and
    // a scheduled or idle wake may arrive without channel context. Throwing
    // here fails the turn on every fallback model.
    return createSandbox(threadId ?? '__unscoped__');
  },
  filesystem: async ({ requestContext }) =>
    new E2BFilesystem({ sandbox: await getSandbox(requestContext) }),
  sandboxCacheKey: ({ requestContext }) =>
    channelContext(requestContext).threadId ?? '__unscoped__',
  skillSource: new LocalSkillSource({ basePath: skillsPath }),
  skills: ['.'],
  tools: {
    [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: {
      name: toolNames.readFile,
      // read_file types media by extension, so a mislabeled file becomes a bad
      // image part. Images go through view_image, which types by bytes.
      mediaTypes: ['application/pdf'],
      // A PDF inlined whole is tokenized as text and can overflow the context.
      maxMediaBytes: 2 * 1024 * 1024,
    },
    // No requireReadBeforeWrite: Mastra clears the read mark after every
    // write, so any second write or edit of the same file failed, and shell
    // reads never count. edit_file still needs old_string to match.
    [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: { name: toolNames.writeFile },
    [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: { name: toolNames.editFile },
    [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: { name: toolNames.listFiles },
    [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: { name: toolNames.deleteFile },
    [WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT]: { name: toolNames.fileStat },
    [WORKSPACE_TOOLS.FILESYSTEM.MKDIR]: { enabled: false },
    [WORKSPACE_TOOLS.FILESYSTEM.GREP]: { name: toolNames.grep },
    [WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT]: { enabled: false },
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
      name: toolNames.executeCommand,
      // Mastra defaults this to the agent's abort signal, which kills every
      // `background: true` process when the turn ends.
      backgroundProcesses: { abortSignal: false },
      requireDescription: true,
    },
    [WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]: {
      name: toolNames.getProcessOutput,
    },
    [WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS]: { name: toolNames.killProcess },
    [WORKSPACE_TOOLS.LSP.LSP_INSPECT]: { enabled: false },
  },
});
