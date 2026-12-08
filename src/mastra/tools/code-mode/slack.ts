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
import { codeTools } from '../toolsets';

// The orchestrator's programs also reach this thread's sandbox files and shell;
// research's reach Slack and the documentation MCP tools only.
export type CodeModeKind = 'orchestrator' | 'research';

const transport = new E2BCodeModeTransport();

const timedOut = z.object({
  success: z.literal(false),
  logs: z.array(z.string()).optional(),
  error: z.object({
    message: z.string().startsWith('Code Mode execution timed out'),
  }),
});

async function kindTools({
  kind,
  requestContext,
  slackCodeTools,
}: {
  kind: CodeModeKind;
  requestContext?: RequestContext;
  slackCodeTools: ToolsInput;
}): Promise<ToolsInput> {
  if (kind === 'research') {
    return slackCodeTools;
  }
  const sandboxTools = Object.entries(await workspaceTools(requestContext));
  return {
    ...slackCodeTools,
    ...Object.fromEntries(
      sandboxTools.filter(([name]) => codeModeToolNames.has(name))
    ),
  };
}

function capResult(outcome: unknown): unknown {
  const size = JSON.stringify(outcome ?? null)?.length ?? 0;
  if (size <= 60_000) {
    return outcome;
  }
  return {
    success: false,
    error: {
      message: `The program returned ${size} characters, over the 60000 limit, so nothing was kept. Return a summary computed inside the program (counts, the few records that matter, a written answer) rather than the rows you read, or write the full data to a file and return its path.`,
      name: 'ResultTooLarge',
    },
  };
}

async function createCodeModeInstance(kind: CodeModeKind) {
  const mcp = await mcpTools();
  const slackCodeTools = { ...mcp.tools, ...codeTools };
  const modeConfig = {
    id: 'slack',
    timeout: sandboxConfig.codeModeTimeoutMs,
    tools: await kindTools({ kind, slackCodeTools }),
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
    const runTools = await kindTools({
      kind,
      requestContext: context.requestContext,
      slackCodeTools,
    });

    const { execute } = createCodeModeTool(
      { ...modeConfig, sandbox, tools: runTools },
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

const instances = new Map<CodeModeKind, Promise<CodeModeInstance>>();

export function codeMode(kind: CodeModeKind): Promise<CodeModeInstance> {
  const existing = instances.get(kind);
  if (existing) {
    return existing;
  }
  // An instance built from a failed MCP listing, or one that failed to build,
  // is not kept, so the next turn builds it again.
  const started = createCodeModeInstance(kind).then(({ complete, mode }) => {
    if (!complete) {
      instances.delete(kind);
    }
    return mode;
  });
  started.catch(() => instances.delete(kind));
  instances.set(kind, started);
  return started;
}

export async function codeModeSystemPrompt(
  kind: CodeModeKind
): Promise<string> {
  return codeModePrompt({
    instructions: (await codeMode(kind)).instructions,
    kind,
  });
}
