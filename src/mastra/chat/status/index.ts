import { posix } from 'node:path';
import {
  CHAT_CHANNEL_RENDER_CONTEXT_KEY,
  type TypingStatusFn,
} from '@mastra/core/channels';
import type { RequestContext } from '@mastra/core/request-context';
import { activity as config } from '../../config';
import {
  activitySchema,
  fallbackArgs,
  labelSchema,
  renderContext,
  subagentToolNames,
  transformSchema,
} from '../../types/progress';

// Slack clears an assistant status whenever a message lands in the thread, so
// the handlers re-apply the latest one while a turn is still running.
export const liveStatus = new Map<string, string>();

// The running turn's request context per Slack thread, so a stop can close its
// plan. A stop that lands in an input processor sends the channel's plan
// driver no abort chunk and skips both onAbort and processOutputResult, which
// left the plan spinning.
export const runContexts = new Map<string, RequestContext>();

export async function closeActivity(
  requestContext: RequestContext | undefined
): Promise<void> {
  await renderContext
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
  const activity = activitySchema.safeParse(chunk.metadata?.gorkieActivity);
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

// Tools we do not own (Mastra's workspace tools, MCP servers) carry no label,
// so they show their own description argument, title or name.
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
  const parsed = fallbackArgs.safeParse(args).data;
  if (parsed?.description) {
    return clean(parsed.description);
  }
  // Mastra's workspace skill tools carry no display transform of their own.
  if (name === 'skill' && parsed?.name) {
    return clean(`using the ${parsed.name} skill`);
  }
  if (name === 'skill_read' && parsed?.skillName) {
    return clean(
      `reading the ${parsed.skillName} skill${parsed.path ? `: ${posix.basename(parsed.path)}` : ''}`
    );
  }
  if (name === 'skill_search') {
    return clean(`searching skills${parsed?.query ? `: ${parsed.query}` : ''}`);
  }
  if (name === 'search_tools') {
    return clean(
      `looking for a tool${parsed?.query ? `: ${parsed.query}` : ''}`
    );
  }
  const target = parsed?.path ? posix.basename(parsed.path) : '';
  // Mastra's workspace and process tools and the GitHub SDK tools carry no
  // display transform, so they would otherwise show their raw tool name.
  const verbs: Record<string, string> = {
    read_file: 'reading',
    write_file: 'writing',
    edit_file: 'editing',
    delete_file: 'deleting',
    file_stat: 'checking',
    view_image: 'looking at',
    list_files: 'listing files in',
  };
  const verb = verbs[name.replace(/^mastra_workspace_/, '')];
  if (verb) {
    return clean(
      `${verb} ${target && target !== '.' ? target : 'the workspace'}`
    );
  }
  if (name === 'grep') {
    return clean(
      `searching files${parsed?.pattern ? ` for "${parsed.pattern}"` : ''}`
    );
  }
  if (name === 'get_process_output') {
    return 'checking a running command';
  }
  if (name === 'kill_process') {
    return 'stopping a command';
  }
  if (name.startsWith('github_')) {
    const repo =
      parsed?.owner && parsed.repo ? ` in ${parsed.owner}/${parsed.repo}` : '';
    return clean(`GitHub: ${name.slice(7).replace(/_/g, ' ')}${repo}`);
  }
  const readable = (title ?? name.replace(/^mastra_workspace_/, ''))
    .replace(/[_-]+/g, ' ')
    .trim();
  return clean(`${readable}${target && target !== '.' ? ` ${target}` : ''}`);
}

function displaySummary(transformed: unknown): string | null | undefined {
  const parsed = labelSchema.safeParse(transformed);
  if (!parsed.success) {
    return;
  }
  return parsed.data.summary === null ? null : clean(parsed.data.summary);
}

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
  const input = transformSchema.safeParse(tool).data?.transform?.display?.input;
  const label = input
    ? displaySummary(
        await input({
          target: 'display',
          phase: 'input-available',
          toolName,
          toolCallId: '',
          input: args,
        })
      )
    : undefined;
  return label === undefined ? fallbackLabel({ args, title, toolName }) : label;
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
    return [...actions, label].slice(-config.maxTools);
  }
  return [...actions.slice(0, -1), `${label} ×${Number(repeat?.[2] ?? 1) + 1}`];
}
