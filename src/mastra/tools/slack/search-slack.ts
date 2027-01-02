import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { WebAPIHTTPError, WebAPIRequestError, WebClient } from '@slack/web-api';
import { LRUCache } from 'lru-cache';
import pLimit from 'p-limit';
import { z } from 'zod';
import { env } from '@/env';
import { slack } from '../../chat/client';
import { isIgnoredText } from '../../chat/message';
import { slackSearch } from '../../config';
import { channelContext, searchAllowed } from '../../lib/context';
import { chatChannelId, rawId } from '../../lib/ids';
import { slackWebLogger } from '../../lib/logger/slack';
import { spendSearch, spendSlackCall } from '../../lib/slack-budget';
import { slackError } from '../../lib/slack-error';
import {
  assertSearchReady,
  queueSearch,
  SearchPausedError,
  sendSearch,
} from '../../lib/slack-search-limit';
import {
  authTestSchema,
  input,
  output,
  rateLimitSchema,
  type SearchResponse,
  searchResponseSchema,
} from '../../types/tools/index';

// On a 429 the shared client pauses its whole queue for Slack's retry-after, so
// one search stalls every Slack call in the process for minutes. This client
// rejects a 429 at once and retries only network errors and 5xx responses.
const clientOptions = {
  logger: slackWebLogger,
  rejectRateLimitedCalls: true,
  retryConfig: { retries: 2, factor: 2 },
  timeout: 15_000,
};
const searchClient = new WebClient(undefined, clientOptions);
// Searches never retry inside the client, because sendSearch would not see and
// pace those requests.
const pacedClient = new WebClient(undefined, {
  ...clientOptions,
  retryConfig: { retries: 0 },
});

function searchFailure(error: unknown): Error {
  if (error instanceof SearchPausedError) {
    return error;
  }
  const parsed = rateLimitSchema.safeParse(error);
  if (parsed.data?.retryAfter !== undefined) {
    return new Error(
      `Slack rate limited search for ${Math.ceil(parsed.data.retryAfter / 60)} more minutes, so no search ran. Do not search again. Still answer: use what you already have and the other tools (for YSWS questions, ysws_lookup), and say once which points you could not cross-check in Slack. Never refuse because search is down.`,
      { cause: error }
    );
  }
  const code = slackError(error);
  if (!code) {
    return new Error(
      'Slack search failed. No results were returned to the model. Do not treat this as an empty search or retry with another token.',
      { cause: error }
    );
  }
  const reasons: Record<string, string> = {
    access_denied: 'Slack denied access to the requested resource.',
    assistant_search_context_disabled:
      'Slack has disabled assistant search context. This does not establish whether the cause is an AI access setting or a temporary Slack issue.',
    context_channel_not_found:
      'The search context channel does not exist or the searching identity cannot access it.',
    ekm_access_denied: 'Slack denied access under its encryption policy.',
    enterprise_is_restricted:
      'Slack restricted access for this Enterprise organization.',
    missing_scope: 'The search token lacks a required Slack scope.',
    token_expired: 'The Slack search token has expired.',
    invalid_auth: 'Slack rejected the search token.',
    ratelimited: 'Slack rate limited the search.',
  };
  const reason = reasons[code] ?? 'Slack rejected the search request.';
  return new Error(
    `Slack search failed (${code}): ${reason} No results were returned to the model. Do not treat this as an empty search, claim no matching messages exist, or bypass Slack AI access controls with another token.`,
    { cause: error }
  );
}

let tokenVerified = false;

async function assertPublicOnly(): Promise<void> {
  if (tokenVerified) {
    return;
  }
  const auth = authTestSchema.parse(
    await searchClient.apiCall('auth.test', { token: env.SLACK_USER_TOKEN })
  );
  const scopes = auth.response_metadata?.scopes;
  if (!scopes) {
    throw new Error(
      'Slack did not report the scopes on SLACK_USER_TOKEN, so gorkie cannot confirm it is limited to public channels. Workspace search is disabled until it can.'
    );
  }
  const overreach = scopes.filter((scope) =>
    ['search:read.im', 'search:read.mpim', 'search:read.private'].includes(
      scope
    )
  );
  if (overreach.length > 0) {
    throw new Error(
      `SLACK_USER_TOKEN grants ${overreach.join(', ')}, which can read DMs and private channels. Reissue it with search:read.public only.`
    );
  }
  if (!scopes.includes('search:read.public')) {
    throw new Error(
      'SLACK_USER_TOKEN is missing search:read.public, so workspace search would only fail later. Reissue it with search:read.public.'
    );
  }
  tokenVerified = true;
}

// Channels the token's user is not in. Asking with one fails and has to be asked
// again without it, and Slack counts both requests.
const unreachableContexts = new LRUCache<string, true>({
  max: 1000,
  ttl: 60 * 60_000,
});
const searchCache = new LRUCache<string, SearchResponse>({
  max: 500,
  ttl: 10 * 60_000,
});

async function runSearch({
  channelId,
  content,
  cursor,
  query,
  requestContext,
}: {
  channelId: string;
  content: 'messages' | 'channels';
  cursor?: string;
  query: string;
  requestContext?: RequestContext;
}): Promise<SearchResponse> {
  const key = JSON.stringify([content, query, cursor]);
  const hit = searchCache.get(key);
  if (hit) {
    return hit;
  }
  assertSearchReady();
  spendSearch(requestContext);
  const search = (contextChannel: string | undefined) =>
    sendSearch(() =>
      pacedClient.apiCall('assistant.search.context', {
        context_channel_id: contextChannel,
        // Slack expects comma-separated strings, not JSON-encoded arrays.
        channel_types: 'public_channel',
        content_types: content,
        cursor,
        include_context_messages: content === 'messages',
        limit: 10,
        query,
        token: env.SLACK_USER_TOKEN,
      })
    );
  // Keep the originating channel attached so Slack can enforce access
  // controls in that context. A DM, or a channel the token's user is not in,
  // fails with context_channel_not_found, so those search without it.
  // Results are public-only either way.
  const origin = rawId(channelId);
  const attempt = async (): Promise<unknown> => {
    if (origin.startsWith('D') || unreachableContexts.has(origin)) {
      return search(undefined);
    }
    try {
      return await search(origin);
    } catch (error) {
      if (slackError(error) !== 'context_channel_not_found') {
        throw error;
      }
      unreachableContexts.set(origin, true);
      return search(undefined);
    }
  };
  return await queueSearch(async () => {
    // Another turn may have run the same search while this one was queued.
    const earlier = searchCache.get(key);
    if (earlier) {
      return earlier;
    }
    let raw: unknown;
    try {
      raw = await attempt().catch(async (error: unknown) => {
        const wait =
          error instanceof WebAPIHTTPError ||
          error instanceof WebAPIRequestError
            ? 1
            : rateLimitSchema.safeParse(error).data?.retryAfter;
        if (wait === undefined || wait > 60) {
          throw error;
        }
        await Bun.sleep(wait * 1000 + 500);
        return attempt();
      });
    } catch (error) {
      throw searchFailure(error);
    }
    const response = searchResponseSchema.parse(raw);
    searchCache.set(key, response);
    return response;
  });
}

// gorkie's own answers can open with a heading.
function isSideComment({
  text,
  userId,
}: {
  text: string;
  userId?: string;
}): boolean {
  const isOwn = userId !== undefined && userId === slack.botUserId;
  return !isOwn && isIgnoredText(text);
}

async function readableResults({
  response,
  threadId,
}: {
  response: SearchResponse;
  threadId?: string;
}) {
  const messages = response.results?.messages ?? [];
  const channels = response.results?.channels ?? [];
  const channelIds = new Set<string>();
  for (const channel of channels) {
    if (channel.channelId) {
      channelIds.add(channel.channelId);
    }
  }
  for (const message of messages) {
    if (message.channelId) {
      channelIds.add(message.channelId);
    }
    for (const item of [...message.before, ...message.after]) {
      const channelId = item.channelId ?? message.channelId;
      if (channelId) {
        channelIds.add(channelId);
      }
    }
  }

  const checkChannel = async (
    channelId: string
  ): Promise<{ channelId: string; messages: boolean } | undefined> => {
    const readAt = performance.now();
    try {
      const info = () =>
        searchClient.conversations.info({
          channel: rawId(channelId),
          token: env.SLACK_BOT_TOKEN,
        });
      // The search itself is already spent, so a short limit here is waited out.
      const { channel } = await info().catch(async (error: unknown) => {
        const wait = rateLimitSchema.safeParse(error).data?.retryAfter;
        if (wait === undefined || wait > 30) {
          throw error;
        }
        await Bun.sleep(wait * 1000 + 500);
        return info();
      });
      // The rule the Slack adapter's fetchChannelInfo uses for "workspace".
      const shared = !(
        channel?.is_ext_shared ||
        channel?.is_im ||
        channel?.is_mpim ||
        channel?.is_private
      );
      const isCurrent = threadId && channelId === chatChannelId(threadId);
      if (!(isCurrent || (shared && rawId(channelId).startsWith('C')))) {
        return;
      }
      const { restrictions } = await slack.policy.learn({
        channelId,
        details: {
          description: channel?.purpose?.value,
          isDM: Boolean(channel?.is_im || channel?.is_mpim),
          topic: channel?.topic?.value,
        },
        readAt,
      });
      return { channelId, messages: !restrictions.has('no-agent-reads') };
    } catch (error) {
      if (slackError(error) === 'channel_not_found') {
        return;
      }
      const wait = rateLimitSchema.safeParse(error).data?.retryAfter;
      if (wait !== undefined) {
        throw new Error(
          `The search ran, but Slack rate limited the check that its channels are public, so the results were held back. Run the same query again after ${wait} seconds, or answer from what you already have and say which points you could not cross-check in Slack.`,
          { cause: error }
        );
      }
      throw searchFailure(error);
    }
  };
  // Unbounded parallel conversations.info calls trip Slack rate limits. Not
  // cached: a stale "workspace" entry would leak a channel that went private.
  const limit = pLimit(4);
  const checked = await Promise.all(
    [...channelIds].map((channelId) => limit(() => checkChannel(channelId)))
  );
  const visible = checked.filter((channel) => channel !== undefined);
  const listed = new Set(visible.map(({ channelId }) => channelId));
  const readable = new Set(
    visible.flatMap(({ channelId, messages }) => (messages ? [channelId] : []))
  );

  const isWithheld = messages.some(
    (message) =>
      message.channelId &&
      listed.has(message.channelId) &&
      (!readable.has(message.channelId) || isSideComment(message))
  );

  return {
    note: isWithheld
      ? 'Some matches were left out, because their channel keeps AI agents from reading it or because they are side comments not meant for you. Do not say nothing was found: say some results could not be read.'
      : undefined,
    messages: messages.flatMap((message) => {
      const { channelId } = message;
      if (!(channelId && readable.has(channelId)) || isSideComment(message)) {
        return [];
      }
      const contextText = (items: typeof message.before) =>
        items
          .filter(
            (item) =>
              readable.has(item.channelId ?? channelId) && !isSideComment(item)
          )
          .map((item) => item.text.slice(0, 400));
      return [
        {
          ...message,
          before: contextText(message.before),
          after: contextText(message.after),
        },
      ];
    }),
    channels: channels.filter(
      (channel) => channel.channelId && listed.has(channel.channelId)
    ),
    nextCursor: response.response_metadata?.next_cursor,
  };
}

export const searchSlackTool = createTool({
  id: 'search_slack',
  description: `Run one Slack search for past conversations, decisions, links, people, or internal references, or with content "channels" to find a channel and its id by name or topic. Use Slack search syntax to narrow by keywords, names, channels, senders, or dates. Public channels only: DMs, private channels, and Slack Connect conversations are never searched. This returns one result page with short surrounding context. Use Slack code mode when the task needs multiple queries, exhaustive pagination, filtering, aggregation, or full conversation reads. Search runs as the workspace-wide public identity, so it needs a person's message behind the turn: it works on a turn resumed by wait, never on scheduled ones. Everyone shares one small search limit and a turn gets ${slackSearch.maxPerTurn} searches, so join synonyms with OR, repeat in:#channel to cover several channels at once, and do not loop over near-identical queries.`,
  inputSchema: input({
    query: z
      .string()
      .min(1)
      .max(500)
      .describe(
        'Slack search syntax (e.g. "deploy issue in:#eng", "from:alex budget"). For from:/to:, use the person\'s Slack username, NOT their raw user id (from:U0123ABCD will not match).'
      ),
    content: z
      .enum(['messages', 'channels'])
      .default('messages')
      .describe(
        'What to search. "channels" matches public channel names, topics and purposes and returns their ids.'
      ),
    cursor: z
      .string()
      .optional()
      .describe('Cursor from a previous result page, passed back unchanged.'),
  }),
  outputSchema: output({
    messages: z.array(
      z.strictObject({
        author: z.string().optional(),
        userId: z.string().optional(),
        channelId: z.string().optional(),
        channelName: z.string().optional(),
        text: z.string(),
        before: z.array(z.string()),
        after: z.array(z.string()),
        permalink: z.string().optional(),
      })
    ),
    channels: z.array(
      z.strictObject({
        channelId: z.string().optional(),
        name: z.string().optional(),
        topic: z.string().optional(),
        purpose: z.string().optional(),
        permalink: z.string().optional(),
      })
    ),
    nextCursor: z.string().optional(),
    note: z.string().optional(),
  }),
  transform: {
    display: {
      input: ({ input }) => ({
        summary: `searching Slack${input?.content === 'channels' ? ' channels' : ''}${input?.query ? `: ${input.query}` : ''}${input?.cursor ? ' (next page)' : ''}`,
      }),
    },
  },
  execute: async ({ query, content, cursor }, context) => {
    spendSlackCall(context.requestContext);
    const channel = channelContext(context.requestContext);
    const { channelId, threadId } = channel;
    const searchChannelId = channelId ?? threadId;
    if (!(searchAllowed(channel) && searchChannelId)) {
      throw new Error(
        'Slack search needs a live message in this thread. gorkie does not run the workspace search identity on scheduled or unattended runs. Ask the user to mention the bot, then search again.'
      );
    }
    await assertPublicOnly();
    return readableResults({
      response: await runSearch({
        channelId: searchChannelId,
        content,
        cursor,
        query,
        requestContext: context.requestContext,
      }),
      threadId,
    });
  },
});
