import type { ToolsInput } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { createCodeMode, createCodeModeTool } from '@mastra/core/tools';
import { E2BCodeModeTransport } from '@mastra/e2b';
import { z } from 'zod';
import { toolLabel } from '../../chat/status';
import { sandbox as sandboxConfig } from '../../config';
import { mcpTools } from '../../mcp';
import { codeModePrompt } from '../../prompts/features/code-mode';
import { workDescriptionSchema } from '../../types/progress';
import { codeModeToolNames, requireSandbox } from '../../workspace';
import { workspaceTools } from '../../workspace/tools';
import { canvasTools } from '../canvas';
import { slackTools } from '../slack';

const transport = new E2BCodeModeTransport();

function codeTools(mcp: Awaited<ReturnType<typeof mcpTools>>['tools']) {
  return {
    ...mcp,
    search_slack: slackTools.search_slack,
    read_conversation_history: slackTools.read_conversation_history,
    list_threads: slackTools.list_threads,
    call_slack_api: slackTools.call_slack_api,
    get_user: slackTools.get_user,
    get_channel_info: slackTools.get_channel_info,
    get_permalink: slackTools.get_permalink,
    get_slack_file: slackTools.get_slack_file,
    summarize_thread: slackTools.summarize_thread,
    list_canvases: canvasTools.list_canvases,
    read_canvas: canvasTools.read_canvas,
    lookup_canvas_sections: canvasTools.lookup_canvas_sections,
  };
}

async function getSandboxTools(
  requestContext?: RequestContext
): Promise<ToolsInput> {
  const tools = await workspaceTools(requestContext);
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => codeModeToolNames.has(name))
  );
}

const RESULT_LIMIT = 60_000;

function capResult(outcome: unknown): unknown {
  const size = JSON.stringify(outcome ?? null)?.length ?? 0;
  if (size <= RESULT_LIMIT) {
    return outcome;
  }
  return {
    success: false,
    error: {
      message: `The program returned ${size} characters, over the ${RESULT_LIMIT} limit, so nothing was kept. Return a summary computed inside the program (counts, the few records that matter, a written answer) rather than the rows you read, or write the full data to a file and return its path.`,
      name: 'ResultTooLarge',
    },
  };
}

async function createCodeModeInstance({
  workspaceAccess,
}: {
  workspaceAccess: boolean;
}) {
  const mcp = await mcpTools();
  const slackCodeTools = codeTools(mcp.tools);
  const tools = workspaceAccess
    ? { ...slackCodeTools, ...(await getSandboxTools()) }
    : slackCodeTools;
  const modeConfig = {
    id: 'slack',
    timeout: sandboxConfig.executionTimeout,
    tools,
  };
  const mode = createCodeMode(modeConfig, transport);

  if (!(mode.tool.inputSchema instanceof z.ZodObject)) {
    throw new Error('Described work tools must expose an object input schema.');
  }
  mode.tool.inputSchema = mode.tool.inputSchema.extend({
    description: workDescriptionSchema,
  });

  mode.tool.execute = async (input, context) => {
    if (!context?.requestContext) {
      throw new Error('No request context available for Slack code mode.');
    }
    const sandbox = await requireSandbox(context.requestContext);

    let coveredAction = await toolLabel({
      args: input,
      tool: mode.tool,
      toolName: 'slack',
    });
    const runTools: ToolsInput = workspaceAccess
      ? {
          ...slackCodeTools,
          ...(await getSandboxTools(context.requestContext)),
        }
      : slackCodeTools;

    const { execute } = createCodeModeTool(
      {
        ...modeConfig,
        sandbox,
        tools: runTools,
      },
      {
        run: (options) =>
          transport.run({
            ...options,
            dispatch: async (toolName, args) => {
              const status = await toolLabel({
                args,
                tool: runTools[toolName],
                toolName,
              });
              if (status === coveredAction) {
                coveredAction = null;
              } else if (status) {
                await context.writer?.custom({
                  type: 'data-code-mode-activity',
                  data: { status },
                });
              }
              return options.dispatch(toolName, args);
            },
          }),
      }
    );
    if (!execute) {
      throw new Error('Slack code mode is not executable.');
    }
    return capResult(await execute(input, context));
  };

  return { complete: mcp.complete, mode };
}

type CodeModeInstance = Awaited<
  ReturnType<typeof createCodeModeInstance>
>['mode'];

const instances = new Map<string, Promise<CodeModeInstance>>();

export function codeMode({
  files,
}: {
  files: boolean;
}): Promise<CodeModeInstance> {
  const key = files ? 'workspace' : 'slack';
  const existing = instances.get(key);
  if (existing) {
    return existing;
  }
  // An instance built from a failed MCP listing, or one that failed to build,
  // is not kept, so the next turn builds it again.
  const started = createCodeModeInstance({ workspaceAccess: files }).then(
    ({ complete, mode }) => {
      if (!complete) {
        instances.delete(key);
      }
      return mode;
    }
  );
  started.catch(() => instances.delete(key));
  instances.set(key, started);
  return started;
}

export async function codeModeSystemPrompt({
  files,
}: {
  files: boolean;
}): Promise<string> {
  return codeModePrompt({
    instructions: (await codeMode({ files })).instructions,
    files,
  });
}
