import { posix } from 'node:path';
import {
  CHAT_CHANNEL_RENDER_CONTEXT_KEY,
  type TypingStatusFn,
} from '@mastra/core/channels';
import type { RequestContext } from '@mastra/core/request-context';
import type { ToolPayloadTransformFunction } from '@mastra/core/tools';
import { z } from 'zod';
import { activity as config } from '../../config';
import { activitySchema, subagentToolNames } from '../../types/progress';

function functionSchema<T>() {
  return z.custom<T>((value) => typeof value === 'function');
}

// The running turn per Slack thread. Slack clears an assistant status whenever
// a message lands in the thread, so the handlers re-apply the latest one. The
// request context lets a stop close the plan: a stop that lands in an input
// processor sends the channel's plan driver no abort chunk and skips both
// onAbort and processOutputResult, which left the plan spinning.
export const liveRuns = new Map<
  string,
  { context: RequestContext; status: string }
>();

export async function closeActivity(
  requestContext: RequestContext | undefined
): Promise<void> {
  await z
    .looseObject({
      abortActivity: functionSchema<() => Promise<void>>().optional(),
    })
    .safeParse(requestContext?.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY))
    .data?.abortActivity?.();
}

// Slack caps an assistant status at 50 characters.
export function statusText(text: string): string {
  return `is ${text
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 50 - 'is …'.length)}…`;
}

export const status: TypingStatusFn = (chunk) => {
  const activity = activitySchema.safeParse(chunk.metadata?.['gorkieActivity']);
  if (
    activity.success &&
    chunk.type !== 'finish' &&
    chunk.type !== 'error' &&
    chunk.type !== 'abort'
  ) {
    return statusText(activity.data.status);
  }
  return false;
};

function clean(text: string): string {
  return text
    .replace(/[\p{Cc}<>`*|]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, config.maxTitleChars);
}

const fallbackArgs = z.looseObject({
  description: z.string().optional(),
  name: z.string().optional(),
  owner: z.string().optional(),
  path: z.string().optional(),
  pattern: z.string().optional(),
  repo: z.string().optional(),
  query: z.string().optional(),
  skillName: z.string().optional(),
});

type FallbackArgs = z.infer<typeof fallbackArgs>;

// Mastra's workspace skill and process tools carry no display transform of
// their own, so they would otherwise show their raw tool name.
const namedLabels: Record<string, (args: FallbackArgs) => string | undefined> =
  {
    skill: ({ name }) => (name ? `using the ${name} skill` : undefined),
    skill_read: ({ path, skillName }) =>
      skillName
        ? `reading the ${skillName} skill${path ? `: ${posix.basename(path)}` : ''}`
        : undefined,
    skill_search: ({ query }) => `searching skills${query ? `: ${query}` : ''}`,
    search_tools: ({ query }) =>
      `looking for a tool${query ? `: ${query}` : ''}`,
    grep: ({ pattern }) =>
      `searching files${pattern ? ` for "${pattern}"` : ''}`,
    get_process_output: () => 'checking a running command',
    kill_process: () => 'stopping a command',
  };

const fileVerbs: Record<string, string> = {
  read_file: 'reading',
  write_file: 'writing',
  edit_file: 'editing',
  delete_file: 'deleting',
  file_stat: 'checking',
  view_image: 'looking at',
  list_files: 'listing files in',
};

// Tools we do not own (Mastra's workspace tools, MCP servers, the GitHub SDK
// tools) carry no label, so they show their own description argument, title
// or name.
function fallbackLabel({
  args,
  title,
  toolName,
}: {
  args: unknown;
  title?: string;
  toolName: string;
}): string | null {
  const owner = subagentToolNames.find((agent) =>
    toolName.startsWith(`${agent}_`)
  );
  const name = owner ? toolName.slice(owner.length + 1) : toolName;
  if (name === 'ask_user') {
    return null;
  }
  const parsed = fallbackArgs.safeParse(args).data ?? {};
  const base = parsed.path ? posix.basename(parsed.path) : '';
  const target = base === '.' ? '' : base;
  const workspaceName = name.replace(/^mastra_workspace_/, '');
  const verb = fileVerbs[workspaceName];
  const repo =
    parsed.owner && parsed.repo ? ` in ${parsed.owner}/${parsed.repo}` : '';
  return clean(
    parsed.description ||
      namedLabels[name]?.(parsed) ||
      (verb && `${verb} ${target || 'the workspace'}`) ||
      (name.startsWith('github_') &&
        `GitHub: ${name.slice(7).replace(/_/g, ' ')}${repo}`) ||
      `${(title ?? workspaceName).replace(/[_-]+/g, ' ').trim()}${target ? ` ${target}` : ''}`
  );
}

const displayInput = z.looseObject({
  transform: z
    .looseObject({
      display: z
        .looseObject({
          input: functionSchema<ToolPayloadTransformFunction>().optional(),
        })
        .optional(),
    })
    .optional(),
});

// Mastra attaches a tool's display transform to a later copy of the call
// chunk than output processors and background-task streams receive (their
// `metadata` is null), so the label is computed here from the tool itself.
export async function toolLabel({
  args,
  title,
  tool,
  toolName,
}: {
  args: unknown;
  title?: string;
  tool: unknown;
  toolName: string;
}): Promise<string | null> {
  const input = displayInput.safeParse(tool).data?.transform?.display?.input;
  const label = z.object({ summary: z.string().nullable() }).safeParse(
    await input?.({
      target: 'display',
      phase: 'input-available',
      toolName,
      toolCallId: '',
      input: args,
    })
  );
  if (!label.success) {
    return fallbackLabel({ args, title, toolName });
  }
  return label.data.summary === null ? null : clean(label.data.summary);
}

export function addAction({
  actions,
  label,
}: {
  actions: string[];
  label: string;
}): string[] {
  const last = actions.at(-1);
  const repeat = last?.match(/^(.*) ×(\d+)$/);
  if ((repeat?.[1] ?? last) !== label) {
    // The newest 32 actions; a long run would otherwise grow the plan row.
    return [...actions, label].slice(-32);
  }
  return [...actions.slice(0, -1), `${label} ×${Number(repeat?.[2] ?? 1) + 1}`];
}
