import { beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { MastraStateAdapter } from '@mastra/core/channels';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { Chat } from 'chat';
import { summarizer } from '../src/mastra/agents/summarizer';
import { slack } from '../src/mastra/chat/client';
import { rfc } from '../src/mastra/chat/commands/rfc';
import { withHistory } from '../src/mastra/chat/history';
import { chat, setChat } from '../src/mastra/chat/instance';
import { contextPrompt } from '../src/mastra/prompts/context';
import { listCanvasesTool } from '../src/mastra/tools/canvas/list';
import { callSlackApiTool } from '../src/mastra/tools/slack/call-api';
import { getChannelInfoTool } from '../src/mastra/tools/slack/get-channel-info';
import { joinThreadTool } from '../src/mastra/tools/slack/join-thread';
import { listThreadsTool } from '../src/mastra/tools/slack/list-threads';
import { readConversationHistoryTool } from '../src/mastra/tools/slack/read-conversation-history';
import { searchSlackTool } from '../src/mastra/tools/slack/search-slack';
import { summarizeThreadTool } from '../src/mastra/tools/slack/summarize-thread';
import { readableSlackFile } from '../src/mastra/tools/slack/utils';
import { slackApi, slackCalls } from './setup';

const bot = 'U0BOT00000';
const here = 'C0CURRENT0';
const elsewhere = 'C0OTHER000';
const root = '1700000000.000001';
const asked = '1700000000.000009';
const topics = new Map<string, string>();

const thread = [
  { text: 'root, not for the bot', ts: root },
  { text: `<@${bot}> an earlier question`, ts: '1700000000.000002' },
  { text: `;; <@${bot}> not for you`, ts: '1700000000.000003' },
  { text: 'aside ## nor this', ts: '1700000000.000004' },
  { text: '## nor this one', ts: '1700000000.000005' },
  { text: 'plain chatter', ts: '1700000000.000006' },
  { text: `<@${bot}> the request`, ts: asked },
].map((message) => ({
  ...message,
  reply_count: message.ts === root ? 6 : undefined,
  thread_ts: root,
  type: 'message',
  user: 'U0PERSON00',
}));

beforeAll(async () => {
  Reflect.set(slack, '_botUserId', bot);
  const store = await new InMemoryStore().getStore('memory');
  if (!store) {
    throw new Error('The in-memory store has no memory domain.');
  }
  setChat(
    new Chat({
      adapters: { slack },
      state: new MastraStateAdapter(store),
      userName: 'gorkie',
    })
  );
  slackApi.set('conversations.info', ({ channel }) => ({
    channel: {
      id: channel,
      is_member: true,
      name: 'test',
      topic: { value: topics.get(String(channel)) ?? '' },
    },
  }));
  slackApi.set('conversations.join', () => ({}));
  slackApi.set('conversations.replies', () => ({ messages: thread }));
  slackApi.set('conversations.history', () => ({ messages: [...thread] }));
  slackApi.set('users.info', ({ user }) => ({
    user: { id: user, name: 'person', real_name: 'Person' },
  }));
});

beforeEach(() => {
  topics.clear();
  slackCalls.length = 0;
});

async function tag({ channel, topic }: { channel: string; topic: string }) {
  topics.set(channel, topic);
  await slack.policy.changed(channel);
  slackCalls.length = 0;
}

function turn({ messageId = asked }: { messageId?: string | null } = {}) {
  const requestContext = new RequestContext();
  requestContext.set('channel', {
    channelId: `slack:${here}`,
    isDM: false,
    ...(messageId ? { messageId } : {}),
    threadId: `slack:${here}:${root}`,
    userId: 'U0PERSON00',
  });
  return requestContext;
}

interface RunnableTool {
  execute?: (input: never, context: never) => unknown;
}

async function run({
  input = {},
  requestContext = turn(),
  tool,
}: {
  input?: object;
  requestContext?: RequestContext;
  tool: RunnableTool;
}): Promise<string> {
  if (!tool.execute) {
    throw new Error('The tool cannot run.');
  }
  return JSON.stringify(
    await Reflect.apply(tool.execute, tool, [input, { requestContext }])
  );
}

const readMessages = () =>
  slackCalls.filter(({ method }) =>
    /^(?:conversations\.(?:history|replies)|pins|reactions)/.test(method)
  );

describe('no-agent-reads', () => {
  const topic = '!--no-agent-reads--!';

  const attempts: { input: object; name: string; tool: RunnableTool }[] = [
    {
      input: { channelId: `slack:${elsewhere}` },
      name: 'channel history',
      tool: readConversationHistoryTool,
    },
    {
      input: { threadId: `slack:${elsewhere}:${root}` },
      name: 'thread history',
      tool: readConversationHistoryTool,
    },
    {
      input: { channelId: `slack:${elsewhere}` },
      name: 'the thread list',
      tool: listThreadsTool,
    },
    {
      input: { threadId: `slack:${elsewhere}:${root}` },
      name: 'a thread summary',
      tool: summarizeThreadTool,
    },
    {
      input: { channelId: `slack:${elsewhere}` },
      name: 'the canvas list',
      tool: listCanvasesTool,
    },
    {
      input: {
        description: 'checking pins',
        method: 'pins.list',
        params: { channel: elsewhere },
      },
      name: 'pins',
      tool: callSlackApiTool,
    },
    {
      input: {
        description: 'checking reactions',
        method: 'reactions.get',
        params: { channel: elsewhere, timestamp: root },
      },
      name: 'reactions',
      tool: callSlackApiTool,
    },
  ];
  for (const { input, name, tool } of attempts) {
    test(`${name} is refused before anything is read`, async () => {
      await tag({ channel: elsewhere, topic });
      await expect(run({ input, tool })).rejects.toThrow(topic);
      expect(readMessages()).toEqual([]);
    });
  }

  test('the thread it was called into stays readable, the channel does not', async () => {
    await tag({ channel: here, topic });
    const read = await run({ tool: readConversationHistoryTool });
    expect(read).toContain('plain chatter');
    await expect(
      run({
        input: { channelId: `slack:${here}` },
        tool: readConversationHistoryTool,
      })
    ).rejects.toThrow(topic);
    await expect(
      run({
        input: { threadId: `slack:${here}:1700000009.000001` },
        tool: readConversationHistoryTool,
      })
    ).rejects.toThrow(topic);
  });

  test('a run nobody called for reads nothing', async () => {
    await tag({ channel: here, topic });
    await expect(
      run({
        requestContext: turn({ messageId: null }),
        tool: readConversationHistoryTool,
      })
    ).rejects.toThrow(topic);
  });

  test('name, topic and rules stay readable', async () => {
    await tag({ channel: elsewhere, topic });
    const info = await run({
      input: { channelId: `slack:${elsewhere}` },
      tool: getChannelInfoTool,
    });
    expect(info).toContain(topic);
    expect(info).toContain('"agentRules":["no-agent-reads"]');
  });

  test('its files open only from the thread it was called into', async () => {
    await tag({ channel: here, topic });
    const share = (thread_ts: string) =>
      slackApi.set('files.info', () => ({
        file: {
          channels: [here],
          id: 'F0FILE0000',
          shares: { public: { [here]: [{ thread_ts, ts: '1.1' }] } },
        },
      }));
    const open = () =>
      readableSlackFile({
        ctx: {
          messageId: asked,
          threadId: `slack:${here}:${root}`,
        },
        fileId: 'F0FILE0000',
      });
    share(root);
    expect((await open()).id).toBe('F0FILE0000');
    share('1700000009.000001');
    await expect(open()).rejects.toThrow('keeps AI agents from reading');
  });

  test('search leaves the channel out and drops side comments, not own answers', async () => {
    await tag({ channel: elsewhere, topic });
    slackApi.set('auth.test', () => ({
      response_metadata: { scopes: ['search:read.public'] },
    }));
    const found = (channel_id: string, content: string) => ({
      channel_id,
      content,
      context_messages: {
        after: [{ text: ';; hidden context' }, { text: 'open context' }],
        before: [{ channel_id: elsewhere, text: 'tagged context' }],
      },
    });
    slackApi.set('assistant.search.context', () => ({
      results: {
        channels: [{ channel_id: elsewhere, name: 'tagged-name' }],
        messages: [
          found(elsewhere, 'tagged message'),
          found(here, 'open message'),
          found(here, 'aside ## hidden message'),
          { ...found(elsewhere, '## own tagged answer'), author_user_id: bot },
          {
            author_user_id: bot,
            channel_id: here,
            content: '## own answer',
            context_messages: {
              after: [{ text: '## their aside', user_id: 'U0PERSON00' }],
              before: [{ text: '## own context', user_id: bot }],
            },
          },
        ],
      },
    }));
    const result = await run({
      input: { content: 'messages', query: 'anything' },
      tool: searchSlackTool,
    });
    expect(result).toContain('open message');
    expect(result).toContain('open context');
    expect(result).toContain('## own answer');
    expect(result).toContain('## own context');
    expect(result).toContain('Some matches were left out');
    for (const text of [
      'tagged message',
      'tagged context',
      'hidden message',
      'hidden context',
      'own tagged answer',
      'their aside',
    ]) {
      expect(result).not.toContain(text);
    }
  });
});

test('a search that found nothing does not claim anything was left out', async () => {
  slackApi.set('auth.test', () => ({
    response_metadata: { scopes: ['search:read.public'] },
  }));
  slackApi.set('assistant.search.context', () => ({ results: {} }));
  const result = await run({
    input: { content: 'messages', query: 'nothing' },
    tool: searchSlackTool,
  });
  expect(result).not.toContain('left out');
});

describe('no-agent-thread-subscriptions', () => {
  const topic = '!--no-agent-thread-subscriptions--!';

  test('join_thread refuses, and the prompt says why', async () => {
    await tag({ channel: here, topic });
    await expect(run({ tool: joinThreadTool })).rejects.toThrow(topic);
    expect(contextPrompt(turn())).toContain('cannot follow threads');
  });

  test('reading is a separate thing and still works', async () => {
    await tag({ channel: here, topic });
    expect(await run({ tool: readConversationHistoryTool })).toContain(
      'plain chatter'
    );
  });
});

describe('both tags at once', () => {
  const topic = '!--no-agent-reads--! !--no-agent-thread-subscriptions--!';

  test('only messages that mention gorkie are read', async () => {
    await tag({ channel: here, topic });
    const read = await run({ tool: readConversationHistoryTool });
    expect(read).toContain('an earlier question');
    expect(read).toContain('the request');
    expect(read).not.toContain('plain chatter');
    expect(read).not.toContain('root, not for the bot');
  });

  test('includeComments does not widen that', async () => {
    await tag({ channel: here, topic });
    const read = await run({
      input: { includeComments: true },
      tool: readConversationHistoryTool,
    });
    expect(read).toContain('the request');
    for (const text of ['nor this', 'plain chatter', 'root, not for the bot']) {
      expect(read).not.toContain(text);
    }
  });

  test('a summary says what it could not cover', async () => {
    const generate = spyOn(summarizer, 'generate');
    generate.mockImplementation(() =>
      Promise.resolve(Object.assign(Object.create(null), { text: 'summary' }))
    );
    await tag({ channel: here, topic });
    const limited = await run({ tool: summarizeThreadTool });
    const [[prompt]] = generate.mock.calls;
    generate.mockRestore();
    expect(prompt).not.toContain('plain chatter');
    expect(prompt).toContain('Left out: 5 messages');
    expect(limited).toContain('Left out: 5 messages');
  });
});

describe('what the prompt says about the current channel', () => {
  test('a mention still opens its own thread', async () => {
    await tag({ channel: here, topic: '!--no-agent-reads--!' });
    expect(contextPrompt(turn())).toContain('You can read the current thread');
    await tag({
      channel: here,
      topic: '!--no-agent-reads--! !--no-agent-thread-subscriptions--!',
    });
    expect(contextPrompt(turn())).toContain('only the messages that mention');
  });

  test('unknown rules are not blamed on a tag', () => {
    const requestContext = new RequestContext();
    requestContext.set('channel', {
      channelId: 'slack:C0UNREAD00',
      isDM: false,
    });
    const prompt = contextPrompt(requestContext);
    expect(prompt).toContain('could not be read');
    expect(prompt).not.toContain('blocks it');
  });
});

describe('no-agents-as-members', () => {
  test('reading an untagged channel joins it, a tagged one never', async () => {
    const input = { channelId: `slack:${elsewhere}` };
    await tag({ channel: elsewhere, topic: '!--no-agents-as-members--!' });
    slackApi.set('conversations.leave', () => ({}));
    await expect(
      run({ input, tool: readConversationHistoryTool })
    ).rejects.toThrow('!--no-agents-as-members--!');
    const joins = () =>
      slackCalls.filter(({ method }) => method === 'conversations.join');
    expect(joins()).toEqual([]);
    await tag({ channel: elsewhere, topic: '' });
    await run({ input, tool: readConversationHistoryTool });
    expect(joins()).toHaveLength(1);
  });
});

describe('side comments in what gorkie reads', () => {
  test('history leaves them out unless asked', async () => {
    await tag({ channel: here, topic: '' });
    const read = await run({ tool: readConversationHistoryTool });
    expect(read).toContain('plain chatter');
    for (const text of ['not for you', 'nor this', 'nor this one']) {
      expect(read).not.toContain(text);
    }
    const all = await run({
      input: { includeComments: true },
      tool: readConversationHistoryTool,
    });
    expect(all).toContain('not for you');
  });
});

describe('what a mention brings along from its thread', () => {
  async function delivered(): Promise<string> {
    const message = await slack.fetchMessage(`slack:${here}:${root}`, asked);
    if (!message) {
      throw new Error('The message is missing.');
    }
    const { text } = await withHistory({
      message,
      skipped: [],
      thread: chat().thread(`slack:${here}:${root}`),
    });
    return text;
  }

  test('an untagged channel brings the chatter, never the side comments', async () => {
    await tag({ channel: here, topic: '' });
    const text = await delivered();
    expect(text).toContain('plain chatter');
    expect(text).not.toContain('nor this');
    expect(text).not.toContain('not for you');
  });

  test('both tags leave only the mentions', async () => {
    await tag({
      channel: here,
      topic: '!--no-agent-reads--! !--no-agent-thread-subscriptions--!',
    });
    const text = await delivered();
    expect(text).toContain('an earlier question');
    expect(text).not.toContain('plain chatter');
    expect(text).not.toContain('root, not for the bot');
  });
});

describe('!rfc', () => {
  const report = () =>
    rfc({
      args: '',
      channelId: `slack:${here}`,
      isDM: false,
      prefix: '!',
      userId: 'U0PERSON00',
    });

  test('shows the tags, their field, the rules and what was ignored', async () => {
    topics.set(here, '!--no-agent-reads--! !--No-Agents--! <!channel>');
    const text = await report();
    expect(text).toContain('`!--no-agent-reads--!` in the topic');
    expect(text).toContain('`no-agent-reads`:');
    expect(text).toContain(
      '`!--No-Agents--!` in the topic: tag names are lowercase only'
    );
  });

  test('says unknown rather than none when the channel cannot be read', async () => {
    const readable = slackApi.get('conversations.info');
    slackApi.delete('conversations.info');
    const text = await rfc({
      args: '',
      channelId: 'slack:C0UNREAD00',
      isDM: false,
      prefix: '!',
      userId: 'U0PERSON00',
    });
    if (readable) {
      slackApi.set('conversations.info', readable);
    }
    expect(text).toContain('unknown');
    expect(text).toContain('only messages that mention me');
    expect(text).not.toContain('• none');
  });
});
