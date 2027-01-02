import {
  type AgentRestriction,
  type AgentTag,
  agentRestrictions,
  type ChannelDetails,
  type ChannelField,
  type ChannelRules,
  type IgnoredAgentTag,
} from '../types';

const expansions = new Map<string, readonly AgentRestriction[]>([
  ...agentRestrictions.map((name): [string, readonly AgentRestriction[]] => [
    name,
    [name],
  ]),
  [
    'no-agents',
    ['no-agents-as-members', 'no-agent-reads', 'no-agent-thread-subscriptions'],
  ],
]);

export const unrestricted: ChannelRules = {
  ignored: [],
  restrictions: new Set(),
  status: 'known',
  tags: [],
};

// Unreadable rules are unknown, not absent, so everything a tag could forbid
// is off until they can be read.
export const unknownRules: ChannelRules = {
  ignored: [],
  restrictions: new Set(agentRestrictions),
  status: 'unknown',
  tags: [],
};

function ignoredReason(name: string): string {
  if (expansions.has(name.trim())) {
    return 'spaces inside the markers';
  }
  return expansions.has(name.trim().toLowerCase())
    ? 'tag names are lowercase only'
    : 'not a tag I know';
}

function parseField({ field, text }: { field: ChannelField; text: string }): {
  ignored: IgnoredAgentTag[];
  tags: AgentTag[];
} {
  const hiddenAt = new Set<number>();
  const visible = text.replace(
    /[\u{E0020}-\u{E007F}]/gu,
    (character, offset: number) => {
      // Each of these takes two UTF-16 units and becomes one.
      hiddenAt.add(offset - hiddenAt.size);
      return String.fromCodePoint((character.codePointAt(0) ?? 0) - 0xe_00_00);
    }
  );
  const ignored: IgnoredAgentTag[] = [];
  const tags: AgentTag[] = [];
  // Matches from the innermost opener, so an unclosed one earlier in the text
  // cannot swallow a real tag.
  const rest = visible.replace(
    /!--((?:(?!!--)[\s\S])*?)--!/g,
    (match, name: string, offset: number) => {
      if (expansions.has(name)) {
        const hidden = [...hiddenAt].some(
          (at) => at >= offset && at < offset + match.length
        );
        tags.push({ field, hidden, name });
      } else {
        ignored.push({ field, reason: ignoredReason(name), text: match });
      }
      return ' ';
    }
  );
  for (const [open] of rest.matchAll(/!--(?:(?!!--)[\s\S])*/g)) {
    ignored.push({ field, reason: 'no closing --!', text: open.trim() });
  }
  return { ignored, tags };
}

export function parseAgentRules({
  description = '',
  isDM,
  topic = '',
}: Pick<ChannelDetails, 'description' | 'isDM' | 'topic'>): ChannelRules {
  if (isDM) {
    return unrestricted;
  }
  const fields = [
    parseField({ field: 'topic', text: topic }),
    parseField({ field: 'description', text: description }),
  ];
  const ignored = fields.flatMap((field) => field.ignored);
  const tags = fields.flatMap((field) => field.tags);
  if (ignored.length === 0 && tags.length === 0) {
    return unrestricted;
  }
  return {
    ignored,
    restrictions: new Set(
      tags.flatMap(({ name }) => expansions.get(name) ?? [])
    ),
    status: 'known',
    tags,
  };
}

// A followed message is one nobody addressed to gorkie, so either tag rules
// following out.
export function mayFollowThreads({ restrictions }: ChannelRules): boolean {
  return !(
    restrictions.has('no-agent-reads') ||
    restrictions.has('no-agent-thread-subscriptions')
  );
}

// What a direct mention lets gorkie read of its own thread.
export function invokedReadScope({
  restrictions,
}: ChannelRules): 'mentions' | 'thread' {
  return restrictions.has('no-agent-reads') &&
    restrictions.has('no-agent-thread-subscriptions')
    ? 'mentions'
    : 'thread';
}

export function admitsMessage({
  mentionsBot,
  rules,
}: {
  mentionsBot: boolean;
  rules: ChannelRules;
}): boolean {
  if (
    rules.status === 'known' &&
    rules.restrictions.has('no-agents-as-members')
  ) {
    return false;
  }
  return mentionsBot || mayFollowThreads(rules);
}

export class AgentRuleError extends Error {
  constructor({
    action,
    restriction,
    rules,
  }: {
    action: string;
    restriction: AgentRestriction;
    rules: ChannelRules;
  }) {
    const tag = rules.tags.find(({ name }) =>
      expansions.get(name)?.includes(restriction)
    );
    super(
      tag
        ? `That channel has !--${tag.name}--! in its ${tag.field}, which asks AI agents to stay out of this, so I can't ${action}. Say so plainly and do not look for a way around it.`
        : `I couldn't read that channel's topic and description, so I can't tell whether AI agents are allowed to do this there, and I didn't ${action}. Say so, and try again later.`
    );
    this.name = 'AgentRuleError';
  }
}
