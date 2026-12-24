import { describe, expect, test } from 'bun:test';
import {
  activeRuleNames,
  canSubscribeThread,
  isAgentAsidePrefix,
  parseChannelTags,
  readScope,
} from './agent-tags';

const unicodeTag = (ascii: string) =>
  [...ascii]
    .map((c) => String.fromCodePoint(0xe_00_00 + c.charCodeAt(0)))
    .join('');

describe('parseChannelTags', () => {
  test('reads delimiter tags from topic and purpose', () => {
    const parsed = parseChannelTags({
      topic: 'general chat !--no-agent-reads--!',
      purpose: 'description !--no-agent-thread-subscriptions--! more text',
    });
    expect(parsed.tags).toEqual([
      { tag: 'no-agent-reads', source: 'topic', encoding: 'delimiters' },
      {
        tag: 'no-agent-thread-subscriptions',
        source: 'purpose',
        encoding: 'delimiters',
      },
    ]);
    expect(parsed.rules.noAgentReads).toBe(true);
    expect(parsed.rules.noAgentThreadSubscriptions).toBe(true);
    expect(parsed.rules.noAgentsAsMembers).toBe(false);
  });

  test('reads multiple tags anywhere in the text', () => {
    const parsed = parseChannelTags({
      topic:
        'before !--no-agents-as-members--! middle !--no-agent-reads--! after',
      purpose: '',
    });
    expect(parsed.tags.map((t) => t.tag)).toEqual([
      'no-agents-as-members',
      'no-agent-reads',
    ]);
    expect(activeRuleNames(parsed.rules)).toEqual([
      'no-agents-as-members',
      'no-agent-reads',
    ]);
  });

  test('no-agents expands to all three rules', () => {
    const parsed = parseChannelTags({ topic: '!--no-agents--!' });
    expect(parsed.rules).toEqual({
      noAgentsAsMembers: true,
      noAgentReads: true,
      noAgentThreadSubscriptions: true,
    });
  });

  test('reads Unicode tag characters in topic and purpose', () => {
    const parsed = parseChannelTags({
      topic: `hi ${unicodeTag('!--no-agent-reads--!')}`,
      purpose: unicodeTag('!--no-agents-as-members--!'),
    });
    expect(parsed.tags).toEqual([
      { tag: 'no-agent-reads', source: 'topic', encoding: 'unicode-tags' },
      {
        tag: 'no-agents-as-members',
        source: 'purpose',
        encoding: 'unicode-tags',
      },
    ]);
  });

  test('reads bare Unicode tag names too', () => {
    const parsed = parseChannelTags({
      topic: unicodeTag('no-agent-thread-subscriptions'),
    });
    expect(parsed.tags).toEqual([
      {
        tag: 'no-agent-thread-subscriptions',
        source: 'topic',
        encoding: 'unicode-tags',
      },
    ]);
  });

  test('ignores wrong case, spaces inside markers and unknown tags', () => {
    const parsed = parseChannelTags({
      topic:
        '!--No-Agent-Reads--! !--no-agent-reads --! !-- no-agent-reads--! !--no-agents-invite--!',
      purpose: undefined,
    });
    expect(parsed.tags).toEqual([]);
    expect(parsed.rules).toEqual({
      noAgentsAsMembers: false,
      noAgentReads: false,
      noAgentThreadSubscriptions: false,
    });
    expect(parsed.ignored.length).toBeGreaterThan(0);
  });

  test('ignores unclosed and malformed markers', () => {
    const parsed = parseChannelTags({
      topic: '!--no-agent-reads no closing marker',
      purpose: 'stray --! marker and ###',
    });
    expect(parsed.tags).toEqual([]);
    expect(parsed.ignored.length).toBeGreaterThan(0);
  });

  test('ignores unknown Unicode tag names', () => {
    const parsed = parseChannelTags({
      topic: unicodeTag('!--no-agents-invite--!'),
    });
    expect(parsed.tags).toEqual([]);
    expect(parsed.ignored.length).toBeGreaterThan(0);
  });
});

describe('rule combinations', () => {
  const rules = (topic: string) => parseChannelTags({ topic }).rules;

  test('no-agent-reads alone restricts reads to the invoking thread', () => {
    const r = rules('!--no-agent-reads--!');
    expect(readScope(r)).toBe('thread-only');
    expect(canSubscribeThread(r)).toBe(false);
  });

  test('no-agent-reads plus no-agent-thread-subscriptions allows direct mentions only', () => {
    const r = rules('!--no-agent-reads--! !--no-agent-thread-subscriptions--!');
    expect(readScope(r)).toBe('direct-mentions-only');
    expect(canSubscribeThread(r)).toBe(false);
  });

  test('no-agent-thread-subscriptions alone blocks subscriptions but not reads', () => {
    const r = rules('!--no-agent-thread-subscriptions--!');
    expect(readScope(r)).toBe('normal');
    expect(canSubscribeThread(r)).toBe(false);
  });

  test('no-agents blocks everything', () => {
    const r = rules('!--no-agents--!');
    expect(r.noAgentsAsMembers).toBe(true);
    expect(readScope(r)).toBe('direct-mentions-only');
    expect(canSubscribeThread(r)).toBe(false);
  });
});

describe('isAgentAsidePrefix', () => {
  test('matches ;; and aside ## after leading whitespace', () => {
    expect(isAgentAsidePrefix(';; secret')).toBe(true);
    expect(isAgentAsidePrefix('  ;; indented')).toBe(true);
    expect(isAgentAsidePrefix('aside ## note')).toBe(true);
    expect(isAgentAsidePrefix('  ASIDE   ## note')).toBe(true);
  });

  test('does not match normal text or ## comments', () => {
    expect(isAgentAsidePrefix('## comment')).toBe(false);
    expect(isAgentAsidePrefix('hello ;; later')).toBe(false);
    expect(isAgentAsidePrefix('aside')).toBe(false);
    expect(isAgentAsidePrefix(undefined)).toBe(false);
    expect(isAgentAsidePrefix('')).toBe(false);
  });
});
