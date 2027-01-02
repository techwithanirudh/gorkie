import type { ToolsInput } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { createCodeMode, createCodeModeTool } from '@mastra/core/tools';
import { E2BCodeModeTransport } from '@mastra/e2b';
import { z } from 'zod';
import { env } from '@/env';
import { toolLabel } from '../../chat/status';
import { sandbox as sandboxConfig } from '../../config';
import { mcpTools } from '../../mcp';
import { codeModePrompt } from '../../prompts/features/code-mode';
import { workDescriptionSchema } from '../../types/progress';
import { codeModeToolNames, requireSandbox } from '../../workspace';
import { DaytonaCodeModeTransport } from '../../workspace/daytona/code-mode';
import { workspaceTools } from '../../workspace/tools';
import { codeTools } from '../toolsets';

const transport =
  env.SANDBOX_PROVIDER === 'daytona'
    ? new DaytonaCodeModeTransport()
    : new E2BCodeModeTransport();

async function getSandboxTools(
  requestContext?: RequestContext
): Promise<ToolsInput> {
  const tools = await workspaceTools(requestContext);
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => codeModeToolNames.has(name))
  );
}

const timedOut = z.object({
  success: z.literal(false),
  logs: z.array(z.string()).optional(),
  error: z.object({
    message: z.string().startsWith('Code Mode execution timed out'),
  }),
});

function capResult(outcome: object): object {
  if (JSON.stringify(outcome).length <= 60_000) {
    return outcome;
  }
  // Long logs must not hide a short result or the program's real error.
  const withoutLogs = {
    ...outcome,
    logs: ['Logs dropped: the output was over the 60000 character limit.'],
  };
  const size = JSON.stringify(withoutLogs).length;
  if (size <= 60_000) {
    return withoutLogs;
  }
  return {
    success: false,
    error: {
      message: `The program returned ${size} characters, over the 60000 limit, so nothing was kept. Return a summary computed inside the program (counts, the few records that matter, a written answer) rather than the rows you read, or write the full data to a file and return its path.`,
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
  const slackCodeTools = { ...mcp.tools, ...codeTools };
  const tools = workspaceAccess
    ? { ...slackCodeTools, ...(await getSandboxTools()) }
    : slackCodeTools;
  const modeConfig = {
    id: 'slack',
    timeout: sandboxConfig.codeModeTimeoutMs,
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
    const outcome = await execute(input, context);
    const timeout = timedOut.safeParse(outcome).data;
    if (!timeout) {
      return capResult(outcome);
    }
    return capResult({
      success: false,
      logs: timeout.logs,
      error: {
        message: `The program ran past the ${sandboxConfig.codeModeTimeoutMs / 60_000} minute limit and was stopped before returning a result. Do not run it again as is. Narrow it first: fewer channels, a shorter date range or fewer pages, or split the scan into smaller programs that each return a summary.`,
        name: 'TimeoutError',
      },
    });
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
