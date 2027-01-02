import { describe, expect, test } from 'bun:test';
import {
  AgentRuleError,
  admitsMessage,
  invokedReadScope,
  mayFollowThreads,
  parseAgentRules,
  unknownRules,
} from '../src/mastra/chat/agent-rules';

const hidden = (text: string) =>
  [...text]
    .map((character) =>
      String.fromCodePoint(0xe_00_00 + (character.codePointAt(0) ?? 0))
    )
    .join('');

const parse = ({
  description,
  topic,
}: {
  description?: string;
  topic?: string;
}) => parseAgentRules({ description, isDM: false, topic });

const alphabetical = (a: string, b: string) => a.localeCompare(b);

const inForce = (topic: string) =>
  [...parse({ topic }).restrictions].sort(alphabetical);

const everything = [
  'no-agent-reads',
  'no-agent-thread-subscriptions',
  'no-agents-as-members',
];

describe('agent rule tags', () => {
  for (const name of everything) {
    test(`${name} is read from either field, in both encodings`, () => {
      const tag = `!--${name}--!`;
      for (const text of [tag, hidden(tag)]) {
        const isHidden = text !== tag;
        const inTopic = parse({ topic: `hi ${text} there` });
        expect(inTopic.tags).toEqual([
          { field: 'topic', hidden: isHidden, name },
        ]);
        const inDescription = parse({ description: `hi\n${text}` });
        expect(inDescription.tags).toEqual([
          { field: 'description', hidden: isHidden, name },
        ]);
        expect([...inTopic.restrictions].map(String)).toEqual([name]);
        expect([...inDescription.restrictions].map(String)).toEqual([name]);
      }
    });
  }

  test('no-agents means exactly the other three', () => {
    expect(inForce('!--no-agents--!').map(String)).toEqual(everything);
  });

  test('several tags add up across both fields', () => {
    const rules = parse({
      description: `rules ${hidden('!--no-agent-thread-subscriptions--!')}`,
      topic: 'a!--no-agent-reads--!b !--no-agent-reads--!',
    });
    expect(rules.tags).toHaveLength(3);
    expect([...rules.restrictions].map(String).sort(alphabetical)).toEqual([
      'no-agent-reads',
      'no-agent-thread-subscriptions',
    ]);
  });

  test('a visible and a hidden copy of one tag are told apart', () => {
    const tag = '!--no-agent-reads--!';
    const { tags } = parse({ topic: `${hidden(tag)} ${tag} ${hidden(tag)}` });
    expect(tags.map((item) => item.hidden)).toEqual([true, false, true]);
  });

  for (const [topic, reason] of [
    ['!--No-Agents--!', 'tag names are lowercase only'],
    ['!-- no-agents --!', 'spaces inside the markers'],
    ['!--no-robots--!', 'not a tag I know'],
    ['!----!', 'not a tag I know'],
    ['!--no-agents', 'no closing --!'],
    [hidden('!--no-robots--!'), 'not a tag I know'],
  ] as const) {
    test(`${JSON.stringify(topic)} does nothing and is reported`, () => {
      const rules = parse({ topic });
      expect(rules.restrictions.size).toBe(0);
      expect(rules.ignored.map((item) => item.reason)).toEqual([reason]);
    });
  }

  test('a name without markers does nothing, hidden or not', () => {
    expect(inForce('no-agents')).toEqual([]);
    expect(inForce(hidden('no-agents'))).toEqual([]);
    expect(inForce('no-agents--!')).toEqual([]);
  });

  test('an unclosed marker does not hide the tag after it', () => {
    const rules = parse({ topic: '!--oops and !--no-agent-reads--!' });
    expect([...rules.restrictions]).toEqual(['no-agent-reads']);
    expect(rules.ignored).toEqual([
      { field: 'topic', reason: 'no closing --!', text: '!--oops and' },
    ]);
  });

  test('a marker opened in the topic is not closed by the description', () => {
    expect(
      parse({ description: 'agents--!', topic: '!--no-' }).restrictions.size
    ).toBe(0);
  });

  test('DMs and group DMs have no tags', () => {
    expect(
      parseAgentRules({ isDM: true, topic: '!--no-agents--!' }).restrictions
        .size
    ).toBe(0);
  });
});

describe('what a tag rules out', () => {
  const admits = ({
    mentionsBot = false,
    topic,
  }: {
    mentionsBot?: boolean;
    topic: string;
  }) => admitsMessage({ mentionsBot, rules: parse({ topic }) });

  test('an untagged channel stays as it was', () => {
    expect(admits({ topic: 'welcome' })).toBe(true);
  });

  test('without reading or following, only a mention starts a turn', () => {
    for (const name of ['no-agent-reads', 'no-agent-thread-subscriptions']) {
      const topic = `!--${name}--!`;
      expect(admits({ topic })).toBe(false);
      expect(admits({ mentionsBot: true, topic })).toBe(true);
      expect(mayFollowThreads(parse({ topic }))).toBe(false);
    }
  });

  test('a channel that keeps agents out gets no answer at all', () => {
    for (const name of ['no-agents', 'no-agents-as-members']) {
      expect(admits({ mentionsBot: true, topic: `!--${name}--!` })).toBe(false);
    }
  });

  test('a mention opens its thread unless following is ruled out too', () => {
    expect(invokedReadScope(parse({ topic: '!--no-agent-reads--!' }))).toBe(
      'thread'
    );
    expect(
      invokedReadScope(
        parse({
          description: '!--no-agent-thread-subscriptions--!',
          topic: '!--no-agent-reads--!',
        })
      )
    ).toBe('mentions');
  });

  test('unknown is not absent: mentions only, and no joining', () => {
    expect(admitsMessage({ mentionsBot: true, rules: unknownRules })).toBe(
      true
    );
    expect(admitsMessage({ mentionsBot: false, rules: unknownRules })).toBe(
      false
    );
    expect(unknownRules.restrictions.has('no-agents-as-members')).toBe(true);
  });

  test('a refusal names the tag and the field that blocks it', () => {
    const refusal = new AgentRuleError({
      action: 'join it',
      restriction: 'no-agents-as-members',
      rules: parse({ description: '!--no-agents--!' }),
    });
    expect(refusal.message).toContain('!--no-agents--! in its description');
  });
});
