import type { RequestContext } from '@mastra/core/request-context';
import type { ToolPayloadTransform } from '@mastra/core/tools';
import { channelContext } from './context';

type Summary<TInput> =
  | string
  | null
  | ((input: TInput | undefined) => string | null | Promise<string | null>);

// Plan-row label shown in Slack. null hides the call from the plan.
export function display<TInput = Record<string, unknown>>(
  summary: Summary<TInput>
): ToolPayloadTransform<TInput> {
  return {
    display: {
      input: async ({ input }) => ({
        summary: typeof summary === 'function' ? await summary(input) : summary,
      }),
    },
  };
}

export interface SlackTurn {
  channelId: string;
  isDM: boolean;
  messageId: string | undefined;
  threadId: string;
  userId: string;
  userName: string | undefined;
}

// For tools that already throw when the run has no Slack conversation.
export function slackTurn(
  requestContext: RequestContext | undefined
): SlackTurn {
  const { channelId, isDM, messageId, threadId, userId, userName } =
    channelContext(requestContext);
  if (!(channelId && threadId && userId)) {
    throw new Error('This only works inside a Slack conversation.');
  }
  return {
    channelId,
    isDM: isDM === true,
    messageId,
    threadId,
    userId,
    userName,
  };
}
