import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { RequestContext } from '@mastra/core/request-context';
import { type ActionEvent, Message, parseMarkdown, type Thread } from 'chat';
import { parseAgentRules, unknownRules } from '../src/mastra/chat/agent-rules';
import { followUpActionPrefix } from '../src/mastra/chat/answer';
import { slack } from '../src/mastra/chat/client';
import * as commands from '../src/mastra/chat/commands';
import { onAction, onSubscribedMessage } from '../src/mastra/chat/handlers';
import * as bans from '../src/mastra/chat/moderation/gate';
import * as send from '../src/mastra/chat/send';
import * as threads from '../src/mastra/chat/state';
import * as limits from '../src/mastra/lib/limits';

const threadId = 'slack:C0CHANNEL0:1700000000.000001';
const thread: Thread = Object.assign(Object.create(null), { id: threadId });
const author = {
  fullName: 'Person',
  isBot: false,
  isMe: false,
  userId: 'U0PERSON00',
  userName: 'person',
};
const context = {
  requestContext: new RequestContext(),
  signalMetadata: {},
  skipped: [],
};
const following = '!--no-agent-thread-subscriptions--!';

const banStatus = spyOn(bans, 'banStatus');
const current = spyOn(slack.policy, 'rules');
const handleCommand = spyOn(commands, 'handleCommand');
const lastKnown = spyOn(slack.policy, 'lastKnown');
const limitRefusal = spyOn(limits, 'limitRefusal');
const postAsPerson = spyOn(send, 'postAsPerson');
const threadState = spyOn(threads, 'threadState');

beforeAll(() => {
  banStatus.mockResolvedValue({ status: 'clear' });
  handleCommand.mockResolvedValue(true);
  limitRefusal.mockResolvedValue(null);
  postAsPerson.mockResolvedValue({ ok: true });
  threadState.mockResolvedValue({ respondOnThreadMessages: false });
});
afterAll(() => {
  mock.restore();
});
beforeEach(() => {
  handleCommand.mockClear();
  postAsPerson.mockClear();
});

function tag(topic: string) {
  const rules = parseAgentRules({ isDM: false, topic });
  current.mockResolvedValue(rules);
  lastKnown.mockReturnValue(rules);
}

describe('an unmentioned message in a thread gorkie was called into', () => {
  async function isHandled(text: string): Promise<boolean> {
    await onSubscribedMessage(
      thread,
      new Message({
        attachments: [],
        author,
        formatted: parseMarkdown(text),
        id: '1700000000.000002',
        isMention: false,
        metadata: { dateSent: new Date(), edited: false },
        raw: { text },
        text,
        threadId,
      }),
      () => Promise.resolve(),
      context
    );
    return handleCommand.mock.calls.length > 0;
  }

  test('!stop works where following is ruled out', async () => {
    tag(following);
    expect(await isHandled('!stop')).toBe(true);
  });

  test('!stop works where the rules are unknown', async () => {
    lastKnown.mockReturnValue(unknownRules);
    expect(await isHandled('!stop')).toBe(true);
  });

  test('nothing else does', async () => {
    tag(following);
    expect(await isHandled('hello')).toBe(false);
    expect(await isHandled('!help')).toBe(false);
  });

  test('a thread gorkie was told to leave stays left', async () => {
    tag('');
    expect(await isHandled('!stop')).toBe(false);
  });
});

describe('buttons on an older answer', () => {
  async function press(actionId: string) {
    const defaultHandler = mock(() => Promise.resolve());
    const event: ActionEvent = Object.assign(Object.create(null), {
      actionId,
      messageId: '1700000000.000003',
      thread,
      threadId,
      user: author,
      value: 'Go deeper',
    });
    await onAction(event, defaultHandler, context);
    return defaultHandler.mock.calls.length + postAsPerson.mock.calls.length;
  }

  for (const actionId of [`${followUpActionPrefix}0`, 'anything_else']) {
    test(`${actionId} does nothing once agents are kept out`, async () => {
      tag('!--no-agents-as-members--!');
      expect(await press(actionId)).toBe(0);
      tag('!--no-agent-reads--!');
      expect(await press(actionId)).toBe(1);
    });
  }
});
