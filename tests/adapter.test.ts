import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { SlackAdapter } from '@chat-adapter/slack';
import { SlackAgentAdapter } from '../src/mastra/chat/adapter';
import { parseAgentRules } from '../src/mastra/chat/agent-rules';

const bot = 'U0BOT00000';

class TestAdapter extends SlackAgentAdapter {
  override get botUserId() {
    return bot;
  }
  receive(event: Parameters<SlackAdapter['handleMessageEvent']>[0]) {
    this.handleMessageEvent(event);
  }
}

const adapter = new TestAdapter({
  appToken: 'xapp-test',
  botToken: 'xoxb-test',
  mode: 'socket',
});
const original = Reflect.get(SlackAdapter.prototype, 'handleMessageEvent');
const passed = mock(() => undefined);
beforeAll(() => {
  Reflect.set(SlackAdapter.prototype, 'handleMessageEvent', passed);
});
afterAll(() => {
  Reflect.set(SlackAdapter.prototype, 'handleMessageEvent', original);
});
const rules = spyOn(adapter.policy, 'rules');

let topic = '';
beforeEach(() => {
  topic = '';
  rules.mockImplementation(() =>
    Promise.resolve(parseAgentRules({ isDM: false, topic }))
  );
});
afterEach(() => {
  passed.mockClear();
});

async function reaches(
  text: string,
  options: Pick<
    Parameters<SlackAdapter['handleMessageEvent']>[0],
    'blocks' | 'channel_type' | 'thread_ts'
  > = {}
): Promise<boolean> {
  adapter.receive({
    channel: 'C0CHANNEL0',
    channel_type: 'channel',
    text,
    thread_ts: '1.000001',
    ts: '1.000002',
    type: 'message',
    user: 'U0PERSON00',
    ...options,
  });
  await Bun.sleep(0);
  const reached = passed.mock.calls.length > 0;
  passed.mockClear();
  return reached;
}

describe('messages nobody meant for gorkie', () => {
  for (const text of [
    `;; <@${bot}> hi`,
    `;;<@${bot}> hi`,
    `aside ## <@${bot}> hi`,
    `ASIDE ##<@${bot}> hi`,
    `## <@${bot}> hi`,
    `##<@${bot}> !stop`,
    `#### <@${bot}> hi`,
    ` \n\t;; <@${bot}> hi`,
  ]) {
    test(`${JSON.stringify(text)} is dropped, in a DM too`, async () => {
      expect(await reaches(text)).toBe(false);
      expect(await reaches(text, { channel_type: 'im' })).toBe(false);
    });
  }

  for (const text of ['ok ;; then', 'aside: ## what', 'asides ##', '; hi']) {
    test(`${JSON.stringify(text)} is an ordinary message`, async () => {
      expect(await reaches(text)).toBe(true);
    });
  }

  test('a user group ping needs a mention as well', async () => {
    expect(await reaches('<!subteam^S0GROUP000> hello')).toBe(false);
    expect(await reaches(`<!subteam^S0GROUP000> <@${bot}> hello`)).toBe(true);
  });

  test('<> needs a mention', async () => {
    expect(await reaches('&lt;&gt; hello')).toBe(false);
    expect(await reaches(`&lt;&gt; <@${bot}> hello`)).toBe(true);
  });
});

describe('tagged channels', () => {
  for (const tag of ['no-agent-reads', 'no-agent-thread-subscriptions']) {
    test(`${tag} lets only mentions through`, async () => {
      topic = `!--${tag}--!`;
      expect(await reaches('hello')).toBe(false);
      expect(await reaches(`<@${bot}> hello`)).toBe(true);
    });
  }

  test('its id inside code is not a mention', async () => {
    topic = '!--no-agent-reads--!';
    const text = `<@${bot}> hello`;
    const mention = { type: 'user', user_id: bot };
    const block = (type: string) => ({
      blocks: [
        { type: 'rich_text', elements: [{ type, elements: [mention] }] },
      ],
    });
    expect(await reaches(text, block('rich_text_section'))).toBe(true);
    expect(await reaches(text, block('rich_text_preformatted'))).toBe(false);
    expect(await reaches(`\`<@${bot}>\` hello`)).toBe(false);
  });

  test('nothing but !stop gets through where agents may not be', async () => {
    topic = '!--no-agents--!';
    expect(await reaches(`<@${bot}> hello`)).toBe(false);
    expect(await reaches(`<@${bot}> !stop`)).toBe(true);
    expect(await reaches(`<@${bot}> !rfc`)).toBe(false);
  });

  test('!stop does not wait for the channel to be read', async () => {
    rules.mockImplementation(() => Promise.withResolvers<never>().promise);
    expect(await reaches(`<@${bot}> !stop`)).toBe(true);
    expect(await reaches(`<@${bot}> hello`)).toBe(false);
  });

  test('a user group ping stays ignored whatever the tags say', async () => {
    topic = '!--no-agent-reads--!';
    expect(await reaches('<!subteam^S0GROUP000> hello')).toBe(false);
  });

  test('a changed topic or description is read again', () => {
    const changed = spyOn(adapter.policy, 'changed').mockResolvedValue(
      parseAgentRules({ isDM: false })
    );
    for (const subtype of ['channel_topic', 'channel_purpose']) {
      adapter.receive({
        channel: 'C0CHANNEL0',
        subtype,
        text: 'set it',
        ts: '1.000003',
        type: 'message',
      });
    }
    expect(changed).toHaveBeenCalledTimes(2);
    expect(passed).not.toHaveBeenCalled();
  });
});
