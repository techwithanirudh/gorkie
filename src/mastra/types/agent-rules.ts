export const agentRestrictions = [
  'no-agents-as-members',
  'no-agent-reads',
  'no-agent-thread-subscriptions',
] as const;

export type AgentRestriction = (typeof agentRestrictions)[number];

export type ChannelField = 'topic' | 'description';

export interface AgentTag {
  field: ChannelField;
  // Written in invisible Unicode tag characters.
  hidden: boolean;
  name: string;
}

export interface IgnoredAgentTag {
  field: ChannelField;
  reason: string;
  text: string;
}

export interface ChannelRules {
  ignored: readonly IgnoredAgentTag[];
  restrictions: ReadonlySet<AgentRestriction>;
  status: 'known' | 'unknown';
  tags: readonly AgentTag[];
}

export interface ChannelDetails {
  description?: string;
  isDM: boolean;
  isMember?: boolean;
  topic?: string;
}
